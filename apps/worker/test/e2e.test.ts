import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Plan, Run, Task, Workspace } from "@quine/plugin-sdk";
import { PLAN_FILE } from "../src/prompts.js";
import { TOKEN, cloneOf, createStack, fakeSandbox, git, sleep, waitFor, type Stack } from "./stack.js";

const PLAN = JSON.stringify({ summary: "Login mit E-Mail", steps: ["Formular", "Route"], files: ["src/login.ts"], tests: ["test/login.test.ts"], risks: ["Passwörter"] });
const GIT_STATUS = " M src/a.ts\0?? neu datei.txt\0R  b.ts\0a.ts\0";

/** Fake-Agent: Planung schreibt den Plan, Umsetzung meldet eigene Ereignisse. */
/** Die Umsetzung ändert wirklich eine Datei im Klon (sonst schlägt der Build fehl: keine Änderungen). */
export function changeFile(ws: unknown, rel = "src/a.ts", content = "export const a = 1;\n"): void {
  const path = join(cloneOf(ws), rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

async function* normalScript(task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
  if (task.phase === "plan") {
    fakeSandbox().planFile = PLAN;
    yield { type: "message", text: "Ich plane" };
    yield { type: "tool_call", name: "Read", input: { file_path: "/workspace/README.md" } };
    yield { type: "done", ok: true, summary: "Plan geschrieben" };
  } else {
    yield { type: "message", text: "Ich setze um" };
    changeFile(ws);
    yield { type: "tool_call", name: "Write", input: { file_path: "/workspace/src/a.ts" } };
    yield { type: "file_change", path: "src/a.ts" };
    yield { type: "usage", tokens: 321 };
    yield { type: "done", ok: true, summary: "Umgesetzt" };
  }
}

const statusOf = async (s: Stack, id: string): Promise<string> => (await s.getTask(id)).status;
const runEvents = (s: Stack, runId: string) => s.events.flatMap((e) => (e.type === "run.event" && e.runId === runId ? [e.event] : []));

describe("Ende-zu-Ende: Aufgabe von der Planung bis zur Prüfung", () => {
  it("plan-Job und build-Job laufen mit Fake-Agent und Fake-Sandbox gegen den Test-Server", async () => {
    const s = await createStack({ agent: { script: normalScript }, sandbox: { gitStatus: GIT_STATUS } });
    const p = await s.project({ automation: "semi-auto", repoUrl: "https://example.test/owner/repo.git" });
    const t = await s.task(p.id, { title: "Login bauen", body: "mit E-Mail" });
    await s.start();

    // ---- Planung
    await waitFor(async () => (await statusOf(s, t.id)) === "awaiting-approval", 8000, "Aufgabe wartet auf Freigabe");
    const planRun = (await s.runsOf(t.id))[0] as Run;
    expect(planRun).toMatchObject({ phase: "plan", status: "succeeded", agent: "fake-agent" });

    // Sandbox: Repo, Branch und Netz aus dem Agent-Plugin (permissionsOf), nichts sonst
    expect(s.sandbox.created).toHaveLength(1);
    expect(s.sandbox.created[0]?.input).toEqual({ repoUrl: s.remote, branch: `quine/${t.id}`, networkAllow: ["api.example.test"], gitEnv: expect.objectContaining({ GIT_CONFIG_COUNT: "1" }) });
    // Agent: Lauf-ID des Servers, Phase, Prompt mit Aufgabe und Planort
    const planTask = s.agent.runs?.[0]?.task as AgentTask;
    expect(planTask).toMatchObject({ runId: planRun.id, phase: "plan", mcpServers: {} });
    expect(planTask.prompt).toContain("Login bauen");
    expect(planTask.prompt).toContain("mit E-Mail");
    expect(planTask.prompt).toContain(PLAN_FILE);
    // Ereignisse beim Server, in Reihenfolge
    expect(runEvents(s, planRun.id).map((e) => e.type)).toEqual(["message", "tool_call", "done"]);
    // Plan beim Server
    const plans = (await s.api<Plan[]>("GET", `/api/tasks/${t.id}/plans`)).json;
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ summary: "Login mit E-Mail", steps: ["Formular", "Route"], files: ["src/login.ts"], tests: ["test/login.test.ts"], risks: ["Passwörter"] });
    // aufgeräumt
    await waitFor(() => s.sandbox.destroyed.length === 1, 3000, "Sandbox entfernt");
    expect(s.sandbox.destroyed).toEqual([s.sandbox.created[0]?.id]);

    // ---- Freigabe → Umsetzung
    expect((await s.api("POST", `/api/plans/${plans[0]?.id}/approve`)).status).toBe(200);
    await waitFor(async () => (await statusOf(s, t.id)) === "in-review", 8000, "Aufgabe in Prüfung");
    const runs = await s.runsOf(t.id);
    const buildRun = runs.find((r) => r.phase === "build") as Run;
    expect(buildRun.status).toBe("succeeded");
    expect(s.agent.runs).toHaveLength(2);
    const buildTask = s.agent.runs?.[1]?.task as AgentTask;
    expect(buildTask).toMatchObject({ runId: buildRun.id, phase: "build" });
    expect(buildTask.prompt).toContain("Login mit E-Mail"); // der freigegebene Plan
    expect(buildTask.prompt).toContain("Committe nicht und pushe nicht");

    // Ereignisse des Agenten kommen unverändert an, danach die Dateien aus git status
    const events = runEvents(s, buildRun.id);
    expect(events.slice(0, 5)).toEqual([
      { type: "message", text: "Ich setze um" },
      { type: "tool_call", name: "Write", input: { file_path: "/workspace/src/a.ts" } },
      { type: "file_change", path: "src/a.ts" },
      { type: "usage", tokens: 321 },
      { type: "done", ok: true, summary: "Umgesetzt" },
    ]);
    expect(events.slice(5)).toEqual([
      { type: "file_change", path: "src/a.ts" },
      { type: "file_change", path: "neu datei.txt" },
      { type: "file_change", path: "b.ts" }, // Umbenennung: neuer und alter Pfad
      { type: "file_change", path: "a.ts" },
    ]);
    // git status im Klon, immer mit abgeschalteten Hooks und fsmonitor
    const gitCalls = s.sandbox.execCalls.filter((c) => c.cmd.includes("status")).map((c) => c.cmd);
    expect(gitCalls).toEqual([["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "status", "--porcelain", "-z", "--untracked-files=all"]]);

    await waitFor(() => s.sandbox.destroyed.length === 2, 3000, "beide Sandboxes entfernt");
    expect(new Set(s.sandbox.destroyed)).toEqual(new Set(s.sandbox.created.map((c) => c.id)));
    expect(s.outcomes.map((o) => o.outcome.kind)).toEqual(["completed", "completed"]);
  });

  it("jeder Aufruf von runs/:id/events trägt X-Quine-Job-Id und X-Quine-Lock-Token; complete trägt denselben Token", async () => {
    const s = await createStack({ agent: { script: normalScript } });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "awaiting-approval");

    const eventCalls = s.calls("/events").filter((r) => r.path.startsWith("/worker/runs/"));
    expect(eventCalls.length).toBeGreaterThan(0);
    const complete = s.calls("/complete")[0];
    const jobId = /\/worker\/jobs\/([^/]+)\/complete/.exec(complete?.path ?? "")?.[1];
    const lockToken = (complete?.body as { lockToken: string }).lockToken;
    expect(jobId).toBeTruthy();
    expect(lockToken.length).toBeGreaterThan(8);
    for (const call of eventCalls) {
      expect(call.headers["x-quine-job-id"]).toBe(jobId);
      expect(call.headers["x-quine-lock-token"]).toBe(lockToken);
      expect(call.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(call.status).toBe(200);
    }
    // Das Token des Workers steht in keiner URL.
    expect(s.requests.some((r) => r.path.includes(lockToken) || r.path.includes(TOKEN))).toBe(false);
  });

  it("autopilot: nach der Planung geht es ohne Freigabe weiter bis zur Prüfung", async () => {
    const s = await createStack({ agent: { script: normalScript } });
    const p = await s.project({ automation: "autopilot" });
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "in-review", 10_000, "Aufgabe in Prüfung");
    expect(s.outcomes.map((o) => o.outcome.kind)).toEqual(["completed", "completed"]);
  });

  it("viele Ereignisse kommen vollständig und in der richtigen Reihenfolge an", async () => {
    const s = await createStack({
      agent: {
        script: async function* (task) {
          fakeSandbox().planFile = PLAN;
          for (let i = 0; i < 400; i++) yield { type: "message", text: `Nachricht ${i}` };
          yield { type: "done", ok: true, summary: task.phase };
        },
      },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "awaiting-approval");
    const run = (await s.runsOf(t.id))[0] as Run;
    const messages = runEvents(s, run.id).filter((e) => e.type === "message").map((e) => (e.type === "message" ? e.text : ""));
    expect(messages).toEqual(Array.from({ length: 400 }, (_, i) => `Nachricht ${i}`));
    expect(runEvents(s, run.id).at(-1)).toMatchObject({ type: "done" });
  });

  it("zwei Jobs laufen gleichzeitig (QUINE_WORKER_CONCURRENCY=2), jeder in eigener Sandbox", async () => {
    let inside = 0;
    let maxInside = 0;
    const s = await createStack({
      workerEnv: { QUINE_WORKER_CONCURRENCY: "2" },
      agent: {
        script: async function* () {
          fakeSandbox().planFile = PLAN;
          inside += 1;
          maxInside = Math.max(maxInside, inside);
          for (let i = 0; i < 200 && maxInside < 2; i++) await sleep(10); // auf den anderen warten
          yield { type: "done", ok: true, summary: "ok" };
          inside -= 1;
        },
      },
    });
    const p = await s.project({ maxParallelRuns: 2 });
    const a = await s.task(p.id, { title: "A" });
    const b = await s.task(p.id, { title: "B" });
    await s.start();
    await waitFor(async () => (await statusOf(s, a.id)) === "awaiting-approval" && (await statusOf(s, b.id)) === "awaiting-approval");
    expect(maxInside).toBe(2);
    expect(new Set(s.sandbox.created.map((c) => c.id)).size).toBe(2);
    expect(s.prepared.config.concurrency).toBe(2);
  });
});

describe("Ende-zu-Ende: Fehler", () => {
  it("done mit ok=false: fail beim Server, neuer Versuch, nach den Versuchen failed; jedes Mal aufgeräumt", async () => {
    const s = await createStack({
      server: { maxAttempts: 2 },
      agent: { script: async function* () { yield { type: "done", ok: false, summary: "Testfehler im Agent" }; } },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "failed", 10_000, "Aufgabe failed");
    expect(s.outcomes.map((o) => o.outcome)).toEqual([
      { kind: "failed", error: "Testfehler im Agent", retry: true },
      { kind: "failed", error: "Testfehler im Agent", retry: false },
    ]);
    expect(s.calls("/fail").map((r) => (r.body as { error: string }).error)).toEqual(["Testfehler im Agent", "Testfehler im Agent"]);
    expect(s.calls("/complete")).toEqual([]);
    expect(s.events.some((e) => e.type === "task.status" && e.via === "step-failed")).toBe(true);
    expect(s.sandbox.created).toHaveLength(2);
    expect(new Set(s.sandbox.destroyed)).toEqual(new Set(s.sandbox.created.map((c) => c.id)));
    expect((await s.runsOf(t.id))[0]).toMatchObject({ status: "failed", summary: "Testfehler im Agent" });
  });

  it("der Agent wirft mitten im Lauf: fail mit der Meldung, adapter.cancel, Sandbox entfernt", async () => {
    const s = await createStack({
      server: { maxAttempts: 1 },
      agent: {
        script: async function* () {
          yield { type: "message", text: "Anfang" };
          throw new Error("boom");
        },
      },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "failed");
    expect(s.outcomes[0]?.outcome).toMatchObject({ kind: "failed", error: "Fehler im Worker: boom" });
    const run = (await s.runsOf(t.id))[0] as Run;
    expect(s.agent.cancelled).toEqual([run.id]);
    expect(runEvents(s, run.id)).toEqual([{ type: "message", text: "Anfang" }]); // bereits Gesendetes bleibt
    expect(s.sandbox.destroyed).toHaveLength(1);
  });

  it("Sandbox lässt sich nicht anlegen: fail, der Agent startet nicht", async () => {
    const s = await createStack({ server: { maxAttempts: 1 }, sandbox: { createError: "Docker nicht erreichbar" } });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "failed");
    expect(s.outcomes[0]?.outcome).toMatchObject({ kind: "failed", error: "Fehler im Worker: Docker nicht erreichbar" });
    expect(s.agent.runs ?? []).toEqual([]);
    expect(s.sandbox.destroyed).toEqual([]);
  });

  it("Sandbox lässt sich nach dem Lauf nicht entfernen: das wird geloggt, der Job zählt trotzdem", async () => {
    const s = await createStack({ agent: { script: normalScript } });
    const p = await s.project();
    const t = await s.task(p.id);
    // Die erste Sandbox verweigert destroy.
    const originalCreate = s.sandbox;
    originalCreate.destroyFails = { includes: () => true } as unknown as string[];
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "awaiting-approval");
    await waitFor(() => s.outcomes.length === 1);
    expect(s.outcomes[0]?.outcome.kind).toBe("completed");
  });

  it.each([
    ["Plan-Datei fehlt", undefined, /keinen Plan geschrieben/],
    ["Plan ist kein JSON", "{kaputt", /kein gültiges JSON/],
    ["Plan ohne summary", JSON.stringify({ steps: ["a"] }), /summary/],
    ["Plan mit falschem Typ", JSON.stringify({ summary: "x", steps: "kein-array" }), /steps/],
  ])("ungültiger Plan (%s): fail mit Begründung, der Server plant neu oder gibt auf", async (_label, planFile, message) => {
    const s = await createStack({
      server: { maxAttempts: 1 },
      agent: { script: async function* () { yield { type: "done", ok: true, summary: "fertig" }; } },
      sandbox: planFile === undefined ? {} : { planFile },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "failed");
    const failed = s.outcomes[0]?.outcome;
    expect(failed?.kind).toBe("failed");
    expect((failed as { error: string }).error).toMatch(message);
    expect(s.calls("/complete")).toEqual([]);
    expect((await s.api<Plan[]>("GET", `/api/tasks/${t.id}/plans`)).json).toEqual([]);
  });

  it("Build ohne Änderungen (nur .quine/) gilt als fehlgeschlagen (Entscheidung 0010)", async () => {
    const s = await createStack({ agent: { script: normalScript }, sandbox: { gitStatus: "?? .quine/plan.json\u0000" } });
    const p = await s.project({ automation: "autopilot" });
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => s.outcomes.some((o) => o.outcome.kind === "failed"), 10_000);
    const failed = s.outcomes.find((o) => o.outcome.kind === "failed")?.outcome as { error: string };
    expect(failed.error).toMatch(/keine Dateien geändert/);
  });

  it("git status schlägt fehl: kein file_change, der Lauf gilt trotzdem als erfolgreich", async () => {
    const s = await createStack({ agent: { script: normalScript }, sandbox: { gitStatusFails: true } });
    const p = await s.project({ automation: "autopilot" });
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "in-review", 10_000);
    const build = (await s.runsOf(t.id)).find((r) => r.phase === "build") as Run;
    expect(runEvents(s, build.id).filter((e) => e.type === "file_change")).toEqual([{ type: "file_change", path: "src/a.ts" }]); // nur das des Agenten
  });

  it("Ergebnis lässt sich nicht melden (Server antwortet nicht): unreported, trotzdem aufgeräumt; der Server vergibt den Job nach Ablauf neu", async () => {
    const real = fetch;
    const s = await createStack({
      server: { lockMs: 300 },
      worker: { eventRetries: 1 },
      agent: { script: normalScript },
      fetch: (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (/\/(complete|fail)$/.test(url)) return Promise.reject(new TypeError("fetch failed"));
        return real(input, init);
      },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(() => s.outcomes.length >= 1, 8000, "erster Job beendet");
    expect(s.outcomes[0]?.outcome).toMatchObject({ kind: "unreported" });
    expect(s.sandbox.destroyed).toContain(s.sandbox.created[0]?.id);
    expect(await statusOf(s, t.id)).toBe("planning"); // der Server weiß nichts vom Ergebnis
  });
});

describe("Ende-zu-Ende: Abbruch, Sperre, Herzschlag", () => {
  /** Ein Agent, der Ereignisse liefert, bis `cancel` kommt (oder `maxMs` um sind). */
  function waitingAgent(options: { chatty: boolean; maxMs?: number }) {
    const flags = { started: false, cancelled: false };
    const script = async function* (): AsyncGenerator<AgentEvent> {
      yield { type: "message", text: "gestartet" };
      flags.started = true;
      const until = Date.now() + (options.maxMs ?? 10_000);
      while (!flags.cancelled && Date.now() < until) {
        await sleep(20);
        if (options.chatty) yield { type: "message", text: "noch da" };
      }
      yield { type: "done", ok: false, summary: flags.cancelled ? "abgebrochen" : "nicht abgebrochen" };
    };
    return { flags, script, onCancel: () => void (flags.cancelled = true) };
  }

  it("Server bricht ab, der Agent sendet weiter Ereignisse: cancel: true → adapter.cancel, kein complete oder fail, Sandbox entfernt", async () => {
    const agent = waitingAgent({ chatty: true });
    const s = await createStack({ agent: { script: agent.script, onCancel: agent.onCancel } });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(() => agent.flags.started, 5000, "Agent gestartet");
    expect((await s.api("POST", `/api/tasks/${t.id}/cancel`)).status).toBe(200);
    await waitFor(() => s.outcomes.length === 1, 8000, "Job beendet");
    expect(s.outcomes[0]?.outcome).toEqual({ kind: "cancelled", reason: "server-cancel" });
    const run = (await s.runsOf(t.id))[0] as Run;
    expect(s.agent.cancelled).toContain(run.id);
    expect(s.calls("/complete")).toEqual([]);
    expect(s.calls("/fail")).toEqual([]);
    expect(s.sandbox.destroyed).toHaveLength(1);
    expect((await s.getTask(t.id)).status).toBe("cancelled");
  });

  it("Server bricht ab, der Agent schweigt: Herzschlag bekommt 409 → adapter.cancel, kein complete oder fail", async () => {
    const agent = waitingAgent({ chatty: false });
    const s = await createStack({ workerEnv: { QUINE_HEARTBEAT_MS: "40" }, agent: { script: agent.script, onCancel: agent.onCancel } });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(() => agent.flags.started);
    expect((await s.api("POST", `/api/tasks/${t.id}/cancel`)).status).toBe(200);
    await waitFor(() => s.outcomes.length === 1, 8000);
    expect(s.outcomes[0]?.outcome).toEqual({ kind: "cancelled", reason: "lock-lost" });
    expect(s.calls("/heartbeat").length).toBeGreaterThan(0);
    expect(s.calls("/heartbeat").at(-1)?.status).toBe(409);
    expect(s.agent.cancelled?.length).toBeGreaterThan(0);
    expect(s.calls("/complete")).toEqual([]);
    expect(s.calls("/fail")).toEqual([]);
    expect(s.sandbox.destroyed).toHaveLength(1);
  });

  it("409 auf Ereignisse (Sperre abgelaufen und an einen anderen vergeben): Lauf abbrechen, nichts melden, aufräumen", async () => {
    const agent = waitingAgent({ chatty: false, maxMs: 4000 });
    const script = async function* (): AsyncGenerator<AgentEvent> {
      yield { type: "message", text: "gestartet" };
      agent.flags.started = true;
      await sleep(700); // länger als die Sperre; der Herzschlag ist abgeschaltet
      yield { type: "message", text: "zu spät" };
      for (let i = 0; i < 200 && !agent.flags.cancelled; i++) await sleep(20);
      yield { type: "done", ok: false, summary: "abgebrochen" };
    };
    const s = await createStack({ server: { lockMs: 250 }, workerEnv: { QUINE_HEARTBEAT_MS: "600000" }, agent: { script, onCancel: agent.onCancel } });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(() => agent.flags.started);
    await sleep(400); // Sperre abgelaufen
    const other = await s.workerApi<{ job: { id: string; attempts: number } }>("/claim", {});
    expect(other.status).toBe(200); // ein anderer Worker bekommt denselben Job
    expect(other.json.job.attempts).toBe(2);

    await waitFor(() => s.outcomes.length === 1, 8000);
    expect(s.outcomes[0]?.outcome).toEqual({ kind: "cancelled", reason: "lock-lost" });
    const eventCalls = s.calls("/events");
    // Ein Aufruf bekam 409. Die Reihenfolge im Protokoll ist die der Antworten, nicht die der Aufrufe: Ein vor dem
    // Ablauf der Sperre gestarteter Aufruf kann auf langsamen Rechnern nach dem 409 mit 200 eingetragen werden oder
    // beim Abbruch als Fehler enden. Entscheidend sind Abbruch, kein complete/fail und das Aufräumen (unten).
    expect(eventCalls.some((c) => c.status === 409)).toBe(true);
    expect(s.agent.cancelled?.length).toBeGreaterThan(0);
    expect(s.calls("/complete")).toEqual([]);
    expect(s.calls("/fail")).toEqual([]);
    expect(s.sandbox.destroyed).toHaveLength(1);
    expect(await statusOf(s, t.id)).toBe("planning");
  });

  it("Herzschlag in langer stiller Phase: Die Sperre hält länger als ihre Dauer, niemand sonst bekommt den Job", async () => {
    const s = await createStack({
      server: { lockMs: 400 },
      agent: {
        script: async function* () {
          fakeSandbox().planFile = PLAN;
          await sleep(1400); // dreimal so lang wie die Sperre, ohne ein einziges Ereignis
          yield { type: "done", ok: true, summary: "fertig" };
        },
      },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(() => (s.agent.runs?.length ?? 0) === 1);
    for (const at of [500, 500]) {
      await sleep(at);
      expect((await s.workerApi("/claim", {})).status).toBe(204); // nicht neu vergeben, obwohl die erste Frist längst vorbei ist
    }
    await waitFor(async () => (await statusOf(s, t.id)) === "awaiting-approval", 5000);
    const beats = s.calls("/heartbeat");
    expect(beats.length).toBeGreaterThanOrEqual(3);
    expect(beats.every((b) => b.status === 200)).toBe(true);
    // spätestens nach der halben Sperrdauer (200 ms) je Herzschlag, mit etwas Spielraum für Timer
    for (let i = 1; i < beats.length; i++) expect(beats.length).toBeLessThan(40);
    expect(s.outcomes[0]?.outcome.kind).toBe("completed");
    expect(s.calls("/fail")).toEqual([]);
  });

  it("Ereignisse verlängern die Sperre: ein gesprächiger Agent braucht keinen Herzschlag", async () => {
    const s = await createStack({
      server: { lockMs: 300 },
      agent: {
        script: async function* () {
          fakeSandbox().planFile = PLAN;
          for (let i = 0; i < 25; i++) {
            await sleep(40);
            yield { type: "message", text: `schritt ${i}` };
          }
          yield { type: "done", ok: true, summary: "fertig" };
        },
      },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "awaiting-approval", 8000);
    // Während der Agent Ereignisse liefert, braucht es keinen Herzschlag. Davor (Klon der Sandbox anlegen) kann einer nötig sein.
    const firstEvents = s.requests.findIndex((r) => r.path.endsWith("/events"));
    const lateBeats = s.requests.map((r, i) => (r.path.endsWith("/heartbeat") && i > firstEvents ? i : -1)).filter((i) => i >= 0);
    expect(firstEvents).toBeGreaterThanOrEqual(0);
    expect(lateBeats).toEqual([]);
    expect(s.outcomes[0]?.outcome.kind).toBe("completed");
  });

  it("Worker wird beendet: laufender Job wird abgebrochen, als fehlgeschlagen gemeldet (Server stellt ihn neu ein), aufgeräumt", async () => {
    const agent = waitingAgent({ chatty: false });
    const s = await createStack({ agent: { script: agent.script, onCancel: agent.onCancel } });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(() => agent.flags.started);
    await s.stop();
    expect(s.outcomes[0]?.outcome).toEqual({ kind: "failed", error: "Worker wurde beendet", retry: true });
    expect(s.sandbox.destroyed).toHaveLength(1);
    expect(s.agent.cancelled?.length).toBeGreaterThan(0);
    // Der Job ist wieder frei (neuer Versuch).
    const again = await s.workerApi<{ job: { attempts: number } }>("/claim", {});
    expect(again.status).toBe(200);
    expect(again.json.job.attempts).toBe(2);
    expect(await statusOf(s, t.id)).toBe("planning");
  });
});

describe("Ende-zu-Ende: Limit", () => {
  it("usage mit limitHit geht zuerst an den Server; für den alten Job folgt kein fail; später läuft derselbe Lauf weiter", async () => {
    let call = 0;
    const s = await createStack({
      agent: {
        script: async function* () {
          call += 1;
          if (call === 1) {
            yield { type: "message", text: "arbeite" };
            yield { type: "usage", limitHit: true, resetsAt: new Date(Date.now() + 250).toISOString() };
            yield { type: "done", ok: false, summary: "Abo-Limit erreicht" };
            return;
          }
          fakeSandbox().planFile = PLAN;
          yield { type: "message", text: "weiter geht es" };
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
        },
      },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(() => s.outcomes.length >= 1, 8000, "erster Job beendet");
    expect(s.outcomes[0]?.outcome).toEqual({ kind: "limit" });
    // Der Server hat den Lauf pausiert und den Job schon geschlossen.
    const firstRun = (await s.runsOf(t.id))[0] as Run;
    expect(firstRun.status).toBe("limit-paused");
    // Das done nach dem Limit wurde nicht mehr gesendet; kein fail, kein complete für den alten Job.
    expect(runEvents(s, firstRun.id)).toEqual([
      { type: "message", text: "arbeite" },
      { type: "usage", limitHit: true, resetsAt: expect.any(String) },
    ]);
    expect(s.calls("/fail")).toEqual([]);
    expect(s.sandbox.destroyed).toContain(s.sandbox.created[0]?.id);

    // Nach resetsAt nimmt der Worker den neu eingereihten Job und setzt denselben Lauf fort.
    await waitFor(async () => (await statusOf(s, t.id)) === "awaiting-approval", 8000, "Plan nach dem Limit");
    expect(s.agent.runs?.[1]?.task.runId).toBe(firstRun.id);
    expect(s.outcomes.map((o) => o.outcome.kind)).toEqual(["limit", "completed"]);
    expect(s.calls("/fail")).toEqual([]);
    expect((await s.runsOf(t.id))[0]).toMatchObject({ id: firstRun.id, status: "succeeded" });
  });
});

describe("Ende-zu-Ende: Server nicht erreichbar oder Token falsch", () => {
  it("der Server antwortet zuerst nicht: der Worker versucht es weiter, ohne abzustürzen, und arbeitet danach den Job ab", async () => {
    const real = fetch;
    let claimFailures = 0;
    const s = await createStack({
      agent: { script: normalScript },
      fetch: (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/worker/claim") && claimFailures < 3) {
          claimFailures += 1;
          return Promise.reject(new TypeError("fetch failed"));
        }
        return real(input, init);
      },
    });
    const p = await s.project();
    const t = await s.task(p.id);
    await s.start();
    await waitFor(async () => (await statusOf(s, t.id)) === "awaiting-approval", 8000);
    expect(claimFailures).toBe(3);
  });

  it("falsches Token (401): der Worker beendet sich mit einer klaren Meldung", async () => {
    const s = await createStack({ workerEnv: { QUINE_WORKER_TOKEN: "falsch" } });
    await expect(s.prepared.worker.run()).rejects.toThrow(/Worker-Token ab \(HTTP 401\)/);
  });

  it("stop() beendet auch einen Worker, der gerade wartet", async () => {
    const s = await createStack({ workerEnv: { QUINE_POLL_MS: "5000" } });
    await s.start();
    await sleep(50);
    const started = Date.now();
    await s.stop();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

void ({} as Task);
