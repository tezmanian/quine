import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import { listen, startQuine, type Quine, type RunningServer, type ServerConfig } from "@quine/server";
import type { AgentEvent, AgentTask, FactoryEvent, Project, Run, Task, Workspace } from "@quine/plugin-sdk";
import { prepareWorker, type JobOutcome, type PreparedWorker, type WorkerConfig } from "../src/index.js";
import { silentLogger } from "../src/log.js";

export const TOKEN = "test-worker-token";
export const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "plugins");

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

export function tempDir(prefix = "quine-worker-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
  config?: Record<string, unknown>;
  orphans?: string[];
  destroyFails?: string[];
  createError?: string;
  claudeVersion?: string;
  gitStatus?: string;
  gitStatusFails?: boolean;
  planFile?: string;
  exec?: (cmd: string[], id: string) => { code: number; stdout: string; stderr: string };
}

type G = { __fakeAgent?: FakeAgentState; __fakeSandbox?: FakeSandboxState; __trapLoaded?: string[] };
const g = globalThis as unknown as G;

export function resetFakes(agent: FakeAgentState = {}, sandbox: Partial<FakeSandboxState> = {}): { agent: FakeAgentState; sandbox: FakeSandboxState } {
  g.__trapLoaded = undefined;
  g.__fakeAgent = { ...agent };
  g.__fakeSandbox = { created: [], destroyed: [], execCalls: [], ...sandbox };
  return { agent: g.__fakeAgent, sandbox: g.__fakeSandbox };
}
export const trapsLoaded = (): string[] => g.__trapLoaded ?? [];
/** Aktueller Zustand der Fake-Sandbox (für Skripte des Fake-Agenten, die erst zur Laufzeit etwas festlegen). */
export const fakeSandbox = (): FakeSandboxState => g.__fakeSandbox as FakeSandboxState;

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
}

/** Server (echtes Storage-Plugin, Datenbank im Speicher, echtes HTTP) plus Worker mit Fake-Agent und Fake-Sandbox. */
export async function createStack(options: StackOptions = {}): Promise<Stack> {
  const { createError, ...sandboxOptions } = options.sandbox ?? {};
  const { agent, sandbox } = resetFakes(options.agent, sandboxOptions);
  const serverDir = tempDir("quine-worker-server-");
  const workerDir = tempDir("quine-worker-data-");
  const quine = await startQuine({
    env: { QUINE_DATA_DIR: serverDir, QUINE_WORKER_TOKEN: TOKEN },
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
      QUINE_POLL_MS: "20",
      QUINE_POLL_MAX_MS: "100",
      QUINE_EVENT_RETRY_DELAY_MS: "5",
      ...options.workerEnv,
    },
    ...(options.worker ? { config: options.worker } : {}),
    logger: silentLogger,
    pluginLogger: () => silentLogger,
    fetch: recordingFetch,
    onJobFinished: (jobId, outcome) => outcomes.push({ jobId, outcome }),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });

  // Die Prüfung beim Start benutzt eine eigene Sandbox; die Tests sehen nur, was danach passiert.
  sandbox.created.length = 0;
  sandbox.destroyed.length = 0;
  sandbox.execCalls.length = 0;
  if (createError !== undefined) sandbox.createError = createError;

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
    prepared,
    requests,
    outcomes,
    workerDir,
    api: (method, path, body) => http(method, path, body),
    workerApi: (path, body, headers = {}) => http("POST", `/worker${path}`, body, { authorization: `Bearer ${TOKEN}`, ...headers }),
    async project(over = {}) {
      const r = await http<Project>("POST", "/api/projects", { name: "Testprojekt", repoUrl: "https://example.test/repo.git", scmPlugin: "x", ...over });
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
