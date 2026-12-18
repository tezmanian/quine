import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import { listen, startQuine, type Quine, type RunningServer, type ServerConfig } from "@quine/server";
import type { AgentEvent, AgentTask, FactoryEvent, Project, Run, Task, Workspace } from "@quine/plugin-sdk";
import { prepareWorker, runGit, runGitBuffer, type GitBufferRunner, type GitRunner, type JobOutcome, type PreparedWorker, type WorkerConfig } from "../src/index.js";
import { silentLogger } from "../src/log.js";

export const TOKEN = "test-worker-token";
export const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "plugins");

const dirs: string[] = [];
const links: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

export interface RemoveTreeOptions {
  /** Zusätzliche Versuche nach dem ersten (Standard 20) */
  retries?: number;
  /** Wartezeit zwischen den Versuchen in ms (Standard 250) */
  delayMs?: number;
  warn?: (message: string) => void;
  /** Löschfunktion (für Tests austauschbar) */
  rm?: (dir: string) => Promise<void>;
}

const TRANSIENT = new Set(["ENOTEMPTY", "EBUSY", "EPERM"]);

/**
 * Löscht ein Test-Verzeichnis. Wächst es währenddessen noch (nachlaufende Schreibvorgänge), wird bei ENOTEMPTY/EBUSY/EPERM erneut versucht.
 * Bleibt es danach belegt, wird nur gewarnt (temporäre Ordner), andere Fehler werden weitergeworfen.
 */
export async function removeTree(dir: string, opts: RemoveTreeOptions = {}): Promise<boolean> {
  const { retries = 20, delayMs = 250, warn = (m: string) => console.warn(m) } = opts;
  const rm = opts.rm ?? ((d: string) => rmAsync(d, { recursive: true, force: true }));
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(dir);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === undefined || !TRANSIENT.has(code)) throw e;
      if (attempt >= retries) {
        warn(`Test-Verzeichnis ${dir} konnte nicht gelöscht werden (${code}) nach ${attempt + 1} Versuchen`);
        return false;
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch((e: unknown) => console.warn(`Aufräumen fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`));
  }
  // nachlaufende Schreibvorgänge der Server-Handler abschließen lassen
  await new Promise<void>((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  for (const l of links.splice(0)) {
    try {
      unlinkSync(l);
    } catch {
      // schon weg
    }
  }
  for (const d of dirs.splice(0)) await removeTree(d);
});

type ProbeRunner = (file: string) => void;
const runProbe: ProbeRunner = (file) => void execFileSync(file, [], { stdio: "ignore" });
const execCache = new Map<string, boolean>();

/**
 * Erlaubt `probeDir` das Ausführen von Dateien? Probe: ein Skript mit Shebang anlegen und starten.
 * Nur EACCES/EPERM gelten als „noexec“ (z. B. `/tmp` als tmpfs in der Sandbox); bei anderen Fehlern bleibt es beim Ordner.
 * Das Ergebnis wird je Ordner zwischengespeichert (nur mit dem echten Runner).
 */
export function execTmpBase(probeDir: string = tmpdir(), run?: ProbeRunner): boolean {
  if (!run) {
    const cached = execCache.get(probeDir);
    if (cached !== undefined) return cached;
  }
  const script = join(mkdtempSync(join(probeDir, "quine-exec-probe-")), "probe.sh");
  let allowed = true;
  try {
    writeFileSync(script, "#!/bin/sh\nexit 0\n");
    chmodSync(script, 0o755);
    (run ?? runProbe)(script);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") allowed = false;
  } finally {
    rmSync(dirname(script), { recursive: true, force: true });
  }
  if (!run) execCache.set(probeDir, allowed);
  return allowed;
}

/** Basisordner für Test-Ordner mit ausführbaren Dateien (Hooks): `tmpdir()`, bei noexec `<git-common-dir>/quine-test-tmp` (nie im Diff). */
export function testBase(probeDir: string = tmpdir(), run?: ProbeRunner): string {
  if (execTmpBase(probeDir, run)) return probeDir;
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dirname(fileURLToPath(import.meta.url)), encoding: "utf8" }).trim();
  const base = join(common, "quine-test-tmp");
  mkdirSync(base, { recursive: true });
  return base;
}

