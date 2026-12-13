import { describe, expect, it, vi } from "vitest";
import type { TaskView } from "../src/views.js";
import type { QueueView } from "../src/read-model.js";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const report = (h: Harness, workerId: string, concurrency: number, jobs: unknown[] = []) =>
  h.worker("/settings", { workerId, jobs, effective: { "worker.concurrency": { value: concurrency, source: "default" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } } });

describe("GET /api/queue und waitReason", () => {
  it("ohne Worker: Grund no-worker, Reihenfolge nach Priorität, dann Alter", async () => {
    const h = await setup();
    const p = await h.project();
    const low = await h.task(p.id, { title: "niedrig", priority: 3 });
    const old = await h.task(p.id, { title: "alt", priority: 1 });
    const young = await h.task(p.id, { title: "jung", priority: 1 });
    const hi = await h.task(p.id, { title: "hoch", priority: 0 });
    const q = await h.api<QueueView>("GET", "/api/queue");
    expect(q.status).toBe(200);
    expect(q.json.workers).toEqual([]);
    expect(q.json.running).toEqual([]);
    expect(q.json.waiting.map((e) => e.taskId)).toEqual([hi.id, old.id, young.id, low.id]);
    expect(q.json.waiting.every((e) => e.waitReason?.code === "no-worker")).toBe(true);
    const list = await h.api<TaskView[]>("GET", "/api/tasks");
    expect(list.json.find((t) => t.id === old.id)?.waitReason?.code).toBe("no-worker");
  });

  it("Worker voll: Grund nennt die belegende Aufgabe; mit freiem Platz kein Grund", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id, { title: "wartet" });
    const job = { jobId: "j1", runId: "r1", taskId: "andere", kind: "build", startedAt: "2026-01-01T00:00:00Z" };
    await report(h, "w1", 1, [job]);
    const q = await h.api<QueueView>("GET", "/api/queue");
    expect(q.json.workers).toEqual([{ workerId: "w1", reachable: true, capacity: 1, busy: 1, jobs: [{ taskId: "andere", runId: "r1", kind: "build", startedAt: job.startedAt }] }]);
    expect(q.json.waiting[0]?.waitReason).toEqual({ code: "slots-busy", params: { workers: [{ workerId: "w1", capacity: 1, busyWith: [{ taskId: "andere", runId: "r1", kind: "build", prWork: false }] }] } });
    expect((await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.waitReason?.code).toBe("slots-busy");

    await report(h, "w1", 3, [job]); // 2 frei, 1 davon reserviert: genügt
    const free = await h.api<QueueView>("GET", "/api/queue");
    expect(free.json.waiting[0]?.waitReason).toBeUndefined();
  });

  it("wirksame Kapazität: UI-Wert vor Grundwert in /api/queue und Wartegrund", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id, { title: "wartet" });
    const jobs = [1, 2].map((n) => ({ jobId: `j${n}`, runId: `r${n}`, taskId: `andere${n}`, kind: "build", startedAt: "2026-01-01T00:00:00Z" }));
    await report(h, "w1", 1, jobs);
    await report(h, "w2", 1);
    await h.api("PATCH", "/api/workers/w1/settings", { "worker.concurrency": 3 });
    const q = await h.api<QueueView>("GET", "/api/queue");
    expect(q.json.workers.map((w) => [w.workerId, w.capacity, w.busy]).sort()).toEqual([["w1", 3, 2], ["w2", 1, 0]]);
    expect(q.json.waiting[0]?.waitReason).toBeUndefined();
    // w2 belegen: w1 hat mit UI-Wert 3 noch einen freien Platz, ohne UI-Wert wäre alles voll
    await report(h, "w2", 1, [{ jobId: "j3", runId: "r3", taskId: "x", kind: "build", startedAt: "2026-01-01T00:00:00Z" }]);
    expect((await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.waitReason).toBeUndefined();
    await h.api("PATCH", "/api/workers/w1/settings", { "worker.concurrency": 2 });
    const full = await h.api<TaskView>("GET", `/api/tasks/${t.id}`);
    expect(full.json.waitReason?.code).toBe("no-worker-free");
    expect(JSON.stringify(full.json.waitReason?.params)).toContain('"capacity":2');
  });

  it("Aufgabe pausiert, Projekt pausiert, Zuordnung", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id, { title: "x" });
    await report(h, "w1", 1);
    const reason = async () => (await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.waitReason?.code;
    expect(await reason()).toBeUndefined();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "workers.allowed": "anderer" });
    expect(await reason()).toBe("worker-not-assigned");
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "workers.allowed": null });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "project.paused": true });
    expect(await reason()).toBe("paused-project");
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "project.paused": null });
    await h.api("POST", `/api/tasks/${t.id}/pause`, {});
    expect(await reason()).toBe("paused-task");
  });

  it("Abhängigkeit offen", async () => {
    const h = await setup();
    const p = await h.project();
    const first = await h.task(p.id, { title: "erst" });
    const second = await h.task(p.id, { title: "dann", dependsOn: [first.id] });
    await report(h, "w1", 1);
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": false });
    // Build wartet auf die Abhängigkeit: Aufgabe in `queued` setzen ist nur über den Ablauf möglich; die Planung läuft hier früh nicht
    const view = (await h.api<TaskView>("GET", `/api/tasks/${second.id}`)).json;
    expect(view.waitReason?.code).toBe("dependency-open");
    expect(view.waitReason?.params).toMatchObject({ dependencies: [{ id: first.id, title: "erst" }] });
  });

  it("vergebener Job (eigener queued-Lauf) bei maxParallelRuns 1: wartet auf Worker, nicht project-limit", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 1 });
    const t = await h.task(p.id, { title: "Job vergeben" });
    await h.quine.storage.runs.insert({ id: "run-eigen", taskId: t.id, phase: "build", agent: "fake", status: "queued" });
    const reason = async () => (await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.waitReason;
    expect((await reason())?.code).toBe("no-worker");
    await report(h, "w1", 1, [{ jobId: "j1", runId: "r1", taskId: "andere", kind: "build", startedAt: "2026-01-01T00:00:00Z" }]);
    expect((await reason())?.code).toBe("slots-busy");
  });

  it("Reihenfolge und Grund: Nacharbeit zuerst, die Planung liegt dahinter (behind-priority)", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 5 });
    const plan = await h.task(p.id, { title: "plan", priority: 0 });
    const fix = await h.task(p.id, { title: "fix", priority: 3 });
    await h.quine.storage.tasks.update(fix.id, { status: "queued" });
    h.quine.scheduler.setPrWork((id) => id === fix.id);
    // Die Warteschlange fragt `CiRepair.pendingFor`: den anstehenden Fix schreibt der Test über den Zustand von ci.json
    vi.spyOn(h.quine.ci, "pendingFor").mockImplementation(async (id) => (id === fix.id ? ({ kind: "ci", attempt: 1, headSha: "a".repeat(40) } as never) : undefined));
    await report(h, "w1", 1, [{ jobId: "j1", runId: "r1", taskId: "andere", kind: "plan", startedAt: "2026-01-01T00:00:00Z" }]);
    const q = await h.api<QueueView>("GET", "/api/queue");
    expect(q.json.waiting.map((e) => e.taskId)).toEqual([fix.id, plan.id]);
    expect(q.json.waiting[0]).toMatchObject({ prWork: true, waitReason: { code: "slots-busy" } });
    expect(q.json.waiting[1]?.waitReason).toEqual({ code: "behind-priority", params: { count: 1, ahead: [{ taskId: fix.id, title: "fix", priority: 3, prWork: true }] } });
  });

  it("ist für viewer lesbar", async () => {
    const h = await setup();
    expect((await h.api("GET", "/api/queue")).status).toBe(200);
  });
});
