import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsService, WORKER_ASSIGN_STALE_MS, parseAllowedWorkers, type SettingsView } from "../src/settings.js";
import { setup, tempDir, type Harness } from "./helpers.js";

// Zeitabhängige Tests lassen nur die Uhr (Date) laufen: `vi.advanceTimersByTime` statt echter Wartezeit (auch die Storage-Plugins lesen `Date`).
const fakeClock = () => vi.useFakeTimers({ toFake: ["Date"] });
afterEach(() => vi.useRealTimers());

type ErrorReply = { error: { code: string; message: string } };
const allow = (h: Harness, projectId: string, workers: string | null) => h.api<ErrorReply>("PATCH", `/api/projects/${projectId}/settings`, { "workers.allowed": workers });
const claimAs = (h: Harness, workerId?: string, over: Record<string, unknown> = {}) => h.claim({ ...(workerId === undefined ? {} : { workerId }), ...over });
const report = (h: Harness, workerId: string) => h.worker("/settings", { workerId, effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } } });

describe("claim mit workers.allowed", () => {
  it("erlaubter Worker bekommt den Job, nicht erlaubter keinen, leere Liste = alle", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id, { title: "t" });
    await allow(h, p.id, "stark");
    expect(await claimAs(h, "klein")).toBeUndefined();
    expect((await claimAs(h, "stark"))?.task.title).toBe("t");

    const q = await h.project({ name: "Q" });
    await h.task(q.id, { title: "q" });
    expect((await claimAs(h, "irgendwer"))?.task.title).toBe("q");
  });

  it("mehrere Projekte gemischt: jeder Worker nur passende Jobs, Priorität bleibt; ein zugewiesenes Projekt blockiert andere nicht", async () => {
    const h = await setup();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    const c = await h.project({ name: "C" });
    await allow(h, a.id, "w1");
    await allow(h, b.id, "w2");
    await h.task(a.id, { title: "a-hoch", priority: 0 });
    await h.task(b.id, { title: "b", priority: 1 });
    await h.task(c.id, { title: "c", priority: 2 });
    expect((await claimAs(h, "w2"))?.task.title).toBe("b");
    expect((await claimAs(h, "w2"))?.task.title).toBe("c");
    expect(await claimAs(h, "w2")).toBeUndefined();
    expect((await claimAs(h, "w1"))?.task.title).toBe("a-hoch");
  });

  it("ohne workerId (alter Worker) nur Projekte ohne Liste", async () => {
    const h = await setup();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    await allow(h, a.id, "w1");
    await h.task(a.id, { title: "a", priority: 0 });
    await h.task(b.id, { title: "b", priority: 5 });
    expect((await claimAs(h))?.task.title).toBe("b");
    expect(await claimAs(h)).toBeUndefined();
    expect((await claimAs(h, "w1"))?.task.title).toBe("a");
  });

  it("claim lehnt ungültige workerId ab", async () => {
    const h = await setup();
    expect((await h.worker("/claim", { workerId: "a b" })).status).toBe(400);
  });

  it("Pause und maxParallelRuns gelten weiter", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 1 });
    await allow(h, p.id, "w1");
    await h.task(p.id, { title: "eins", priority: 0 });
    await h.task(p.id, { title: "zwei", priority: 1 });
    expect((await claimAs(h, "w1"))?.task.title).toBe("eins");
    expect(await claimAs(h, "w1")).toBeUndefined();
    const q = await h.project({ name: "Q" });
    await allow(h, q.id, "w1");
    await h.task(q.id, { title: "pausiert" });
    await h.api("PATCH", `/api/projects/${q.id}/settings`, { "project.paused": true });
    expect(await claimAs(h, "w1")).toBeUndefined();
  });

  it("fälliger Job wird für den falschen Worker ohne Versuch zurückgestellt, blockiert andere Projekte nicht und geht später an den erlaubten Worker", async () => {
    fakeClock();
    const h = await setup({ config: { retryDelayMs: 10, resumeDelayMs: 10 } });
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    const ta = await h.task(a.id, { title: "a" });
    const first = await claimAs(h, "w1", { agent: "agent-w1" });
    expect(first?.task.id).toBe(ta.id);
    expect(first?.job.attempts).toBe(1);
    expect(first?.run.agent).toBe("agent-w1");
    // Job zurück in die Warteschlange (wie bei einer Wiederholung), dann Zuweisung ändern: nur noch w2 darf.
    await h.worker(`/jobs/${first?.job.id}/fail`, { lockToken: first?.job.lockToken, error: "kaputt" });
    await allow(h, a.id, "w2");
    await h.task(b.id, { title: "b" });
    vi.advanceTimersByTime(300);
    const runBefore = await h.getRun(first?.run.id as string);
    expect(runBefore.status).toBe("queued");
    expect(runBefore.summary).toBe("kaputt");
    // w1 darf A nicht mehr, bekommt aber B (der fällige Job von A blockiert nicht); A bleibt unangetastet.
    expect((await claimAs(h, "w1"))?.task.title).toBe("b");
    expect(await claimAs(h, "w1")).toBeUndefined();
    // Das Zurückstellen verändert den Lauf nicht (Status, Zusammenfassung, Agent, Start) und beendet nur den alten Job, ohne Fehlschlag.
    const runAfter = await h.getRun(first?.run.id as string);
    expect(runAfter.status).toBe("queued");
    expect(runAfter.summary).toBe("kaputt");
    expect(runAfter.agent).toBe(runBefore.agent);
    expect(runAfter.startedAt).toBe(runBefore.startedAt);
    expect((await h.quine.storage.jobs.get(first?.job.id as string))?.status).toBe("done");
    expect((await h.getTask(ta.id)).status).toBe("planning");
    expect((await claimAs(h, "w2"))).toBeUndefined(); // noch in der Frist des Zurückstellens
    vi.advanceTimersByTime(5_400);
    const again = await claimAs(h, "w2", { agent: "agent-w2" });
    expect(again?.task.id).toBe(ta.id);
    // Wiederaufnahme auf anderem Worker: derselbe Lauf, neuer Job (das Zurückstellen hat nichts gezählt: erster echter Versuch), Agent neu gesetzt
    expect(again?.run.id).toBe(first?.run.id);
    expect(again?.job.id).not.toBe(first?.job.id);
    expect(again?.job.attempts).toBe(1);
    expect(again?.run.agent).toBe("agent-w2");
    expect(again?.run.agent).not.toBe(first?.run.agent);
    expect(again?.run.status).toBe("running");
  });

  it("zwei zugewiesene Projekte mit fälligen Wiederholungs-Jobs: jeder Worker bekommt den eigenen Job", async () => {
    fakeClock();
    const h = await setup({ config: { retryDelayMs: 10, resumeDelayMs: 10 } });
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    const ta = await h.task(a.id, { title: "a" });
    const tb = await h.task(b.id, { title: "b" });
    for (const w of ["w1", "w2"]) {
      const c = await claimAs(h, w);
      await h.worker(`/jobs/${c?.job.id}/fail`, { lockToken: c?.job.lockToken, error: "kaputt" });
    }
    await allow(h, a.id, "w1");
    await allow(h, b.id, "w2");
    vi.advanceTimersByTime(300);
    expect((await claimAs(h, "w2"))?.task.id).toBe(tb.id);
    // w2 hat A beim Durchsehen für 5 s zurückgestellt (Frist des Zurückstellens); danach bekommt w1 seinen Job.
    vi.advanceTimersByTime(5_400);
    expect((await claimAs(h, "w1"))?.task.id).toBe(ta.id);
  });
});

