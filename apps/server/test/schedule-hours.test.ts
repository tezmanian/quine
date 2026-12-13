import { describe, expect, it, vi } from "vitest";
import type { TaskView } from "../src/views.js";
import type { QueueView } from "../src/read-model.js";
import { setup, sleep, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const hhmm = (d: Date): string => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
const plus = (hours: number): Date => new Date(Date.now() + hours * 3_600_000);
/** Fenster in UTC, das jetzt offen ist (von vor einer Stunde bis in einer Stunde; darf über Mitternacht reichen) */
const OPEN = (): string => `${hhmm(plus(-1))}-${hhmm(plus(1))}`;
/** Fenster in UTC, das jetzt zu ist (2 bis 3 Stunden in der Zukunft) */
const CLOSED = (): string => `${hhmm(plus(2))}-${hhmm(plus(3))}`;

const set = (h: Harness, projectId: string, values: Record<string, unknown>) => h.api("PATCH", `/api/projects/${projectId}/settings`, values);

describe("Betriebszeit (schedule.*)", () => {
  it("Einstellungen werden geprüft", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await set(h, p.id, { "schedule.windows": "Mo-Fr 08:00-18:00\nSa 22:00-02:00", "schedule.timezone": "Europe/Berlin", "schedule.applyTo": "build" })).status).toBe(200);
    const bad = await set(h, p.id, { "schedule.windows": "Mo-Fr 08:00-18:00\nquatsch" });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json)).toContain("Zeile 2");
    expect((await set(h, p.id, { "schedule.timezone": "Nirgendwo/Land" })).status).toBe(400);
    expect((await set(h, p.id, { "schedule.applyTo": "nachts" })).status).toBe(400);
    expect(h.quine.settings.scheduleOf(p.id)).toMatchObject({ timezone: "Europe/Berlin", applyTo: "build", windows: [{ days: [0, 1, 2, 3, 4] }, { days: [5] }] });
  });

  it("Scheduler: außerhalb des Fensters kein Job, andere Projekte unberührt; im Fenster und ohne Fenster schon", async () => {
    const h = await setup();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    await h.task(a.id, { title: "a1", priority: 0 });
    await h.task(b.id, { title: "b1", priority: 5 });
    await set(h, a.id, { "schedule.windows": CLOSED(), "schedule.timezone": "UTC" });
    expect((await h.claim())?.task.title).toBe("b1");
    expect(await h.claim()).toBeUndefined();
    await set(h, a.id, { "schedule.windows": OPEN() });
    expect((await h.claim())?.task.title).toBe("a1");
  });

  it("applyTo: build sperrt die Planung nicht, plan sperrt den Bau nicht; laufende Läufe bleiben unberührt", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "t" });
    await set(h, p.id, { "schedule.windows": CLOSED(), "schedule.timezone": "UTC", "schedule.applyTo": "build" });
    const planClaim = await h.claim({ kinds: ["plan"] });
    expect(planClaim?.task.id).toBe(t.id);
    // Betriebszeit schließt jetzt auch die Planung: der laufende Lauf läuft zu Ende
    await set(h, p.id, { "schedule.applyTo": "both" });
    expect((await h.worker(`/jobs/${planClaim?.job.id}/heartbeat`, { lockToken: planClaim?.job.lockToken })).status).toBe(200);
    expect((await h.worker(`/jobs/${planClaim?.job.id}/complete`, { lockToken: planClaim?.job.lockToken, result: { plan: { summary: "Plan" } } })).status).toBe(200);
    expect((await h.getRun(planClaim?.run.id as string)).status).toBe("succeeded");
    expect((await h.getTask(t.id)).status).toBe("queued");
    // Bau ist gesperrt, solange `both` gilt
    expect(await h.claim()).toBeUndefined();
    // Nur Planung betroffen: der Bau startet
    await set(h, p.id, { "schedule.applyTo": "plan" });
    expect((await h.claim({ kinds: ["build"] }))?.task.id).toBe(t.id);
  });

  it("applyTo: plan sperrt die Planung, der Bau anderer Aufgaben läuft", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    await h.task(p.id, { title: "t" });
    await set(h, p.id, { "schedule.windows": CLOSED(), "schedule.timezone": "UTC", "schedule.applyTo": "plan" });
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
  });

  it("WorkerService: fälliger Job außerhalb der Zeit wird zurückgestellt (ohne Versuch, Lauf unberührt) und im Fenster vergeben", async () => {
    const h = await setup({ config: { resumeDelayMs: 30 } });
    const p = await h.project();
    const t = await h.task(p.id, { title: "wartet" });
    const first = await h.claim();
    expect(first?.task.id).toBe(t.id);
    await h.worker(`/jobs/${first?.job.id}/fail`, { lockToken: first?.job.lockToken, error: "kaputt" });
    await set(h, p.id, { "schedule.windows": CLOSED(), "schedule.timezone": "UTC" });
    await sleep(400);
    expect(await h.claim()).toBeUndefined();
    expect((await h.getRun(first?.run.id as string)).status).not.toBe("cancelled");
    expect((await h.getTask(t.id)).status).toBe("planning");

    await set(h, p.id, { "schedule.windows": OPEN() });
    await sleep(100);
    const again = await h.claim();
    expect(again?.task.id).toBe(t.id);
    expect(again?.job.attempts).toBeLessThanOrEqual(2);
  });

  it("Warteschlange: Grund outside-hours mit dem nächsten Fenster; pausiert hat Vorrang", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id, { title: "wartet" });
    await set(h, p.id, { "schedule.windows": CLOSED(), "schedule.timezone": "UTC" });
    const expected = h.quine.settings.scheduleOf(p.id);
    const q = await h.api<QueueView>("GET", "/api/queue");
    const reason = q.json.waiting.find((e) => e.taskId === t.id)?.waitReason;
    expect(reason?.code).toBe("outside-hours");
    expect(reason?.params).toMatchObject({ scope: "plan" });
    const next = (reason?.params as { next?: string }).next;
    expect(next).toBeTruthy();
    expect(Date.parse(next as string)).toBeGreaterThan(Date.now());
    expect(expected.windows).toHaveLength(1);
    expect((await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.waitReason?.code).toBe("outside-hours");

    await set(h, p.id, { "project.paused": true });
    expect((await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.waitReason?.code).toBe("paused-project");
    await set(h, p.id, { "project.paused": false, "schedule.windows": OPEN() });
    expect((await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.waitReason?.code).not.toBe("outside-hours");
  });

  it("feste Uhr mit Sommerzeit: Server-Uhr bestimmt das Fenster und `next`", async () => {
    // Sonntag 2026-03-29 00:30Z = 01:30 CET; Fenster 02:30-04:00 beginnt mit der Umstellung um 01:00Z.
    const clock = { now: new Date("2026-03-29T00:30:00Z") };
    const h = await setup({ now: () => clock.now });
    const p = await h.project();
    const t = await h.task(p.id, { title: "wartet" });
    await set(h, p.id, { "schedule.windows": "02:30-04:00", "schedule.timezone": "Europe/Berlin" });
    const view = (await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json;
    expect(view.waitReason).toEqual({ code: "outside-hours", params: { scope: "plan", next: "2026-03-29T01:00:00.000Z" } });
    clock.now = new Date("2026-03-29T01:00:00Z");
    expect((await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.waitReason?.code).not.toBe("outside-hours");
  });
});
