import { describe, expect, it } from "vitest";
import type { TaskStatus } from "@quine/plugin-sdk";
import type { TaskView } from "../src/views.js";
import { setup, type Harness } from "./helpers.js";

const archive = (h: Harness, id: string) => h.api<TaskView>("POST", `/api/tasks/${id}/archive`);
const unarchive = (h: Harness, id: string) => h.api<TaskView>("POST", `/api/tasks/${id}/unarchive`);
const setStatus = (h: Harness, id: string, status: TaskStatus) => h.quine.storage.tasks.update(id, { status });
type Bulk = { results: { id: string; ok: boolean; error?: { code: string; message: string } }[] };

describe("POST /tasks/:id/archive und /unarchive", () => {
  it("unbekannte ID: 404", async () => {
    const h = await setup();
    expect((await archive(h, "gibt-es-nicht")).status).toBe(404);
    expect((await unarchive(h, "gibt-es-nicht")).status).toBe(404);
  });

  it("Status bleibt, View zeigt archived und archive, Filter ?archived= wirkt; Zurückholen hebt es auf", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    await setStatus(h, t.id, "planning");
    const r = await archive(h, t.id);
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("planning");
    expect(r.json.archived).toBe(true);
    expect(r.json.archive).toMatchObject({ mode: "manual", by: expect.any(String), at: expect.any(String) });
    const yes = await h.api<TaskView[]>("GET", "/api/tasks?archived=true");
    expect(yes.json.map((x) => x.id)).toContain(t.id);
    expect((await h.api<TaskView[]>("GET", "/api/tasks?archived=false")).json.map((x) => x.id)).not.toContain(t.id);
    const back = await unarchive(h, t.id);
    expect(back.json.archived).toBe(false);
    expect(back.json.archive).toBeUndefined();
    expect(back.json.status).toBe("planning");
    expect((await h.api<TaskView[]>("GET", "/api/tasks?archived=false")).json.map((x) => x.id)).toContain(t.id);
  });

  it("idempotent", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const first = await archive(h, t.id);
    const second = await archive(h, t.id);
    expect(second.json.archive).toEqual(first.json.archive);
    expect((await unarchive(h, t.id)).status).toBe(200);
    expect((await unarchive(h, t.id)).status).toBe(200);
  });

  it("Aufgaben im Status queued, running, awaiting-approval, in-review: 409 mit Meldung", async () => {
    const h = await setup();
    const p = await h.project();
    for (const status of ["queued", "running", "awaiting-approval", "in-review"] as const) {
      const t = await h.task(p.id, { title: status });
      await setStatus(h, t.id, status);
      const r = await archive(h, t.id);
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({ error: { code: expect.stringMatching(/^task_(active|needs_human)$/) } });
      expect(h.quine.taskArchive.get(t.id)).toBeUndefined();
    }
  });

  it("laufender Lauf: 409 „erst abbrechen oder pausieren“; danach klappt es", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const run = await h.quine.storage.runs.insert({ id: "run-1", taskId: t.id, phase: "plan", agent: "x", status: "running", startedAt: new Date().toISOString() });
    const r = await archive(h, t.id);
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ error: { code: "task_active", message: expect.stringContaining("erst abbrechen oder pausieren") } });
    await h.quine.storage.runs.update(run.id, { status: "cancelled" });
    expect((await archive(h, t.id)).status).toBe(200);
  });

  it("pausierte Aufgabe ohne Lauf lässt sich archivieren; Abbrechen macht aktive Aufgaben archivierbar", async () => {
    const h = await setup();
    const p = await h.project();
    const a = await h.task(p.id, { title: "a" });
    expect((await h.api("POST", `/api/tasks/${a.id}/pause`)).status).toBe(200);
    expect((await archive(h, a.id)).status).toBe(200);
    const b = await h.task(p.id, { title: "b" });
    await setStatus(h, b.id, "running");
    expect((await archive(h, b.id)).status).toBe(409);
    expect((await h.api("POST", `/api/tasks/${b.id}/cancel`, {})).status).toBe(200);
    const r = await archive(h, b.id);
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("cancelled");
  });

  it("Zurückholen einer automatisch archivierten Aufgabe: sie erscheint nicht sofort wieder", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    await setStatus(h, t.id, "done");
    // Standard 7 Tage: frisch erledigt ist nicht archiviert; von Hand archivieren, zurückholen, bleibt sichtbar
    await archive(h, t.id);
    const back = await unarchive(h, t.id);
    expect(back.json.archived).toBe(false);
  });
});

