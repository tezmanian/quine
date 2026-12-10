import { tDe, tEn } from "./helpers/i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { can } from "@/lib/permissions";
import { isPaused, pauseButtonLabel, pausePatch, pausedOf } from "@/lib/pause";
import { groupBoard } from "@/lib/board";
import { cardNote } from "@/lib/board-card";
import { optionName, projectLabel } from "@/lib/project-select";
import type { TaskView } from "@/lib/types";

const patchProjectSettings = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ patchProjectSettings: (...args: unknown[]) => patchProjectSettings(...args) }));

const { setProjectPausedAction } = await import("@/app/actions");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const task = (over: Partial<TaskView> = {}): TaskView => ({
  id: "t1",
  projectId: "p1",
  title: "x",
  body: "",
  source: { kind: "chat" },
  status: "queued",
  priority: 2,
  dependsOn: [],
  createdAt: "2026-12-08T10:00:00.000Z",
  updatedAt: "2026-12-08T10:00:00.000Z",
  blockedBy: [],
  ...over,
});
const settings = { projects: { p1: { "project.paused": true }, p2: { "project.paused": false } } };
const NOW = new Date("2026-12-08T12:00:00.000Z");

beforeEach(() => {
  patchProjectSettings.mockReset();
});

describe("Projekt pausieren: Knopf und Aktion", () => {
  it("Knopf schaltet um: Beschriftung und Wert", () => {
    expect(pauseButtonLabel(false, tDe)).toBe("Pausieren");
    expect(pauseButtonLabel(true, tDe)).toBe("Fortsetzen");
    expect(pauseButtonLabel(false, tEn)).toBe("Pause");
    expect(pauseButtonLabel(true, tEn)).toBe("Resume");
    expect(pausePatch(true)).toEqual({ "project.paused": true });
    expect(pausePatch(false)).toEqual({ "project.paused": null });
  });

  it("die Aktion setzt die Einstellung am Projekt und setzt sie beim Fortsetzen zurück", async () => {
    patchProjectSettings.mockResolvedValue({});
    expect(await setProjectPausedAction(undefined, form({ projectId: "p1", paused: "true" }))).toEqual({ ok: true, message: "Projekt pausiert" });
    expect(patchProjectSettings).toHaveBeenLastCalledWith("p1", { "project.paused": true });
    expect(await setProjectPausedAction(undefined, form({ projectId: "p1", paused: "false" }))).toEqual({ ok: true, message: "Projekt fortgesetzt" });
    expect(patchProjectSettings).toHaveBeenLastCalledWith("p1", { "project.paused": null });
  });

  it("ohne Projekt und bei Serverfehler: Fehler", async () => {
    expect((await setProjectPausedAction(undefined, form({ paused: "true" }))).ok).toBe(false);
    expect(patchProjectSettings).not.toHaveBeenCalled();
    const { ServerError } = await import("@/lib/server-client");
    patchProjectSettings.mockImplementation(async () => {
      throw new ServerError(403, "forbidden", "nein");
    });
    expect((await setProjectPausedAction(undefined, form({ projectId: "p1", paused: "true" }))).ok).toBe(false);
  });

  it("Recht wie die Projekteinstellungen (manageProjects)", () => {
    expect(can({ actions: { manageProjects: true } }, "manageProjects")).toBe(true);
    expect(can({ actions: { manageProjects: false } }, "manageProjects")).toBe(false);
    expect(can(undefined, "manageProjects")).toBe(false);
  });
});

describe("Projekt pausieren: Anzeige", () => {
  it("liest den Zustand aus den Einstellungen", () => {
    expect(isPaused(settings, "p1")).toBe(true);
    expect(isPaused(settings, "p2")).toBe(false);
    expect(isPaused(settings, "p3")).toBe(false);
    expect(isPaused(undefined, "p1")).toBe(false);
    expect(pausedOf(settings)("p1")).toBe(true);
  });

  it("Karten pausierter Projekte tragen die Markierung, aber keine Notiz je Karte", () => {
    const [column] = groupBoard([task(), task({ id: "t2", projectId: "p2" })], { t: tDe, paused: pausedOf(settings) });
    expect(column?.tasks.map((e) => cardNote(tDe, e, NOW))).toEqual(["", ""]);
    expect(column?.tasks.map((e) => e.paused)).toEqual([true, undefined]);
    const entry = (status: TaskView["status"]) => ({ task: task({ status }), blocked: false, blockerRefs: [], paused: true });
    expect(cardNote(tDe, entry("running"), NOW)).not.toBe(tDe("pause.note"));
    expect(cardNote(tDe, entry("done"), NOW)).toBe("");
  });

  it("Projektauswahl: „(pausiert)“ hinter dem Namen", () => {
    const projects = [{ id: "p1", name: "Alpha", paused: true }, { id: "p2", name: "Beta" }];
    expect(optionName(projects[0] as (typeof projects)[0], tDe)).toBe("Alpha (pausiert)");
    expect(optionName(projects[0] as (typeof projects)[0], tEn)).toBe("Alpha (paused)");
    expect(optionName(projects[1] as (typeof projects)[0], tDe)).toBe("Beta");
    expect(projectLabel(projects, "p1", tDe)).toBe("Alpha (pausiert)");
  });
});