export function tempDir(prefix = "quine-worker-test-"): string {
  const dir = mkdtempSync(join(testBase(), prefix));
  dirs.push(dir);
  return dir;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wartet, bis `fn` einen Wert liefert (statt fester Wartezeiten). */
export async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 8000, what = "Bedingung"): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() - start > ms) throw new Error(`waitFor: ${what} nicht erfüllt nach ${ms} ms`);
    await sleep(10);
  }
}

// ---------------------------------------------------------------------------
// Zustand der gefälschten Plugins (liegt in globalThis, weil der Plugin-Host sie per Import lädt)
// ---------------------------------------------------------------------------

export interface FakeAgentState {
  detect?: () => Promise<{ installed: boolean; version?: string; auth: "subscription" | "apikey" | "none" }>;
  /** Was `run` tut; Standard: sofort `done` ok */
  script?: (task: AgentTask, ws: Workspace, state: FakeAgentState) => AsyncIterable<AgentEvent>;
  onCancel?: (runId: string) => void;
  runs?: { task: AgentTask; ws: Workspace & { id: string } }[];
  cancelled?: string[];
  loadedConfig?: Record<string, unknown>;
}

export interface FakeSandboxState {
  created: { id: string; input: { repoUrl: string; branch: string; networkAllow: string[]; image?: string; mounts?: unknown[] } }[];
  destroyed: string[];
  execCalls: { id: string; cmd: string[]; opts?: { timeoutMs?: number } }[];
  /** `ws.spawn`-Aufrufe des Fake-Agenten mit der Umgebung, die beim Sandbox-Plugin ankam */
  spawnCalls?: { id: string; cmd: string[]; env: Record<string, string> | undefined }[];
  /** Ausgabe des Prüfbefehls des Workers (`bash -c`); je Aufruf neu ausgewertet */
  checks?: (timeoutMs: number | undefined) => { lines?: string[]; stderr?: string; code?: number; hang?: boolean };
  checksKilled?: number;
  /** Ausgabe und Code von `find` (e2e-Erkennung des Workers) */
  findLines?: string[];
  findCode?: number;
  config?: Record<string, unknown>;
  orphans?: string[];
  destroyFails?: string[];
  createError?: string;
  /** Fake-Plugin meldet die Fähigkeit multiRepoMounts nicht */
  noMultiRepoMounts?: boolean;
  claudeVersion?: string;
  gitStatus?: string;
  gitStatusFails?: boolean;
  planFile?: string;
  exec?: (cmd: string[], id: string) => { code: number; stdout: string; stderr: string };
  /** Fängt einzelne Befehle ab (vor `exec` und dem Standardverhalten); `undefined` = weiter wie sonst */
  execOverride?: (cmd: string[], id: string) => { code: number; stdout: string; stderr: string } | undefined;
  /** Klone auf dem Host je Sandbox-ID (nur wenn `repoUrl` ein lokaler Pfad war) */
  clones?: Record<string, string>;
  /** Wie ein privates Repo: `create` ohne `gitEnv` scheitert */
  requireGitEnv?: boolean;
  /** Die Port-Abfrage der Vorschau (`node -e`) schlägt fehl */
  portDown?: boolean;
  /** Eigener `spawn` (Vorschau); `undefined` = Standardverhalten */
  spawn?: (cmd: string[], opts: { env?: Record<string, string>; stdin?: string; timeoutMs?: number } | undefined, id: string, hostDir: string | undefined) => unknown;
  /** Das Sandbox-Plugin nennt keinen `hostPath` */
  noHostPath?: boolean;
  /** Der Container sieht die Dateien des Klons nicht (falscher Mount) */
  hideHostFiles?: boolean;
}

/** Zustand des Fake-SCM-Plugins (Server und Worker laden dasselbe Fixture). */
export interface FakeScmState {
  calls: ({ method: string } & Record<string, unknown>)[];
  prStates: Record<number, "open" | "merged" | "closed">;
  /** `PullRequest.mergeable` je PR-Nummer (Entscheidung 0027) */
  mergeable?: Record<number, boolean>;
  nextNumber: number;
  /** Lokaler Git-Remote (bare repo), den `cloneUrl` liefert */
  remote?: string;
  /** Eigener Remote je `repoUrl` (Mehr-Repo-Projekte, Baustein B); sonst gilt `remote` */
  remotes?: Record<string, string>;
  token?: string;
  authError?: string;
  openError?: string;
  /** CI-Methoden (Entscheidung 0022) einschalten (vor dem Start des Servers) */
  withChecks?: boolean;
  checks?: Record<number, { headSha: string; runs: { id: string; name: string; status: string; conclusion?: string }[] }>;
  logs?: Record<string, string>;
}

