import { describe, expect, it } from "vitest";
import type { TaskView } from "../src/views.js";
import { setup, type Harness } from "./helpers.js";

const pause = (h: Harness, id: string) => h.api<TaskView>("POST", `/api/tasks/${id}/pause`);
const resume = (h: Harness, id: string) => h.api<TaskView>("POST", `/api/tasks/${id}/resume`);
const setStatus = (h: Harness, id: string, status: "done" | "cancelled" | "failed") => h.quine.storage.tasks.update(id, { status });

describe("POST /tasks/:id/pause und /resume", () => {
  it("unbekannte ID: 404", async () => {
    const h = await setup();
    expect((await pause(h, "gibt-es-nicht")).status).toBe(404);
    expect((await resume(h, "gibt-es-nicht")).status).toBe(404);
  });

  it("done und cancelled lassen sich nicht pausieren (409), failed schon", async () => {
    const h = await setup();
    const p = await h.project();
    for (const status of ["done", "cancelled"] as const) {
      const t = await h.task(p.id, { title: status });
      await setStatus(h, t.id, status);
      const r = await pause(h, t.id);
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({ error: { code: "invalid_state" } });
      expect(h.quine.taskPauses.isPaused(t.id)).toBe(false);
    }
    const failed = await h.task(p.id, { title: "failed" });
    await setStatus(h, failed.id, "failed");
    const r = await pause(h, failed.id);
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("failed");
    expect(r.json.paused).toBeDefined();
  });

  it("TaskView enthält paused {at,by}, der Status bleibt; Fortsetzen entfernt es", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const r = await pause(h, t.id);
    expect(r.status).toBe(200);
    expect(r.json.status).toBe(t.status);
    expect(r.json.paused).toEqual({ at: expect.any(String), by: expect.any(String) });
    expect((await h.getTask(t.id)).paused).toEqual(r.json.paused);
    expect((await h.api<TaskView[]>("GET", "/api/tasks")).json.find((x) => x.id === t.id)?.paused).toEqual(r.json.paused);
    const back = await resume(h, t.id);
    expect(back.status).toBe(200);
    expect(back.json.paused).toBeUndefined();
    expect(back.json.status).toBe(t.status);
    expect((await h.getTask(t.id)).paused).toBeUndefined();
  });

  it("idempotent: zweites Pausieren behält at und by, zweites Fortsetzen ist wirkungslos", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const first = await pause(h, t.id);
    await new Promise((r) => setTimeout(r, 10));
    const second = await pause(h, t.id);
    expect(second.status).toBe(200);
    expect(second.json.paused).toEqual(first.json.paused);
    expect((await resume(h, t.id)).status).toBe(200);
    expect((await resume(h, t.id)).status).toBe(200);
    expect((await h.getTask(t.id)).paused).toBeUndefined();
  });

  it("die Pause einer Aufgabe betrifft andere nicht", async () => {
    const h = await setup();
    const p = await h.project();
    const a = await h.task(p.id, { title: "a" });
    const b = await h.task(p.id, { title: "b" });
    await pause(h, a.id);
    expect((await h.getTask(b.id)).paused).toBeUndefined();
  });
});
