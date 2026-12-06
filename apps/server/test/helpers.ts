import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { FactoryEvent, Job, Plan, Project, Run } from "@quine/plugin-sdk";
import { createApp } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { silentLogger } from "../src/log.js";
import { startQuine, type Quine } from "../src/quine.js";
import type { TaskView } from "../src/views.js";
import type { ClaimResult } from "../src/worker-service.js";

export const TOKEN = "test-worker-token";

const dirs: string[] = [];
const started: Quine[] = [];

afterEach(async () => {
  for (const q of started.splice(0)) await q.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "quine-server-"));
  dirs.push(dir);
  return dir;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface Reply<T = unknown> {
  status: number;
  json: T;
  res: Response;
}

export interface Harness {
  quine: Quine;
  dataDir: string;
  /** Alle Ereignisse des Event-Bus seit dem Start */
  events: FactoryEvent[];
  /** Beliebiger Aufruf mit eigenen Headern. */
  request<T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply<T>>;
  /** Ruft die REST-API auf (ohne Token). */
  api<T = unknown>(method: string, path: string, body?: unknown): Promise<Reply<T>>;
  /** Ruft die Worker-API auf; `token: null` lässt den Header weg. */
  worker<T = unknown>(path: string, body?: unknown, token?: string | null): Promise<Reply<T>>;
  /**
   * `POST /worker/runs/:id/events` mit den Headern des Workers (Job-ID und Sperr-Token aus dem `claim`).
   * `over` überschreibt einzelne Angaben; `null` lässt einen Header weg.
   */
  sendEvents<T = unknown>(
    claim: { run: { id: string }; job: { id: string; lockToken?: string | undefined } } | undefined,
    body: unknown,
    over?: { runId?: string; jobId?: string | null; lockToken?: string | null; token?: string | null },
  ): Promise<Reply<T>>;
  // ---- Abkürzungen
  project(over?: Record<string, unknown>): Promise<Project>;
  task(projectId: string, over?: Record<string, unknown>): Promise<TaskView>;
  claim(body?: Record<string, unknown>): Promise<ClaimResult | undefined>;
  /** Plan-Job abholen und mit einem Plan abschließen: Aufgabe steht danach in `awaiting-approval` (bzw. `queued` im Autopilot). */
  planned(taskId: string): Promise<{ plan?: Plan; claim: ClaimResult }>;
  /** Wie `planned`, dazu Freigabe (und Start in `suggest`): Aufgabe steht in `queued`. */
  queued(taskId: string): Promise<void>;
  getTask(id: string): Promise<TaskView>;
  getRun(id: string): Promise<Run>;
}

export interface SetupOptions {
  config?: Partial<ServerConfig>;
  env?: Record<string, string>;
  now?: () => Date;
}