type G = { __fakeAgent?: FakeAgentState; __fakeSandbox?: FakeSandboxState; __fakeScm?: FakeScmState; __trapLoaded?: string[] };
const g = globalThis as unknown as G;

export function resetFakes(agent: FakeAgentState = {}, sandbox: Partial<FakeSandboxState> = {}): { agent: FakeAgentState; sandbox: FakeSandboxState } {
  g.__trapLoaded = undefined;
  g.__fakeAgent = { ...agent };
  g.__fakeSandbox = { created: [], destroyed: [], execCalls: [], clones: {}, ...sandbox };
  g.__fakeScm = { calls: [], prStates: {}, nextNumber: 1 };
  return { agent: g.__fakeAgent, sandbox: g.__fakeSandbox };
}
export const trapsLoaded = (): string[] => g.__trapLoaded ?? [];
/** Aktueller Zustand der Fake-Sandbox (für Skripte des Fake-Agenten, die erst zur Laufzeit etwas festlegen). */
export const fakeSandbox = (): FakeSandboxState => g.__fakeSandbox as FakeSandboxState;
export const fakeScm = (): FakeScmState => g.__fakeScm as FakeScmState;

/** Ordner des Klons auf dem Host, wie ihn die Fake-Sandbox angelegt hat (Argument `ws` des Fake-Agenten). */
export const cloneOf = (ws: unknown): string => {
  const dir = (ws as { hostPath?: string }).hostPath;
  if (!dir) throw new Error("Die Sandbox hat keinen Klon angelegt");
  return dir;
};

/** Git für Test-Aufbau und Prüfungen (ohne Konfiguration des Rechners). */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" },
  });
}

