import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { catalogWithFallback } from "@/i18n/messages";
import { CurrentUserProvider, type CurrentUser } from "@/components/current-user";
import { groupBoard } from "@/lib/board";
import { cardNote } from "@/lib/board-card";
import { filterTasks, parseBoardQuery } from "@/lib/board-filter";
import { canPauseTask, isTaskPaused } from "@/lib/pause";
import type { TaskView } from "@/lib/types";
import { tDe, tEn } from "./helpers/i18n";

const taskAction = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ taskAction: (...args: unknown[]) => taskAction(...args) }));

const { setTaskPausedAction } = await import("@/app/actions");
const { TaskPause } = await import("@/components/task-pause");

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
const NOW = new Date("2026-12-08T12:00:00.000Z");
const PAUSED = { at: "2026-12-10T09:00:00.000Z", by: "Ada" };

const render = (locale: "de" | "en", user: CurrentUser, child: ReactElement): string =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: catalogWithFallback(locale), timeZone: "UTC", children: createElement(CurrentUserProvider, { user, children: child }) }));

beforeEach(() => {
  taskAction.mockReset();
});

describe("Aufgabe pausieren: Aktion", () => {
  it("pausiert und setzt fort über taskAction; der Status bleibt Sache des Servers", async () => {
    taskAction.mockResolvedValue({});
    expect(await setTaskPausedAction(undefined, form({ taskId: "t1", paused: "true" }))).toEqual({ ok: true, message: "Aufgabe pausiert" });
    expect(taskAction).toHaveBeenLastCalledWith("t1", "pause");
    expect(await setTaskPausedAction(undefined, form({ taskId: "t1", paused: "false" }))).toEqual({ ok: true, message: "Aufgabe fortgesetzt" });
    expect(taskAction).toHaveBeenLastCalledWith("t1", "resume");
  });

  it("ohne Aufgabe und bei Serverfehler (403/409): Fehler", async () => {
    expect((await setTaskPausedAction(undefined, form({ paused: "true" }))).ok).toBe(false);
    expect(taskAction).not.toHaveBeenCalled();
    taskAction.mockImplementation(() => {
      throw new Error("kaputt");
    });
    const result = await setTaskPausedAction(undefined, form({ taskId: "t1", paused: "true" }));
    expect(result.ok).toBe(false);
  });
});

describe("Aufgabe pausieren: Knopf und Hinweis", () => {
  const member: CurrentUser = { role: "member", actions: { pauseTask: true } };
  const viewer: CurrentUser = { role: "viewer", actions: { pauseTask: false } };

  it("Knopftext schaltet um, de und en", () => {
    expect(render("de", member, createElement(TaskPause, { taskId: "t1", paused: undefined }))).toContain("Aufgabe pausieren");
    expect(render("de", member, createElement(TaskPause, { taskId: "t1", paused: PAUSED }))).toContain("Aufgabe fortsetzen");
    expect(render("en", member, createElement(TaskPause, { taskId: "t1", paused: undefined }))).toContain("Pause task");
    expect(render("en", member, createElement(TaskPause, { taskId: "t1", paused: PAUSED }))).toContain("Resume task");
  });

  it("kompakt: Icon-Knopf ⏸/▶ mit aria-label und title, de und en", () => {
    const html = (locale: "de" | "en", paused: typeof PAUSED | undefined) => render(locale, member, createElement(TaskPause, { taskId: "t1", paused, compact: true }));
    expect(html("de", undefined)).toContain('aria-label="Aufgabe pausieren" title="Aufgabe pausieren"');
    expect(html("de", undefined)).toContain("⏸");
    expect(html("en", PAUSED)).toContain('aria-label="Resume task" title="Resume task"');
    expect(html("en", PAUSED)).toContain("▶");
    expect(html("de", PAUSED)).not.toContain("task-paused-hint");
  });

  it("Hinweis „seit … von …“; ohne Recht nur der Hinweis, ohne Knopf", () => {
    const html = render("de", viewer, createElement(TaskPause, { taskId: "t1", paused: { at: "10.12.2026, 09:00", by: "Ada" } }));
    expect(html).toContain("Pausiert seit 10.12.2026, 09:00 von Ada");
    expect(html).not.toContain("task-pause-button");
    expect(render("de", viewer, createElement(TaskPause, { taskId: "t1", paused: undefined }))).not.toContain("task-pause-button");
  });

  it("kein Knopf für Endzustände, aber zum Fortsetzen", () => {
    expect(canPauseTask(task({ status: "done" }))).toBe(false);
    expect(canPauseTask(task({ status: "failed" }))).toBe(true);
    expect(canPauseTask(task({ status: "cancelled", paused: PAUSED }))).toBe(true);
    expect(isTaskPaused(task({ paused: PAUSED }))).toBe(true);
    expect(isTaskPaused(task())).toBe(false);
    expect(render("de", member, createElement(TaskPause, { taskId: "t1", paused: undefined, canPause: false }))).not.toContain("task-pause-button");
  });
});

describe("Aufgabe pausieren: Board", () => {
  it("Karte ist markiert, getrennt von „Projekt pausiert“; laufende Aufgaben zeigen weiter die Laufzeit", () => {
    const paused = groupBoard([task({ paused: PAUSED }), task({ id: "t2" })], { t: tDe, paused: (id) => id === "p9" });
    const [first, second] = paused.flatMap((c) => c.tasks);
    expect(first?.taskPaused).toBe(true);
    expect(first?.paused).toBeUndefined();
    expect(second?.taskPaused).toBeUndefined();
    expect(cardNote(tDe, first as never, NOW)).toBe("");
    expect(cardNote(tEn, first as never, NOW)).toBe("");
    const running = { task: task({ status: "running", paused: PAUSED, runningSince: "2026-12-08T11:00:00.000Z" }), blocked: false, blockerRefs: [], taskPaused: true };
    expect(cardNote(tDe, running as never, NOW)).not.toBe("");
  });

  it("Filter „Pausiert“", () => {
    const all = [task({ id: "a", paused: PAUSED }), task({ id: "b" })];
    expect(filterTasks(all, { filter: "paused" }).map((t) => t.id)).toEqual(["a"]);
    expect(parseBoardQuery({ get: (n: string) => (n === "filter" ? "paused" : null) }).filter).toBe("paused");
  });
});