describe("Einstellung workers.allowed", () => {
  it("gültige Kennungen werden gespeichert (Leerzeilen und Duplikate ignoriert)", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await allow(h, p.id, "a\n\n  b  \na\r\nc-1_x\n")).status).toBe(200);
    expect(h.quine.settings.allowedWorkers(p.id)).toEqual(["a", "b", "c-1_x"]);
    expect((await allow(h, p.id, null)).status).toBe(200);
    expect(h.quine.settings.allowedWorkers(p.id)).toEqual([]);
  });

  it("ungültige Zeilen: 400 mit Zeilennummer; zu lang und zu viele ebenfalls", async () => {
    const h = await setup();
    const p = await h.project();
    const bad = await allow(h, p.id, "ok\n\nschlecht kennung\n");
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toContain("Zeile 3");
    expect(bad.json.error.message).toContain("Worker-Kennung");
    expect((await allow(h, p.id, "x".repeat(101))).status).toBe(400);
    expect((await allow(h, p.id, Array.from({ length: 51 }, (_, i) => `w${i}`).join("\n"))).status).toBe(400);
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "workers.allowed": 5 })).status).toBe(400);
    expect(h.quine.settings.allowedWorkers(p.id)).toEqual([]);
  });

  it("parseAllowedWorkers: trimmt, entfernt leere und doppelte Zeilen", () => {
    expect(parseAllowedWorkers(" a \n\nb\na\n")).toEqual(["a", "b"]);
    expect(parseAllowedWorkers("")).toEqual([]);
  });

  it("Export/Import übernimmt den Schlüssel über das Register", async () => {
    const dir = tempDir();
    const log = { debug() {}, error() {}, info() {}, warn() {} };
    const svc = new SettingsService(dir, log, async () => true);
    await svc.importValues({ projects: { p1: { "workers.allowed": "w1\nw2" } } });
    expect((await svc.exportValues()).projects["p1"]).toEqual({ "workers.allowed": "w1\nw2" });
    const bad = await svc.importValues({ projects: { p1: { "workers.allowed": "kaputt kennung" } } });
    expect(bad.dropped).toContain("p1:workers.allowed");
  });

  it("GET /api/settings: workerAssignments auch für nie gemeldete Kennungen", async () => {
    const h = await setup();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    await allow(h, a.id, "w1\nnie-gemeldet");
    await allow(h, b.id, "w1");
    await report(h, "w1");
    const view = (await h.api<SettingsView>("GET", "/api/settings")).json;
    expect(view.workerAssignments["w1"]?.sort()).toEqual([a.id, b.id].sort());
    expect(view.workerAssignments["nie-gemeldet"]).toEqual([a.id]);
  });
});