/** Ein bare Repo mit einem ersten Commit auf `main` (README.md): der „GitHub“ der Tests. */
export function makeRemote(): string {
  const base = tempDir("quine-worker-remote-");
  const bare = join(base, "remote.git");
  const seed = join(base, "seed");
  git(base, "init", "--quiet", "--bare", "-b", "main", bare);
  git(base, "init", "--quiet", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "# Test\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "Anfang");
  git(seed, "push", "--quiet", bare, "main");
  return bare;
}

/** Plugin-Ordner des Test-Servers: das echte Storage-Plugin (kopiert, der Host folgt keinen Verknüpfungen) und das Fake-SCM. */
function serverPlugins(): string {
  const dir = tempDir("quine-worker-server-plugins-");
  const real = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "storage-sqlite");
  const copy = join(dir, "storage-sqlite");
  for (const name of ["quine-plugin.json", "package.json", "dist", "drizzle"]) cpSync(join(real, name), join(copy, name), { recursive: true });
  const link = join(copy, "node_modules");
  symlinkSync(join(real, "node_modules"), link, "junction");
  links.push(link);
  cpSync(join(fixtures, "scm-fake"), join(dir, "scm-fake"), { recursive: true });
  cpSync(join(fixtures, "analyzer-fake"), join(dir, "analyzer-fake"), { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// Test-Server und Worker
// ---------------------------------------------------------------------------

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  status: number | "Fehler";
}

export interface Stack {
  quine: Quine;
  server: RunningServer;
  serverUrl: string;
  /** Alle Ereignisse des Event-Busses im Server */
  events: FactoryEvent[];
  agent: FakeAgentState;
  sandbox: FakeSandboxState;
  scm: FakeScmState;
  /** Lokaler Git-Remote (bare repo) */
  remote: string;
  /** Alle Git-Aufrufe des Workers auf dem Host (Argumente, Umgebung, Ergebnis) */
  gitCalls: { args: string[]; cwd: string; env: Record<string, string>; code: number; /** Beginn und Ende des Aufrufs (ms, `performance.now`) */ start: number; end: number }[];
  prepared: PreparedWorker;
  /** Aufrufe des Workers an den Server (Methode, Pfad, Header, Body, Status) */
  requests: RecordedRequest[];
  outcomes: { jobId: string; outcome: JobOutcome }[];
  workerDir: string;
  /** REST-API der UI */
  api<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }>;
  /** Worker-API als „anderer Worker“ (mit dem richtigen Token) */
  workerApi<T = unknown>(path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; json: T }>;
  project(over?: Record<string, unknown>): Promise<Project>;
  task(projectId: string, over?: Record<string, unknown>): Promise<Task>;
  getTask(id: string): Promise<Task>;
  runsOf(taskId: string): Promise<Run[]>;
  /** Startet die Schleife des Workers im Hintergrund. */
  start(): Promise<void>;
  /** Beendet den Worker (laufende Jobs werden abgebrochen und aufgeräumt). */
  stop(): Promise<void>;
  /** Wurde `path` (Teil des Pfads) vom Worker aufgerufen? */
  calls(pathPart: string): RecordedRequest[];
}

export interface StackOptions {
  server?: Partial<ServerConfig>;
  /** Zusätzliche Umgebung des Servers (z. B. `QUINE_SECRETS_KEY`) */
  serverEnv?: Record<string, string>;
  /** Einstellungen des Workers (`WorkerConfig`) */
  worker?: Partial<WorkerConfig>;
  workerEnv?: Record<string, string>;
  agent?: FakeAgentState;
  sandbox?: Partial<FakeSandboxState>;
  /** Inhalt von `<workerDir>/worker-plugins.json` */
  pluginConfigs?: Record<string, Record<string, unknown>>;
  /** Server nicht starten, `serverUrl` ist dann ein toter Port (Tests ohne Server) */
  noServer?: boolean;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Das Fake-SCM hat `getChecks` und `getCheckLog` (Reparatur der roten CI) */
  scmChecks?: boolean;
  /** Git-Aufrufe, für die der Runner einen Fehler (Code 1, ohne Ausgabe) liefert, ohne Git zu starten */
  failGit?: (args: readonly string[]) => boolean;
  /** Der Push des Branches scheitert (Remote-URL zeigt ins Leere); Clone, Fetch und Sicherungs-Pushes bleiben unberührt */
  failPush?: boolean;
}

/** Server (echtes Storage-Plugin, Datenbank im Speicher, echtes HTTP) plus Worker mit Fake-Agent und Fake-Sandbox. */
export async function createStack(options: StackOptions = {}): Promise<Stack> {
  const { createError, requireGitEnv, ...sandboxOptions } = options.sandbox ?? {};
  const { agent, sandbox } = resetFakes(options.agent, sandboxOptions);
  if (options.scmChecks) fakeScm().withChecks = true;
  const serverDir = tempDir("quine-worker-server-");
  const workerDir = tempDir("quine-worker-data-");
  const quine = await startQuine({
    env: { QUINE_DATA_DIR: serverDir, QUINE_WORKER_TOKEN: TOKEN, QUINE_PLUGINS_DIR: serverPlugins(), ...options.serverEnv },
    config: { dataDir: serverDir, dbPath: ":memory:", retryDelayMs: 0, ...options.server },
    logger: silentLogger,
    pluginLogger: () => silentLogger,
  });
  cleanups.push(() => quine.close());
  const events: FactoryEvent[] = [];
  quine.bus.onAny((e) => events.push(e));
  const server = await listen(quine, { port: 0, host: "127.0.0.1" });
  cleanups.push(() => server.close());
  const serverUrl = `http://127.0.0.1:${server.port}`;

  if (options.pluginConfigs) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(workerDir, "worker-plugins.json"), JSON.stringify(options.pluginConfigs));
  }

  const remote = makeRemote();
  fakeScm().remote = remote;
  const gitCalls: Stack["gitCalls"] = [];
  const recordingGit: GitRunner = async (args, opts) => {
    const start = performance.now();
    const result = options.failGit?.(args) ? { code: 1, stdout: "", stderr: "simulierter Git-Fehler" } : await runGit(pushTarget(args), opts);
    gitCalls.push({ args: [...args], cwd: opts.cwd, env: { ...opts.env }, code: result.code, start, end: performance.now() });
    return result;
  };
  /** `failPush`: Der Push des Branches (`HEAD:refs/heads/…`) geht an ein nicht existierendes Ziel, unabhängig von Dateirechten (auch als root). */
  const pushTarget = (args: readonly string[]): readonly string[] => {
    const last = args.length - 1;
    if (!options.failPush || !args.includes("push") || !args[last]?.startsWith("HEAD:refs/heads/")) return args;
    return args.map((a, i) => (i === last - 1 ? join(workerDir, "gibt-es-nicht.git") : a));
  };
  const recordingGitBuffer: GitBufferRunner = async (args, opts) => {
    const start = performance.now();
    const result = await runGitBuffer(args, opts);
    gitCalls.push({ args: [...args], cwd: opts.cwd, env: { ...opts.env }, code: result.code, start, end: performance.now() });
    return result;
  };

  const requests: RecordedRequest[] = [];
  const realFetch = options.fetch ?? fetch;
  const recordingFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const record: RecordedRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      headers,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      status: "Fehler",
    };
    requests.push(record);
    const res = await realFetch(input, init);
    record.status = res.status;
    return res;
  };

  const outcomes: Stack["outcomes"] = [];
  const prepared = await prepareWorker({
    env: {
      QUINE_SERVER_URL: serverUrl,
      QUINE_WORKER_TOKEN: TOKEN,
      QUINE_DATA_DIR: workerDir,
      QUINE_PLUGINS_DIR: fixtures,
      QUINE_AGENT_PLUGIN: "@quine/plugin-agent-fake",
      QUINE_SANDBOX_PLUGIN: "@quine/plugin-sandbox-fake",
      QUINE_SCM_PLUGIN: "@quine/plugin-scm-fake",
      QUINE_POLL_MS: "20",
      QUINE_POLL_MAX_MS: "100",
      QUINE_EVENT_RETRY_DELAY_MS: "5",
      ...options.workerEnv,
    },
    ...(options.worker ? { config: options.worker } : {}),
    logger: silentLogger,
    pluginLogger: () => silentLogger,
    fetch: recordingFetch,
    git: recordingGit,
    gitBuffer: recordingGitBuffer,
    onJobFinished: (jobId, outcome) => outcomes.push({ jobId, outcome }),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });

  // Die Prüfung beim Start benutzt eine eigene Sandbox; die Tests sehen nur, was danach passiert.
  sandbox.created.length = 0;
  sandbox.destroyed.length = 0;
  sandbox.execCalls.length = 0;
  if (createError !== undefined) sandbox.createError = createError;
  if (requireGitEnv) sandbox.requireGitEnv = true;

  async function http<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: T }> {
    const res = await fetch(`${serverUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: (text === "" ? undefined : JSON.parse(text)) as T };
  }

  let running: Promise<void> | undefined;
  const stack: Stack = {
    quine,
    server,
    serverUrl,
    events,
    agent,
    sandbox,
    scm: fakeScm(),
    remote,
    gitCalls,
    prepared,
    requests,
    outcomes,
    workerDir,
    api: (method, path, body) => http(method, path, body),
    workerApi: (path, body, headers = {}) => http("POST", `/worker${path}`, body, { authorization: `Bearer ${TOKEN}`, ...(path === "/claim" ? { "x-quine-capabilities": "ci-hold" } : {}), ...headers }),
    async project(over = {}) {
      const r = await http<Project>("POST", "/api/projects", { name: "Testprojekt", repoUrl: "https://example.test/repo.git", scmPlugin: "@quine/plugin-scm-fake", ...over });
      if (r.status !== 201) throw new Error(`Projekt anlegen: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
    async task(projectId, over = {}) {
      const r = await http<Task>("POST", "/api/tasks", { projectId, title: "Etwas bauen", body: "Details zur Aufgabe", ...over });
      if (r.status !== 201) throw new Error(`Aufgabe anlegen: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
    async getTask(id) {
      return (await http<Task>("GET", `/api/tasks/${id}`)).json;
    },
    async runsOf(taskId) {
      return (await http<Run[]>("GET", `/api/tasks/${taskId}/runs`)).json;
    },
    async start() {
      running ??= prepared.worker.run();
      running.catch(() => undefined);
    },
    async stop() {
      await prepared.worker.stop();
      await running?.catch(() => undefined);
    },
    calls: (pathPart) => requests.filter((r) => r.path.includes(pathPart)),
  };
  cleanups.push(() => stack.stop());
  return stack;
}

export { type JobOutcome };

/**
 * Basis für `commitAndPush`/`createPatch` in Klonen, die gerade vom Remote kommen: Startstand und Standard-Branch sind `origin/HEAD`.
 * Der Worker hält beide im Betrieb vor dem Start des Agents fest (`captureBase`).
 */
export function basesOf(dir: string): { startSha: string; defaultSha: string } {
  const sha = git(dir, "rev-parse", "refs/remotes/origin/HEAD").trim();
  return { startSha: sha, defaultSha: sha };
}