/** Startet den Server-Kern mit echtem Storage-Plugin (SQLite im Speicher) und baut daraus die HTTP-App. */
export async function setup(options: SetupOptions = {}): Promise<Harness> {
  const dataDir = tempDir();
  const quine = await startQuine({
    env: { QUINE_WORKER_TOKEN: TOKEN, ...options.env },
    config: { dataDir, dbPath: ":memory:", retryDelayMs: 0, ...options.config },
    logger: silentLogger,
    pluginLogger: () => silentLogger,
    ...(options.now ? { now: options.now } : {}),
  });
  started.push(quine);
  const events: FactoryEvent[] = [];
  quine.bus.onAny((e) => events.push(e));
  const app = createApp(quine);

  async function request<T>(method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Reply<T>> {
    const init: RequestInit = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
      (init.headers as Record<string, string>)["content-type"] = "application/json";
    }
    const res = await app.request(path, init);
    const text = await res.text();
    return { status: res.status, json: (text === "" ? undefined : JSON.parse(text)) as T, res };
  }

  const h: Harness = {
    request: (method, path, body, headers = {}) => request(method, path, body, headers),
    quine,
    dataDir,
    events,
    // Ist ein UI-Token gesetzt, hängt `api` es an; `request` und `worker` schicken genau das, was man ihnen gibt.
    api: (method, path, body) =>
      request(method, path, body, quine.config.uiToken === undefined ? {} : { authorization: `Bearer ${quine.config.uiToken}` }),
    worker: (path, body, token = TOKEN) =>
      request("POST", `/worker${path}`, body, token === null ? {} : { authorization: `Bearer ${token}` }),
    sendEvents: (claim, body, over = {}) => {
      const headers: Record<string, string> = {};
      const token = over.token === undefined ? TOKEN : over.token;
      if (token !== null) headers["authorization"] = `Bearer ${token}`;
      const jobId = over.jobId === undefined ? claim?.job.id : over.jobId;
      const lockToken = over.lockToken === undefined ? claim?.job.lockToken : over.lockToken;
      if (jobId !== null && jobId !== undefined) headers["x-quine-job-id"] = jobId;
      if (lockToken !== null && lockToken !== undefined) headers["x-quine-lock-token"] = lockToken;
      return request("POST", `/worker/runs/${over.runId ?? claim?.run.id}/events`, body, headers);
    },
    async project(over = {}) {
      const r = await h.api<Project>("POST", "/api/projects", {
        name: "Testprojekt",
        repoUrl: "https://example.test/repo.git",
        scmPlugin: "@quine/plugin-scm-github",
        ...over,
      });
      if (r.status !== 201) throw new Error(`Projekt anlegen: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
    async task(projectId, over = {}) {
      const r = await h.api<TaskView>("POST", "/api/tasks", { projectId, title: "Etwas bauen", body: "Details", ...over });
      if (r.status !== 201) throw new Error(`Aufgabe anlegen: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
    async claim(body = {}) {
      const r = await h.worker<ClaimResult>("/claim", body);
      if (r.status === 204) return undefined;
      if (r.status !== 200) throw new Error(`claim: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
    async planned(taskId) {
      const claim = await h.claim({ kinds: ["plan"] });
      if (!claim || claim.task.id !== taskId) throw new Error(`Erwartet Plan-Job für ${taskId}, bekam ${claim?.task.id}`);
      const r = await h.worker<{ planId: string }>(`/jobs/${claim.job.id}/complete`, {
        lockToken: claim.job.lockToken,
        result: { plan: { summary: "Plan", steps: ["a", "b"], files: ["src/a.ts"], tests: ["test/a.test.ts"] } },
      });
      if (r.status !== 200) throw new Error(`complete: ${r.status} ${JSON.stringify(r.json)}`);
      const plan = await quine.storage.plans.get(r.json.planId);
      return { claim, ...(plan ? { plan } : {}) };
    },
    async queued(taskId) {
      const { plan } = await h.planned(taskId);
      const task = await h.getTask(taskId);
      if (task.status === "queued") return; // Autopilot
      const a = await h.api("POST", `/api/plans/${plan?.id}/approve`, {});
      if (a.status !== 200) throw new Error(`approve: ${a.status} ${JSON.stringify(a.json)}`);
      if ((await h.getTask(taskId)).status === "approved") {
        const s = await h.api("POST", `/api/tasks/${taskId}/start`);
        if (s.status !== 200) throw new Error(`start: ${s.status} ${JSON.stringify(s.json)}`);
      }
    },
    async getTask(id) {
      return (await h.api<TaskView>("GET", `/api/tasks/${id}`)).json;
    },
    async getRun(id) {
      return (await h.api<Run>("GET", `/api/runs/${id}`)).json;
    },
  };
  return h;
}

export const lockToken = (job: Job): string => {
  if (!job.lockToken) throw new Error("Job ohne lockToken");
  return job.lockToken;
};

/** Ereignisse eines Typs, in Reihenfolge. */
export function ofType<T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T): Extract<FactoryEvent, { type: T }>[] {
  return events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);
}

/** `task.status`-Ereignisse einer Aufgabe als `via→status`. */
export function transitions(events: FactoryEvent[], taskId: string): string[] {
  return ofType(events, "task.status")
    .filter((e) => e.taskId === taskId)
    .map((e) => `${e.via}→${e.status}`);
}