describe("Hinweis: kein zugewiesener Worker erreichbar", () => {
  it("reachable: ohne Meldung false, frische Meldung eines von mehreren true, älter als 10 min false; leere Liste true", async () => {
    let now = new Date("2026-12-10T10:00:00Z");
    const h = await setup({ now: () => now });
    const p = await h.project();
    const t = await h.task(p.id);
    expect(h.quine.settings.assignmentOf(p.id)).toEqual({ allowed: [], reachable: true });
    expect((await h.api<{ workerAssignment?: unknown }>("GET", `/api/projects/${p.id}`)).json.workerAssignment).toBeUndefined();
    expect((await h.getTask(t.id)).workerAssignment).toBeUndefined();

    await allow(h, p.id, "w1\nw2");
    const view = async () => (await h.api<{ workerAssignment?: { allowed: string[]; reachable: boolean } }>("GET", `/api/projects/${p.id}`)).json.workerAssignment;
    expect(await view()).toEqual({ allowed: ["w1", "w2"], reachable: false });
    expect((await h.getTask(t.id)).workerAssignment).toEqual({ allowed: ["w1", "w2"], reachable: false });

    await report(h, "w2");
    await report(h, "fremd");
    expect(await view()).toEqual({ allowed: ["w1", "w2"], reachable: true });
    expect((await h.getTask(t.id)).workerAssignment?.reachable).toBe(true);

    now = new Date(now.getTime() + WORKER_ASSIGN_STALE_MS - 1000);
    expect((await view())?.reachable).toBe(true);
    now = new Date(now.getTime() + 2000);
    expect((await view())?.reachable).toBe(false);
    // Die Aufgabe bleibt in der Warteschlange, kein Fehlschlag
    expect((await h.getTask(t.id)).status).toBe("planning");
  });
});
