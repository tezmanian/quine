import { existsSync } from "node:fs";
import { mkdir, readdir, rm, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { Id, Logger, SandboxProvider, SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import {
  cleanupRunArgs,
  egressNetworkArgs,
  execArgs,
  internalNetworkArgs,
  proxyConnectArgs,
  proxyReadyArgs,
  proxyRunArgs,
  sandboxRunArgs,
} from "./docker-args.js";
import { SandboxError, excerpt, redact } from "./errors.js";
import { cloneRepo, validateBranch, validateRepoUrl, type LocalRepoPolicy } from "./git.js";
import { LABEL_MANAGED, LABEL_SANDBOX, assertSandboxId, resourceNames, uuidv7, type ResourceNames } from "./names.js";
import { nodeStreamRunner, wrapProcess, type StreamRunner } from "./process.js";
import { spawnRunner, type CommandRunner, type RunResult } from "./runner.js";
import { WORKSPACE_PATH, normalizeAllowList, validateImage, validateMounts, type MountInput } from "./validate.js";

/** Ordner mit Dockerfile und Egress-Proxy (neben `src/` bzw. `dist/`). */
export const IMAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "image");
export const DEFAULT_IMAGE = "quine-sandbox:latest";
/**
 * Stand des Images (Label `quine.image.version`, `ARG IMAGE_VERSION` im Dockerfile; image.test.ts prüft, dass beide gleich sind).
 * Bei jeder inhaltlichen Änderung am Image hochzählen: Ein vorhandenes Standard-Image mit anderem oder fehlendem Label gilt als
 * veraltet und wird beim nächsten `create` neu gebaut. 2: Chromium für Playwright (e2e-Tests des Agents).
 */
export const IMAGE_REVISION = "2";
export const IMAGE_REVISION_LABEL = "quine.image.version";

export interface DockerSandboxConfig {
  workDir: string;
  image: string;
  proxyImage?: string | undefined;
  autoBuildImage: boolean;
  memory: string;
  cpus: string;
  pidsLimit: number;
  defaultTimeoutMs: number;
  readOnlyRootfs: boolean;
  allowedPorts: number[];
  writableMountRoots: string[];
  allowLocalRepos: boolean;
  /** Nur Repos unter diesen Ordnern dürfen lokal geklont werden (Standard: keiner) */
  localRepoRoots: string[];
  cloneDepth: number;
  /**
   * Ordner einer Sandbox zuerst im Container leeren, dann auf dem Host entfernen.
   * `auto`: außer unter Linux (Windows, macOS: Links aus dem Container sind vom Host aus nicht löschbar).
   */
  cleanupInContainer: "auto" | "always" | "never";
}

export const DEFAULT_CONFIG: DockerSandboxConfig = {
  workDir: "data/sandboxes",
  image: DEFAULT_IMAGE,
  autoBuildImage: true,
  memory: "8g",
  cpus: "4",
  pidsLimit: 4096,
  defaultTimeoutMs: 10 * 60_000,
  readOnlyRootfs: true,
  allowedPorts: [80, 443],
  writableMountRoots: [],
  allowLocalRepos: false,
  localRepoRoots: [],
  cloneDepth: 0,
  cleanupInContainer: "auto",
};

export function resolveConfig(config: Record<string, unknown>): DockerSandboxConfig {
  return { ...DEFAULT_CONFIG, ...(config as Partial<DockerSandboxConfig>) };
}

export interface DockerSandboxDeps {
  /** Führt `docker` und `git` aus. Standard: echte Prozesse; Tests setzen einen Fake. */
  runner?: CommandRunner;
  /** Wartezeit auf den Egress-Proxy beim Anlegen (Standard 30 Versuche im Abstand von 300 ms) */
  readiness?: { attempts: number; delayMs: number };
  /** Startet `docker exec -i` mit Pipes für `spawn`. Standard: echter Prozess; Tests setzen einen Fake. */
  streamRunner?: StreamRunner;
  /** Zusatzzeit für den Docker-Client über das Zeitlimit hinaus, bevor er hart beendet wird (Standard 20 s). */
  spawnGraceMs?: number;
  /** Wartezeit zwischen SIGTERM und SIGKILL bei `kill()` (Standard 5 s). */
  killGraceMs?: number;
  log?: Logger;
  newId?: () => Id;
  /** Uhr in ms (Standard `Date.now`); Tests steuern damit die Sperrzeit nach einem gescheiterten Neubau. */
  now?: () => number;
  /** Dateisystem-Statistik (Standard `fs.statfs`); Tests setzen einen Fake. */
  statfs?: (path: string) => Promise<{ bsize: number; blocks: number; bavail: number }>;
}

/** Freier und gesamter Platz eines Ortes (`label`: `data` = Arbeitsordner der Klone, `docker` = Datenordner des Docker-Dienstes). */
export interface DiskUsageEntry {
  label: "data" | "docker";
  path: string;
  freeBytes: number;
  totalBytes: number;
}

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Ausgabe von `exec` hat dieselbe Form wie `Workspace.exec`. */
type ExecResult = { code: number; stdout: string; stderr: string };

/** Docker-Befehle, die ein Image herunterladen oder bauen dürfen, brauchen mehr Zeit als die übrigen. */
const SLOW_MS = 10 * 60_000;
const FAST_MS = 60_000;
const BUILD_MS = 30 * 60_000;
/** Nach gescheitertem Neubau eines veralteten Images wird so lange nicht erneut gebaut (je Image, nur im Speicher). */
export const REBUILD_BACKOFF_MS = 30 * 60_000;

/**
 * `SandboxProvider` mit Docker. Je Lauf entstehen:
 *
 * - ein eigener Klon des Repos auf dem Host (`<workDir>/<id>`), eingehängt als `/workspace`,
 * - ein Container (ohne Rechte, mit Grenzen) in einem **internen** Docker-Netz ohne Gateway,
 * - bei nicht leerer `networkAllow`: ein Egress-Proxy-Container, der als Einziger zusätzlich an einem
 *   Netz mit Zugang nach außen hängt und nur Hosts aus `networkAllow` (Ports 80/443) durchlässt.
 *
 * Wer am Proxy vorbei will, findet keine Route: Alles ist ausgehend gesperrt, nicht nur HTTP.
 * Nicht möglich sind damit Protokolle, die nicht über HTTP(S)-Proxys laufen (z. B. Git über SSH).
 */
export class DockerSandboxProvider implements SandboxProvider {
  readonly id = "docker";
  private readonly config: DockerSandboxConfig;
  private readonly workDir: string;
  private readonly run: CommandRunner;
  private readonly log: Logger;
  private readonly newId: () => Id;
  private readonly readiness: { attempts: number; delayMs: number };
  private readonly stream: StreamRunner;
  private readonly spawnGraceMs: number;
  private readonly killGraceMs: number;
  private readonly destroyed = new Set<Id>();
  private readonly builds = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly statfsFn: NonNullable<DockerSandboxDeps["statfs"]>;
  /** Image → Zeitpunkt, bis zu dem nach gescheitertem Neubau mit dem vorhandenen Image gearbeitet wird */
  private readonly rebuildBlockedUntil = new Map<string, number>();

  constructor(config: DockerSandboxConfig, deps: DockerSandboxDeps = {}) {
    this.config = config;
    this.workDir = resolve(config.workDir);
    this.run = deps.runner ?? spawnRunner;
    this.log = deps.log ?? quiet;
    this.newId = deps.newId ?? (() => uuidv7());
    this.now = deps.now ?? Date.now;
    this.statfsFn = deps.statfs ?? ((path) => statfs(path));
    this.readiness = deps.readiness ?? { attempts: 30, delayMs: 300 };
    this.stream = deps.streamRunner ?? nodeStreamRunner;
    this.spawnGraceMs = deps.spawnGraceMs ?? 20_000;
    this.killGraceMs = deps.killGraceMs ?? 5_000;
  }

  /** Erreichbarkeit des Docker-Dienstes prüfen (Version des Servers). */
  async ping(): Promise<{ serverVersion: string }> {
    const r = await this.docker(["version", "--format", "{{.Server.Version}}"], FAST_MS);
    if (r.code !== 0 || r.stdout.trim() === "") {
      throw new SandboxError("docker_unavailable", `Docker ist nicht erreichbar: ${excerpt(r.stderr || r.stdout, 2)}`);
    }
    return { serverVersion: r.stdout.trim() };
  }

  async create(input: Parameters<SandboxProvider["create"]>[0]): Promise<Workspace & { id: Id }> {
    const allow = normalizeAllowList(input.networkAllow ?? []);
    const image = validateImage(input.image ?? this.config.image);
    const proxyImage = validateImage(this.config.proxyImage ?? this.config.image);
    const mounts = validateMounts(input.mounts, this.config.writableMountRoots);
    validateRepoUrl(input.repoUrl, this.localPolicy());
    await validateBranch(this.run, input.branch);

    await this.ping(); // gar nicht erst klonen, wenn es keinen Docker-Dienst gibt

    const id = this.newId();
    const names = resourceNames(id);
    const worktree = join(this.workDir, id);
    const withProxy = allow.length > 0;
    this.log.info("Sandbox wird angelegt", { id, image, hosts: allow.length, mounts: mounts.length });

    try {
      await this.ensureImage(image);
      if (withProxy) await this.ensureImage(proxyImage);

      await mkdir(this.workDir, { recursive: true });
      await cloneRepo(this.run, {
        repoUrl: input.repoUrl,
        branch: input.branch,
        dir: worktree,
        depth: this.config.cloneDepth,
        allowLocal: this.localPolicy(),
        gitEnv: input.gitEnv,
      });

      await this.must(internalNetworkArgs(id, names), FAST_MS, "Netz anlegen");
      if (withProxy) {
        await this.must(egressNetworkArgs(id, names), FAST_MS, "Egress-Netz anlegen");
        await this.must(
          proxyRunArgs({ id, names, image: proxyImage, allow, ports: this.config.allowedPorts }),
          SLOW_MS,
          "Egress-Proxy starten",
        );
        await this.must(proxyConnectArgs(names), FAST_MS, "Egress-Proxy ans Netz nach außen hängen");
        await this.waitForProxy(names);
      }
      await this.must(
        sandboxRunArgs({
          id,
          names,
          image,
          worktree,
          mounts,
          user: this.containerUser(),
          memory: this.config.memory,
          cpus: await this.effectiveCpus(),
          pidsLimit: this.config.pidsLimit,
          readOnlyRootfs: this.config.readOnlyRootfs,
          withProxy,
        }),
        SLOW_MS,
        "Container starten",
      );
      await this.assertRunning(names.container);
    } catch (error) {
      // Nichts halb Angelegtes zurücklassen.
      await this.destroy(id).catch((cleanup: unknown) =>
        this.log.warn("Aufräumen nach fehlgeschlagenem create unvollständig", { id, message: cleanup instanceof Error ? cleanup.message : String(cleanup) }),
      );
      throw error instanceof SandboxError ? error : new SandboxError("create_failed", redact(error instanceof Error ? error.message : String(error)), { cause: error });
    }

    this.log.info("Sandbox bereit", { id });
    return {
      id,
      path: WORKSPACE_PATH,
      branch: input.branch,
      hostPath: worktree,
      exec: (cmd, opts) => this.exec(id, cmd, opts),
      spawn: (cmd, opts) => this.spawn(id, cmd, opts),
    };
  }

  /**
   * Entfernt Container, Proxy, beide Netze und den Klon. Unbekannte oder schon entfernte Sandboxes
   * sind kein Fehler (idempotent). Fehler beim Entfernen werden gesammelt und am Ende gemeldet;
   * die übrigen Schritte laufen trotzdem.
   */
  async destroy(id: Id): Promise<void> {
    const names = resourceNames(id);
    const problems: string[] = [];
    const step = async (what: string, args: string[]): Promise<void> => {
      const r = await this.docker(args, FAST_MS);
      if (r.code !== 0 && !/no such|not found/i.test(r.stderr)) problems.push(`${what}: ${excerpt(r.stderr || r.stdout, 2)}`);
    };
    await step("Container entfernen", ["rm", "-f", names.container]);
    await step("Proxy entfernen", ["rm", "-f", names.proxy]);
    await step("Egress-Netz entfernen", ["network", "rm", names.egressNet]);
    await step("Netz entfernen", ["network", "rm", names.internalNet]);
    const dir = join(this.workDir, id);
    if (this.cleanupInContainer() && existsSync(dir)) {
      // Fehler hier sind kein Abbruch: Danach versucht es der Host; erst wenn auch das scheitert, wird es gemeldet.
      const r = await this.docker(cleanupRunArgs({ image: validateImage(this.config.image), dir, user: this.containerUser() }), SLOW_MS);
      if (r.code !== 0) this.log.warn("Sandbox-Ordner im Container nicht geleert", { id, message: excerpt(r.stderr || r.stdout, 2) });
    }
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      problems.push(`Ordner entfernen: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.destroyed.add(id);
    if (problems.length > 0) throw new SandboxError("destroy_failed", `Sandbox ${id} nicht vollständig entfernt: ${problems.join("; ")}`);
  }

  /** IDs aller Sandboxes, von denen Container oder Ordner übrig sind (z. B. nach einem Absturz des Workers). */
  async list(): Promise<Id[]> {
    const ids = new Set<Id>();
    const r = await this.docker(["ps", "-a", "--filter", `label=${LABEL_MANAGED}=true`, "--format", `{{.Label "${LABEL_SANDBOX}"}}`], FAST_MS);
    if (r.code === 0) for (const line of r.stdout.split(/\r?\n/)) if (line.trim() !== "") ids.add(line.trim());
    try {
      for (const entry of await readdir(this.workDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[0-9a-f-]{36}$/.test(entry.name)) ids.add(entry.name);
      }
    } catch {
      // Arbeitsordner gibt es noch nicht.
    }
    return [...ids].sort();
  }

  /** Auskunft für den Worker: Mounts nach `/workspace/<id>` (weitere Repos) sind erlaubt, siehe `validateMounts` */
  readonly capabilities = { multiRepoMounts: true } as const;

  /** Zahl der laufenden Sandbox-Container dieser Quine-Installation (Label `quine.managed`); `undefined`, wenn Docker nicht antwortet. Wirft nie. */
  async containerCount(): Promise<number | undefined> {
    try {
      const r = await this.docker(["ps", "--filter", `label=${LABEL_MANAGED}=true`, "--format", "{{.ID}}"], FAST_MS);
      if (r.code !== 0) return undefined;
      return r.stdout.split(/\r?\n/).filter((l) => l.trim() !== "").length;
    } catch {
      return undefined;
    }
  }

  /**
   * Freier Platz des Arbeitsordners und des Docker-Datenordners (`docker info` → DockerRootDir). Ein Ort, der sich nicht
   * messen lässt (Remote-Docker, Fehler), fehlt in der Liste; es wirft nie.
   */
  async diskUsage(): Promise<DiskUsageEntry[]> {
    const result: DiskUsageEntry[] = [];
    const measure = async (label: DiskUsageEntry["label"], path: string): Promise<void> => {
      try {
        const s = await this.statfsFn(path);
        const totalBytes = s.blocks * s.bsize;
        if (Number.isFinite(totalBytes) && totalBytes > 0) result.push({ label, path, freeBytes: s.bavail * s.bsize, totalBytes });
      } catch (error) {
        this.log.warn("Plattenplatz nicht messbar", { ort: label, message: error instanceof Error ? error.message : String(error) });
      }
    };
    // Ohne vorhandenen Arbeitsordner (noch kein Job) zählt das übergeordnete Dateisystem.
    let dataPath = this.workDir;
    while (!existsSync(dataPath) && dirname(dataPath) !== dataPath) dataPath = dirname(dataPath);
    await measure("data", dataPath);
    const info = await this.docker(["info", "--format", "{{.DockerRootDir}}"], FAST_MS).catch(() => undefined);
    const root = info !== undefined && info.code === 0 ? info.stdout.trim() : "";
    // Nur messen, wenn der Pfad auf diesem Rechner existiert (bei Remote-Docker wäre der Wert sonst falsch).
    if (root !== "" && existsSync(root)) await measure("docker", root);
    return result;
  }

  /**
   * Entfernt Versionen des Sandbox-Images, die nicht mehr zu `IMAGE_REVISION` passen: nur Images mit dem Label
   * `quine.image.version` und anderem Wert, die kein Container (auch kein gestoppter) nutzt, und nur ohne `-f`.
   * Fremde Images ohne das Label bleiben unberührt. Gibt die entfernten Image-IDs zurück.
   */
  async pruneOldImages(): Promise<string[]> {
    const ls = await this.docker(["image", "ls", "--all", "--no-trunc", "--filter", `label=${IMAGE_REVISION_LABEL}`, "--format", "{{.ID}}"], FAST_MS);
    if (ls.code !== 0) return [];
    const removed: string[] = [];
    for (const imageId of new Set(ls.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== ""))) {
      const inspect = await this.docker(["image", "inspect", "--format", `{{index .Config.Labels "${IMAGE_REVISION_LABEL}"}}`, imageId], FAST_MS);
      const version = inspect.code === 0 ? inspect.stdout.trim() : "";
      if (version === "" || version === IMAGE_REVISION) continue;
      const users = await this.docker(["ps", "-a", "-q", "--filter", `ancestor=${imageId}`], FAST_MS);
      if (users.code !== 0 || users.stdout.trim() !== "") continue;
      const rm = await this.docker(["image", "rm", imageId], FAST_MS);
      if (rm.code === 0) removed.push(imageId);
      else this.log.debug("Altes Sandbox-Image bleibt (in Benutzung)", { image: imageId, message: excerpt(rm.stderr || rm.stdout, 1) });
    }
    if (removed.length > 0) this.log.info("Alte Sandbox-Images entfernt", { anzahl: removed.length });
    return removed;
  }

  /**
   * Führt einen Befehl im Container aus (ohne Shell, im Klon). Das Zeitlimit gilt im Container:
   * `timeout` beendet den Befehl (Exitcode 124), nicht nur den Docker-Client.
   */
  async exec(id: Id, cmd: readonly string[], opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
    assertSandboxId(id);
    if (this.destroyed.has(id)) throw new SandboxError("destroyed", `Sandbox ${id} wurde entfernt`);
    if (!Array.isArray(cmd) || cmd.length === 0 || cmd[0] === "" || cmd.some((c) => typeof c !== "string" || c.includes("\u0000"))) {
      throw new SandboxError("invalid_input", "exec: cmd muss eine nicht leere Liste von Texten sein");
    }
    const timeoutMs = opts.timeoutMs ?? this.config.defaultTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new SandboxError("invalid_input", "exec: timeoutMs muss größer als 0 sein");

    const { container } = resourceNames(id);
    // Der Client bekommt etwas mehr Zeit als der Befehl, damit `timeout` zuerst greift und der Exitcode stimmt.
    const result = await this.run("docker", execArgs(container, cmd, timeoutMs), { timeoutMs: timeoutMs + 20_000 });
    if (result.code === 127 && /nicht gefunden|nicht gestartet/.test(result.stderr)) {
      throw new SandboxError("docker_unavailable", `docker nicht verfügbar: ${excerpt(result.stderr)}`);
    }
    if (result.timedOut || result.code === 124 || result.code === 137) {
      return { code: 124, stdout: result.stdout, stderr: `${result.stderr}${result.stderr.endsWith("\n") || result.stderr === "" ? "" : "\n"}[Zeitlimit von ${timeoutMs} ms überschritten]\n` };
    }
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }

  /**
   * Startet einen Prozess im Container (`docker exec -i`) und liefert seine Ausgabe fortlaufend:
   * stdout zeilenweise, stderr gesammelt (letzte 64 KiB), `wait()` mit Exitcode (124 bei Zeitlimit),
   * `kill()` (SIGTERM, nach 5 s SIGKILL). `stdin` wird geschrieben und dann geschlossen.
   *
   * **`env` gelangt nie auf eine Befehlszeile:** Der Docker-Client bekommt nur `--env NAME` und liest
   * den Wert aus seiner eigenen Umgebung, damit er weder in der Prozessliste des Hosts noch im Log
   * auftaucht. Der Wert gilt nur für diesen Prozess, nicht für den Container (`docker inspect`).
   * Namen, die den Docker-Client selbst beeinflussen würden (`PATH`, `HOME`, `DOCKER_*` …), sind verboten.
   *
   * Im Container startet ein kleines `sh`, das seine PID in eine Datei schreibt und dann den Befehl
   * ersetzt (`exec`). So kann `kill()` den Prozess im Container erreichen; das Beenden des Docker-Clients
   * allein würde ihn weiterlaufen lassen. Mit `timeoutMs` läuft der Befehl unter `timeout -k 5`.
   */
  spawn(id: Id, cmd: readonly string[], opts: { env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {}): SpawnedProcess {
    assertSandboxId(id);
    if (this.destroyed.has(id)) throw new SandboxError("destroyed", `Sandbox ${id} wurde entfernt`);
    if (!Array.isArray(cmd) || cmd.length === 0 || cmd[0] === "" || cmd.some((c) => typeof c !== "string" || c.includes("\u0000"))) {
      throw new SandboxError("invalid_input", "spawn: cmd muss eine nicht leere Liste von Texten sein");
    }
    const env = validateEnv(opts.env);
    if (opts.stdin !== undefined && typeof opts.stdin !== "string") throw new SandboxError("invalid_input", "spawn: stdin muss ein Text sein");
    if (opts.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)) {
      throw new SandboxError("invalid_input", "spawn: timeoutMs muss größer als 0 sein");
    }

    const { container } = resourceNames(id);
    const pidFile = `/tmp/quine-spawn-${randomUUID()}.pid`;
    const inner =
      opts.timeoutMs === undefined ? [...cmd] : ["timeout", "-k", "5", String(Math.max(1, Math.ceil(opts.timeoutMs / 1000))), ...cmd];
    const args = [
      "exec",
      "-i",
      "-w",
      WORKSPACE_PATH,
      ...Object.keys(env).flatMap((name) => ["--env", name]), // nur der Name; der Wert kommt aus der Umgebung des Clients
      container,
      "sh",
      "-c",
      'echo $$ > "$1" 2>/dev/null; shift; exec "$@"',
      "sh",
      pidFile,
      ...inner,
    ];
    this.log.debug("Prozess in Sandbox gestartet", { id, command: cmd[0], envNames: Object.keys(env), timeoutMs: opts.timeoutMs });

    const child = this.stream("docker", args, { env });
    return wrapProcess(child, opts.stdin, {
      backstopMs: opts.timeoutMs === undefined ? undefined : opts.timeoutMs + this.spawnGraceMs,
      killGraceMs: this.killGraceMs,
      killInside: async (signal) => {
        const r = await this.docker(
          ["exec", container, "sh", "-c", 'p=$(cat "$1" 2>/dev/null) && [ -n "$p" ] && kill -s "$2" "$p"', "sh", pidFile, signal],
          FAST_MS,
        );
        if (r.code !== 0) this.log.debug("Signal im Container nicht zugestellt", { id, signal, code: r.code });
      },
    });
  }

  // ---- intern ------------------------------------------------------------

  private hostCpus: Promise<number | undefined> | undefined;

  /**
   * `cpus` aus der Konfiguration, höchstens so viele, wie Docker hat. Docker lehnt `--cpus` über der Zahl der CPUs ab
   * („range of CPUs is from 0.01 to N“), z. B. auf kleinen Rechnern, bei knapper Einstellung von Docker Desktop oder
   * auf CI-Runnern. Unbekannte Zahl: Konfiguration unverändert.
   */
  private async effectiveCpus(): Promise<string> {
    this.hostCpus ??= this.docker(["info", "--format", "{{.NCPU}}"], FAST_MS).then(
      (r) => {
        const n = Number.parseInt(r.stdout.trim(), 10);
        return r.code === 0 && Number.isFinite(n) && n > 0 ? n : undefined;
      },
      () => undefined,
    );
    return clampCpus(this.config.cpus, await this.hostCpus);
  }

  private docker(args: string[], timeoutMs: number): Promise<RunResult> {
    return this.run("docker", args, { timeoutMs });
  }

  /** Führt `docker …` aus und wirft bei Fehlern mit der Ausgabe (geschwärzt). */
  private async must(args: string[], timeoutMs: number, what: string): Promise<RunResult> {
    const r = await this.docker(args, timeoutMs);
    if (r.code !== 0) throw new SandboxError("create_failed", `${what} fehlgeschlagen: ${excerpt(r.stderr || r.stdout, 3, 500, END)}`);
    return r;
  }

  private localPolicy(): LocalRepoPolicy {
    return this.config.allowLocalRepos ? true : this.config.localRepoRoots.map((root) => resolve(root));
  }

  private cleanupInContainer(): boolean {
    const mode = this.config.cleanupInContainer;
    return mode === "always" || (mode === "auto" && process.platform !== "linux");
  }

  private containerUser(): string {
    // Linux: Dateien im Klon sollen dem Benutzer des Workers gehören, sonst lässt sich der Ordner nicht mehr löschen.
    // Docker Desktop (Windows, macOS) ordnet Besitzer selbst zu.
    if (process.platform === "linux" && typeof process.getuid === "function" && typeof process.getgid === "function") {
      return `${process.getuid()}:${process.getgid()}`;
    }
    return "1000:1000";
  }

  /** Das Standard-Image wird bei Bedarf aus `image/` gebaut, einmal gleichzeitig. Andere Images holt Docker selbst. */
  private async ensureImage(image: string): Promise<void> {
    if (image !== DEFAULT_IMAGE || !this.config.autoBuildImage) return;
    // Sperrzeit nach gescheitertem Neubau: direkt mit dem vorhandenen Image weiterarbeiten, ohne Bau und ohne weitere Warnung.
    const blockedUntil = this.rebuildBlockedUntil.get(image);
    if (blockedUntil !== undefined) {
      if (this.now() < blockedUntil) return;
      this.rebuildBlockedUntil.delete(image);
    }
    let build = this.builds.get(image);
    if (!build) {
      build = (async () => {
        const present = await this.docker(["image", "inspect", "--format", `{{index .Config.Labels "${IMAGE_REVISION_LABEL}"}}`, image], FAST_MS);
        let outdated: { found: string } | undefined;
        if (present.code === 0) {
          const found = present.stdout.trim();
          if (found === IMAGE_REVISION) return;
          outdated = { found: found === "" ? "(ohne Kennzeichnung)" : found };
          this.log.warn("Sandbox-Image ist veraltet (ohne Chromium für Playwright), wird neu gebaut", { image, gefunden: outdated.found, erwartet: IMAGE_REVISION });
        } else {
          this.log.info("Sandbox-Image fehlt, wird gebaut (dauert beim ersten Mal einige Minuten)", { image });
        }
        const r = await this.docker(["build", "--tag", image, IMAGE_DIR], BUILD_MS);
        const output = buildLog(r);
        if (r.code === 0) {
          this.log.info("Sandbox-Image gebaut", { image, ausgabe: output });
          await this.pruneOldImages().catch((error: unknown) => this.log.warn("Alte Sandbox-Images konnten nicht entfernt werden", { message: error instanceof Error ? error.message : String(error) }));
          return;
        }
        this.log.warn("Bau des Sandbox-Images fehlgeschlagen", { image, code: r.code, ausgabe: output });
        // Ende-Auszug: Bei Docker steht die Ursache am Ende der Ausgabe.
        const cause = excerpt(r.stderr || r.stdout, 3, 500, END);
        if (outdated) {
          // Rückfall: mit dem vorhandenen Image weiterarbeiten; erst nach der Sperrzeit wird erneut gebaut.
          this.rebuildBlockedUntil.set(image, this.now() + REBUILD_BACKOFF_MS);
          this.log.warn("Neubau fehlgeschlagen, arbeite mit vorhandenem Image weiter", { image, gefunden: outdated.found, erwartet: IMAGE_REVISION, ursache: cause });
          return;
        }
        throw new SandboxError("image_failed", `Image ${image} konnte nicht gebaut werden: ${cause}`);
      })().finally(() => this.builds.delete(image));
      this.builds.set(image, build);
    }
    await build;
  }

  private async waitForProxy(names: ResourceNames): Promise<void> {
    let last = "";
    for (let attempt = 0; attempt < this.readiness.attempts; attempt++) {
      const r = await this.docker(proxyReadyArgs(names), FAST_MS);
      if (r.code === 0) return;
      last = r.stderr;
      await new Promise((done) => setTimeout(done, this.readiness.delayMs));
    }
    throw new SandboxError("create_failed", `Egress-Proxy nimmt keine Verbindungen an: ${excerpt(last)}`);
  }

  private async assertRunning(container: string): Promise<void> {
    const r = await this.docker(["inspect", "--format", "{{.State.Running}}", container], FAST_MS);
    if (r.code !== 0 || r.stdout.trim() !== "true") {
      const logs = await this.docker(["logs", "--tail", "20", container], FAST_MS);
      throw new SandboxError("create_failed", `Container läuft nicht: ${excerpt(logs.stderr || logs.stdout || r.stderr, 3, 500, END)}`);
    }
  }
}

/** Ausgabe von `docker build` (stdout und stderr) fürs Log: geschwärzt, höchstens die letzten 200 Zeilen und 20 KB. */
function buildLog(r: RunResult): string {
  const lines = redact([r.stdout, r.stderr].filter((t) => t.trim() !== "").join("\n")).split(/\r?\n/);
  const tail = lines.slice(-200).join("\n");
  return tail.length > 20_000 ? `...${tail.slice(-20_000)}` : tail;
}

/** Docker-Ausgaben: Auszug vom Ende (siehe `excerpt`). Vorn bleibt es dort, wo eine kurze Meldung vorn steht (Erreichbarkeit, Proxy, Aufräumen, git). */
const END = { from: "end" } as const;

/** Namen, die der Docker-Client selbst auswertet: Wer sie setzt, würde nicht nur den Prozess im Container, sondern den Client verändern. */
const RESERVED_ENV = /^(DOCKER_.*|PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|XDG_.*|SSH_.*|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|http_proxy|https_proxy|no_proxy|LD_.*)$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Prüft die Umgebung eines Prozesses. Werte werden nie in Fehlermeldungen genannt. */
export function validateEnv(env: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (!ENV_NAME.test(name)) throw new SandboxError("invalid_input", `spawn: ungültiger Name für eine Umgebungsvariable: ${JSON.stringify(name).slice(0, 60)}`);
    if (RESERVED_ENV.test(name)) throw new SandboxError("invalid_input", `spawn: ${name} ist für den Docker-Client reserviert und lässt sich nicht an den Prozess geben`);
    if (typeof value !== "string" || value.includes("\u0000") || value.includes("\n")) {
      throw new SandboxError("invalid_input", `spawn: Wert von ${name} ist ungültig (kein Text, Zeilenumbruch oder NUL)`);
    }
    result[name] = value;
  }
  return result;
}

export type { MountInput };

/** Begrenzt `cpus` (Text wie "4" oder "1.5") auf `available`; ungültige oder unbekannte Werte bleiben unverändert. */
export function clampCpus(configured: string, available: number | undefined): string {
  const wanted = Number.parseFloat(configured);
  if (available === undefined || !Number.isFinite(wanted) || wanted <= available) return configured;
  return String(available);
}
