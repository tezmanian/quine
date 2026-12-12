import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger, Project, ScmProvider } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import { scrubText } from "./mcp/limits.js";

/**
 * Lesender Zugriff auf `inbox/` im Standard-Branch eines Projekts (MCP-Werkzeug `list_inbox`, Entscheidung 0032). Der Server ruft
 * dafür Git selbst auf, nur lesend: `git ls-remote --symref`, ein flacher Fetch ohne Blobs in einen dauerhaften, schlanken Spiegel
 * je Projekt (`<dataDir>/inbox-mirror/<projectId>`, Bare-Repo), `ls-tree`, die Größenprüfung per `cat-file --batch-check` und ein gebündeltes `cat-file --batch` nur für Blobs bis zum Limit. Kein Push, keine
 * Schreiboperation auf das Repo. Zugangsdaten kommen allein aus `ScmProvider.gitAuth` als Umgebung des Prozesses, nie als URL oder
 * Argument; die Remote-URL steht nie in der Git-Config des Spiegels, sondern wird je Aufruf per Umgebung übergeben. Fehlertexte von
 * Git sind vor der Ausgabe maskiert. Ein Gesamtzeitlimit gilt über alle Schritte; schlägt eine Aktualisierung fehl, wird der letzte
 * erfolgreiche Stand mit Alter geliefert. Ein beschädigter Spiegel wird gelöscht und beim nächsten Abruf neu aufgebaut.
 */

export interface InboxFile {
  name: string;
  size: number;
  /** Inhalt; `null`, wenn die Datei größer als das Limit ist */
  content: string | null;
}

/** Ergebnis von `files()`: bei `stale` ist die Aktualisierung fehlgeschlagen, `files` ist der letzte erfolgreiche Stand. */
export interface InboxResult {
  files: InboxFile[];
  stale: boolean;
  /** Alter des Stands in Sekunden */
  ageSeconds: number;
  /** Grund der fehlgeschlagenen Aktualisierung (nur bei `stale`) */
  error?: string;
}

export interface InboxScm {
  scm: Pick<ScmProvider, "cloneUrl" | "gitAuth">;
  defaultBase: string;
}

export interface InboxReaderOptions {
  dataDir: string;
  log: Logger;
  /** SCM-Plugin eines Projekts (`ScmRegistry.get`) */
  scmFor: (pluginName: string) => InboxScm | undefined;
  /** Git-Programm und vorangestellte Argumente; nur für Tests änderbar */
  gitPrefix?: string[];
  gitBin?: string;
  /** Limit je Git-Aufruf */
  timeoutMs?: number;
  /** Limit für eine ganze Aktualisierung (alle Schritte) */
  totalTimeoutMs?: number;
  maxFileBytes?: number;
  maxFiles?: number;
  cacheMs?: number;
  now?: () => number;
}

export const INBOX_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.md$/;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REMOTE_TIMEOUT_MS = 5_000;

const unavailable = (message: string): ApiError => new ApiError(503, "inbox_unavailable", message);

export const isInboxFileName = (name: string): boolean => INBOX_FILE_PATTERN.test(name) && !name.includes("..");

const validBranch = (name: string): boolean => BRANCH_PATTERN.test(name) && !name.includes("..") && !name.endsWith("/") && !name.endsWith(".lock");