describe("Sammelaktionen", () => {
  it("wieder aktiv (z. B. Wiederholen) ⇒ nicht mehr archiviert; erneutes Archivieren im neuen Endzustand geht", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    await setStatus(h, t.id, "failed");
    const first = await archive(h, t.id);
    expect(first.json.archived).toBe(true);
    for (const status of ["planning", "awaiting-approval", "in-review", "queued", "running"] as const) {
      await setStatus(h, t.id, status);
      const list = (await h.api<TaskView[]>("GET", "/api/tasks")).json.find((x) => x.id === t.id);
      expect(list?.archived, status).toBe(false);
      expect(list?.archive, status).toBeUndefined();
      expect((await h.api<TaskView[]>("GET", "/api/tasks?archived=false")).json.map((x) => x.id)).toContain(t.id);
    }
    // gleicher Endzustand wie beim Archivieren: der Eintrag gilt wieder
    await setStatus(h, t.id, "failed");
    expect((await h.api<TaskView[]>("GET", "/api/tasks?archived=true")).json.map((x) => x.id)).toContain(t.id);
    // anderer Endzustand: der alte Eintrag gilt nicht; erneutes Archivieren ersetzt ihn
    await setStatus(h, t.id, "cancelled");
    expect((await h.api<TaskView>("GET", `/api/tasks/${t.id}`)).json.archived).toBe(false);
    const again = await archive(h, t.id);
    expect(again.status).toBe(200);
    expect(again.json.archived).toBe(true);
  });

  it("Teilerfolg je ID", async () => {
    const h = await setup();
    const p = await h.project();
    const ok = await h.task(p.id, { title: "ok" });
    const busy = await h.task(p.id, { title: "busy" });
    await setStatus(h, busy.id, "running");
    const r = await h.api<Bulk>("POST", "/api/tasks/archive", { ids: [ok.id, busy.id, "gibt-es-nicht", ok.id] });
    expect(r.status).toBe(200);
    expect(r.json.results.map((x) => [x.id, x.ok])).toEqual([[ok.id, true], [busy.id, false], ["gibt-es-nicht", false]]);
    expect(r.json.results[1]?.error?.code).toBe("task_active");
    const back = await h.api<Bulk>("POST", "/api/tasks/unarchive", { ids: [ok.id] });
    expect(back.json.results).toEqual([{ id: ok.id, ok: true }]);
    expect((await h.getTask(ok.id)).archived).toBe(false);
  });

  it("Obergrenze 200 und mindestens eine ID", async () => {
    const h = await setup();
    const ids = Array.from({ length: 201 }, (_, i) => `t${i}`);
    expect((await h.api("POST", "/api/tasks/archive", { ids })).status).toBe(400);
    expect((await h.api("POST", "/api/tasks/archive", { ids: [] })).status).toBe(400);
    expect((await h.api<Bulk>("POST", "/api/tasks/unarchive", { ids: ids.slice(0, 200) })).status).toBe(200);
  });
});

describe("archiveTask: onArchived", () => {
  it("wird nach erfolgreichem Archivieren genau einmal gerufen; nicht bei Ablehnung; Fehler stört nicht", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    await setStatus(h, t.id, "planning");
    const calls: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Test: Abhängigkeit nachträglich einhängen
    const deps = (h.quine.tasks as any).deps as { onArchived?: (id: string) => Promise<void> };
    deps.onArchived = async (id) => void calls.push(id);
    const busy = await h.task(p.id);
    await setStatus(h, busy.id, "running");
    expect((await archive(h, busy.id)).status).toBe(409);
    expect(calls).toEqual([]);
    expect((await archive(h, t.id)).status).toBe(200);
    expect((await archive(h, t.id)).status).toBe(200); // idempotent: kein erneutes Aufräumen
    expect(calls).toEqual([t.id]);
    deps.onArchived = async () => { throw new Error("boom"); };
    const t2 = await h.task(p.id);
    await setStatus(h, t2.id, "planning");
    expect((await archive(h, t2.id)).status).toBe(200);
  });
});
