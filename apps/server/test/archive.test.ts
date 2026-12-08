import { describe, expect, it } from "vitest";
import type { TaskStatus } from "@quine/plugin-sdk";
import { isArchived, type ArchiveSettings } from "../src/archive.js";
import { REGISTRY } from "../src/settings.js";
import { setup } from "./helpers.js";

const DAY = 24 * 60 * 60_000;
const NOW = new Date("2026-12-08T12:00:00.000Z");
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

type Values = Record<string, number | boolean>;

/** Einstellungen mit Projektwerten vor globalen Werten und dem Standard aus dem Register. */
function settings(global: Values = {}, projects: Record<string, Values> = {}): ArchiveSettings {
  return {
    resolve: ((def: { key: string; default: number | boolean }, projectId?: string) => ({
      value: (projectId !== undefined ? projects[projectId]?.[def.key] : undefined) ?? global[def.key] ?? def.default,
    })) as ArchiveSettings["resolve"],
  };
}

const task = (status: TaskStatus, updatedAt: string, projectId = "p1") => ({ status, projectId, updatedAt });

describe("isArchived", () => {
  it("Grenzfall: genau 7 Tage noch nicht, 7 Tage und 1 ms archiviert", () => {
    expect(isArchived(task("done", ago(7 * DAY)), settings(), NOW)).toBe(false);
    expect(isArchived(task("done", ago(7 * DAY + 1)), settings(), NOW)).toBe(true);
  });

  it("0 Tage archiviert sofort", () => {
    expect(isArchived(task("done", NOW.toISOString()), settings({ "board.archiveAfterDays": 0 }), NOW)).toBe(true);
  });

  it("aktive Zustände nie, auch nicht bei 0 Tagen", () => {
    const s = settings({ "board.archiveAfterDays": 0 });
    for (const status of ["new", "triage", "waiting-for-info", "planning", "awaiting-approval", "approved", "queued", "running", "in-review"] as const) {
      expect(isArchived(task(status, ago(400 * DAY)), s, NOW)).toBe(false);
    }
  });

  it("alle vier Endzustände archivierbar; Schalter aus lässt die Aufgabe auf dem Board", () => {
    for (const status of ["done", "failed", "cancelled", "rejected"] as const) {
      expect(isArchived(task(status, ago(30 * DAY)), settings(), NOW)).toBe(true);
      expect(isArchived(task(status, ago(30 * DAY)), settings({ [`board.archive.${status}`]: false }), NOW)).toBe(false);
    }
    // Schalter eines anderen Zustands wirkt nicht
    expect(isArchived(task("failed", ago(30 * DAY)), settings({ "board.archive.done": false }), NOW)).toBe(true);
  });

  it("Projektwert vor globalem Wert", () => {
    const s = settings({ "board.archiveAfterDays": 30 }, { p1: { "board.archiveAfterDays": 1 }, p2: { "board.archive.done": false } });
    expect(isArchived(task("done", ago(2 * DAY), "p1"), s, NOW)).toBe(true);
    expect(isArchived(task("done", ago(2 * DAY), "p3"), s, NOW)).toBe(false);
    expect(isArchived(task("done", ago(60 * DAY), "p2"), s, NOW)).toBe(false);
  });
});

describe("Register board.*", () => {
  const def = (key: string) => REGISTRY.find((e) => e.key === key);
  it("Standard und Grenzen", () => {
    expect(def("board.archiveAfterDays")).toMatchObject({ type: "int", scope: "both", default: 7, min: 0, max: 365, section: "board" });
    expect(def("board.maxCards")).toMatchObject({ type: "int", scope: "both", default: 10, min: 1, max: 100, section: "board" });
    for (const s of ["done", "failed", "cancelled", "rejected"]) expect(def(`board.archive.${s}`)).toMatchObject({ type: "bool", scope: "both", default: true });
  });
});

describe("GET /api/tasks: Feld archived", () => {
  it("false für aktive, true für alte Endzustände; Filter archived", async () => {
    const h = await setup();
    const p = await h.project();
    const active = await h.task(p.id, { title: "aktiv" });
    const done = await h.task(p.id, { title: "fertig" });
    await h.quine.storage.tasks.update(done.id, { status: "done" });
    const list = (await h.api<{ id: string; archived: boolean }[]>("GET", "/api/tasks")).json;
    expect(list.find((t) => t.id === active.id)?.archived).toBe(false);
    expect(list.find((t) => t.id === done.id)?.archived).toBe(false); // gerade erst erledigt, Standard 7 Tage

    expect((await h.api("PATCH", "/api/settings", { "board.archiveAfterDays": 0 })).status).toBe(200);
    const after = (await h.api<{ id: string; archived: boolean }[]>("GET", "/api/tasks")).json;
    expect(after.find((t) => t.id === done.id)?.archived).toBe(true);
    expect(after.find((t) => t.id === active.id)?.archived).toBe(false);
    expect((await h.api<{ id: string }[]>("GET", "/api/tasks?archived=true")).json.map((t) => t.id)).toEqual([done.id]);
    expect((await h.api<{ id: string }[]>("GET", "/api/tasks?archived=false")).json.map((t) => t.id)).toEqual([active.id]);
    // Projektwert vor globalem
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "board.archiveAfterDays": 30 })).status).toBe(200);
    expect((await h.api<{ archived: boolean }>("GET", `/api/tasks/${done.id}`)).json.archived).toBe(false);
  });

  it("lehnt Werte außerhalb der Grenzen ab", async () => {
    const h = await setup();
    expect((await h.api("PATCH", "/api/settings", { "board.archiveAfterDays": 366 })).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", { "board.maxCards": 0 })).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", { "board.maxCards": 101 })).status).toBe(400);
  });
});