const formatLimit = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 100) / 10} s` : `${ms} ms`);

class StepTimeout extends Error {}

export class InboxReader {
  private readonly gitBin: string;
  private readonly gitPrefix: string[];
  private readonly timeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; repoUrl: string; files: InboxFile[] }>();
  private readonly inflight = new Map<string, Promise<InboxResult>>();

  constructor(private readonly options: InboxReaderOptions) {
    this.gitBin = options.gitBin ?? "git";
    this.gitPrefix = options.gitPrefix ?? [];
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.totalTimeoutMs = options.totalTimeoutMs ?? 20_000;
    this.maxFileBytes = options.maxFileBytes ?? 100_000;
    this.maxFiles = options.maxFiles ?? 200;
    this.cacheMs = options.cacheMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * Dateien (Name, Größe, Inhalt) aus `inbox/`, nach Name sortiert. Je Projekt höchstens ein Abruf gleichzeitig, 60 s zwischengespeichert.
   * Schlägt die Aktualisierung fehl und gibt es einen älteren Stand, kommt dieser mit `stale: true` und Alter zurück.
   */
  async files(project: Pick<Project, "id" | "repoUrl" | "scmPlugin">): Promise<InboxResult> {
    const cached = this.cache.get(project.id);
    const usable = cached && cached.repoUrl === project.repoUrl ? cached : undefined;
    const age = (): number => (usable ? Math.max(0, Math.floor((this.now() - usable.at) / 1000)) : 0);
    if (usable && this.now() - usable.at < this.cacheMs) return { files: usable.files, stale: false, ageSeconds: age() };
    const running = this.inflight.get(project.id);
    if (running) return running;
    const job = this.load(project)
      .then((files): InboxResult => {
        this.cache.set(project.id, { at: this.now(), repoUrl: project.repoUrl, files });
        return { files, stale: false, ageSeconds: 0 };
      })
      .catch((error: unknown): InboxResult => {
        if (!usable) throw error;
        const message = error instanceof Error ? error.message : String(error);
        this.options.log.warn("inbox/: Aktualisierung fehlgeschlagen, alter Stand wird geliefert", { project: project.id, ageSeconds: age() });
        return { files: usable.files, stale: true, ageSeconds: age(), error: message };
      })
      .finally(() => this.inflight.delete(project.id));
    this.inflight.set(project.id, job);
    return job;
  }

  private async load(project: Pick<Project, "id" | "repoUrl" | "scmPlugin">): Promise<InboxFile[]> {
    const entry = this.options.scmFor(project.scmPlugin);
    if (!entry) throw unavailable(`SCM-Plugin ${project.scmPlugin} ist nicht geladen`);
    if (!PROJECT_ID_PATTERN.test(project.id)) throw unavailable("Ungültige Projekt-ID");
    let secrets: string[] = [];
    let step = "init";
    let mirror: string | undefined;
    let timedOut = false;
    const started = performance.now();
    try {
      const cloneUrl = await entry.scm.cloneUrl(project.repoUrl);
      const auth = (await entry.scm.gitAuth(project.repoUrl)).env;
      secrets = secretsOf(auth);
      if (/\/\/[^/@]+@/.test(cloneUrl)) secrets.push(cloneUrl);
      mirror = join(this.options.dataDir, "inbox-mirror", project.id);
      await this.prepareMirror(mirror, project.repoUrl);
      const env = this.env(auth, mirror, cloneUrl);
      const left = (): number => this.totalTimeoutMs - (performance.now() - started);
      const run = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
        step = name;
        const t = performance.now();
        try {
          return await fn();
        } finally {
          this.options.log.info("inbox/: Schritt", { project: project.id, step: name, ms: Math.round(performance.now() - t) });
        }
      };
      const git = (args: string[], opts: { input?: string; max?: number; limit?: number; env?: Record<string, string> } = {}): Promise<Buffer> =>
        this.git(args, mirror as string, opts.env ?? env, opts.max ?? 1_000_000, left(), opts.limit ?? this.timeoutMs, opts.input);

      let branch = entry.defaultBase;
      await run("ls-remote", async () => {
        try {
          const head = (await git(["ls-remote", "--symref", cloneUrl, "HEAD"], { limit: REMOTE_TIMEOUT_MS })).toString("utf8");
          const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head);
          if (m?.[1] !== undefined && validBranch(m[1])) branch = m[1];
        } catch {
          // Rückfall: defaultBase; der Fetch meldet, wenn auch das nicht geht
        }
      });
      if (!validBranch(branch)) throw unavailable("Der Standard-Branch hat keinen gültigen Namen");

      await run("fetch", () => git(["fetch", "--quiet", "--depth=1", "--filter=blob:none", "--no-tags", "--no-write-fetch-head", "origin", `+refs/heads/${branch}:refs/remotes/inbox/head`]));
      const listing = (await run("ls-tree", () => git(["ls-tree", "-r", "-z", "refs/remotes/inbox/head", "--", "inbox/"]))).toString("utf8");
      const wanted: { name: string; sha: string }[] = [];
      for (const row of listing.split("\0")) {
        const m = /^(\d{6}) blob ([0-9a-f]{40,64})\t(.+)$/s.exec(row);
        if (!m) continue; // Untermodule und Ungültiges
        const [, mode, sha, path] = m;
        if (mode !== "100644" && mode !== "100755") continue; // keine Symlinks
        if (path === undefined || !path.startsWith("inbox/")) continue;
        const name = path.slice("inbox/".length);
        if (!isInboxFileName(name) || sha === undefined) continue; // Unterordner enthalten "/" und fallen hier heraus
        wanted.push({ name, sha });
      }
      wanted.sort((a, b) => a.name.localeCompare(b.name));
      const chosen = wanted.slice(0, this.maxFiles);
      const files: InboxFile[] = [];
      if (chosen.length > 0) {
        // Fehlende Blobs in einem einzigen Fetch holen (ein Roundtrip); ohne Nachladen je Objekt, sonst bliebe es bei einem Roundtrip je Datei
        const shas = [...new Set(chosen.map((c) => c.sha))];
        const noLazy = { ...env, GIT_NO_LAZY_FETCH: "1" };
        const check = (await run("blobs-check", () => git(["cat-file", "--batch-check"], { input: shas.map((s) => `${s}\n`).join(""), env: noLazy }))).toString("utf8");
        const sizes = new Map<string, number>();
        const missing: string[] = [];
        // Ausgabe von --batch-check: "<sha> blob <size>" oder "<sha> missing"
        const parseSizes = (text: string, allowMissing: boolean): void => {
          const lines = text.split("\n").filter((l) => l !== "");
          for (const line of lines) {
            const parts = line.split(" ");
            if (allowMissing && parts.length === 2 && parts[1] === "missing" && /^[0-9a-f]{40,64}$/.test(parts[0] ?? "")) {
              missing.push(parts[0] as string);
              continue;
            }
            const size = Number(parts[2]);
            if (parts.length !== 3 || parts[1] !== "blob" || !/^[0-9a-f]{40,64}$/.test(parts[0] ?? "") || !/^\d+$/.test(parts[2] ?? "") || !Number.isSafeInteger(size)) {
              throw new Error("Unerwartete Ausgabe von cat-file");
            }
            sizes.set(parts[0] as string, size);
          }
        };
        parseSizes(check, true);
        if (missing.length > 0) {
          await run("blobs-fetch", () => git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", ...missing]));
          const again = (await run("blobs-size", () => git(["cat-file", "--batch-check"], { input: missing.map((s) => `${s}\n`).join(""), env: noLazy }))).toString("utf8");
          parseSizes(again, false);
        }
        for (const s of shas) if (!sizes.has(s)) throw new Error("Unerwartete Ausgabe von cat-file");
        // Nur kleine Blobs lesen: große Dateien werden nur mit Größe gelistet
        const small = shas.filter((s) => (sizes.get(s) as number) <= this.maxFileBytes);
        const contents = new Map<string, string>();
        if (small.length > 0) {
          const total = small.reduce((sum, s) => sum + (sizes.get(s) as number), 0);
          const out = await run("cat-file", () => git(["cat-file", "--batch"], { input: small.map((s) => `${s}\n`).join(""), max: total + small.length * 256 + 1024, env: noLazy }));
          let pos = 0;
          for (const sha of small) {
            const nl = out.indexOf(0x0a, pos);
            if (nl < 0) throw new Error("Unerwartete Ausgabe von cat-file");
            const header = out.subarray(pos, nl).toString("utf8").split(" ");
            const size = Number(header[2]);
            if (header[1] !== "blob" || !Number.isFinite(size)) throw new Error("Unerwartete Ausgabe von cat-file");
            contents.set(sha, out.subarray(nl + 1, nl + 1 + size).toString("utf8"));
            pos = nl + 1 + size + 1;
          }
        }
        for (const c of chosen) files.push({ name: c.name, size: sizes.get(c.sha) as number, content: contents.get(c.sha) ?? null });
      }
      return files;
    } catch (error) {
      if (error instanceof StepTimeout) timedOut = true;
      const text = this.mask(error, secrets);
      this.options.log.warn("inbox/ konnte nicht gelesen werden", { project: project.id, step, ms: Math.round(performance.now() - started), error: text });
      // Möglicherweise beschädigter Spiegel: nur bei Fehlern beim Lesen/Parsen löschen (kein Zeitlimit, nicht bei Netz-/Auth-Fehlern in ls-remote/fetch)
      const readSteps = ["ls-tree", "blobs-check", "blobs-size", "cat-file"];
      if (mirror !== undefined && !timedOut && !(error instanceof ApiError) && readSteps.includes(step)) await rm(mirror, { recursive: true, force: true }).catch(() => undefined);
      if (error instanceof ApiError) throw error;
      throw unavailable(`inbox/ konnte nicht gelesen werden (${text})`);
    }
  }

  /** Legt den Spiegel an; wechselt die Repo-URL oder fehlt die Markierung, wird er neu aufgebaut. */
  private async prepareMirror(mirror: string, repoUrl: string): Promise<void> {
    const marker = join(mirror, "quine-repo-url");
    const current = await readFile(marker, "utf8").catch(() => undefined);
    if (current === repoUrl) return;
    await rm(mirror, { recursive: true, force: true });
    await mkdir(mirror, { recursive: true });
    await this.initGit(mirror);
    await writeFile(marker, repoUrl);
  }

  private initGit(mirror: string): Promise<void> {
    const initEnv: Record<string, string> = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: mirror, LC_ALL: "C" };
    return new Promise((resolve, reject) => {
      execFile(
        this.gitBin,
        [...this.gitPrefix, "init", "--bare", "--quiet"],
        { cwd: mirror, env: initEnv as NodeJS.ProcessEnv, timeout: this.timeoutMs, killSignal: "SIGKILL", encoding: "utf8" },
        (error) => {
          if (!error) resolve();
          else if ((error as { killed?: boolean }).killed === true) reject(new StepTimeout(`Zeitlimit von ${formatLimit(this.timeoutMs)} im Schritt init überschritten`));
          else reject(Object.assign(new Error(error.message), { stderr: "" }));
        },
      );
    });
  }

  /** Umgebung für Git: Zugangsdaten des Plugins plus die Remote `origin` (URL nur hier, nicht in der Git-Config des Spiegels). */
  private env(auth: Record<string, string>, mirror: string, cloneUrl: string): Record<string, string> {
    const count = Number(auth["GIT_CONFIG_COUNT"] ?? "0");
    const n = Number.isInteger(count) && count >= 0 ? count : 0;
    const extra: [string, string][] = [
      ["remote.origin.url", cloneUrl],
      ["remote.origin.promisor", "true"],
      ["remote.origin.partialclonefilter", "blob:none"],
    ];
    const env: Record<string, string> = { ...auth, GIT_TERMINAL_PROMPT: "0", PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: mirror, LC_ALL: "C", GIT_CONFIG_COUNT: String(n + extra.length) };
    extra.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${n + i}`] = key;
      env[`GIT_CONFIG_VALUE_${n + i}`] = value;
    });
    return env;
  }

  private mask(error: unknown, secrets: readonly string[]): string {
    const text = error instanceof Error ? ((error as { stderr?: string }).stderr || error.message) : String(error);
    const line = text.split("\n").find((l) => l.trim() !== "") ?? "unbekannter Fehler";
    return scrubText(line, secrets).slice(0, 300);
  }

  private git(args: string[], cwd: string, env: Record<string, string>, maxBuffer: number, leftMs: number, callMs: number, input?: string): Promise<Buffer> {
    const stepName = args[0] ?? "git";
    const totalBound = leftMs < callMs;
    const limit = Math.floor(Math.min(callMs, leftMs));
    const timeoutText = (): string => `Zeitlimit von ${formatLimit(totalBound ? this.totalTimeoutMs : callMs)} im Schritt ${stepName} überschritten`;
    if (limit < 1) return Promise.reject(new StepTimeout(timeoutText()));
    return new Promise((resolve, reject) => {
      const child = execFile(this.gitBin, [...this.gitPrefix, ...args], { cwd, env: env as NodeJS.ProcessEnv, timeout: limit, killSignal: "SIGKILL", maxBuffer, encoding: "buffer" }, (error, stdout, stderr) => {
        if (error) {
          if ((error as { killed?: boolean }).killed === true) reject(new StepTimeout(timeoutText()));
          else reject(Object.assign(new Error(error.message), { stderr: stderr.toString("utf8") }));
        } else resolve(stdout);
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input ?? "");
    });
  }
}

/** Werte, die nie in Fehlertexten stehen dürfen: ganze Werte und ihre Teile (z. B. der Teil nach `Authorization: basic`). */
function secretsOf(env: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const value of Object.values(env)) {
    out.add(value);
    for (const part of value.split(/[\s:]+/)) if (part.length >= 8) out.add(part);
  }
  return [...out];
}
