import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";

const taskAction = vi.fn();
const requestChanges = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  taskAction: (...a: unknown[]) => taskAction(...a),
  requestChanges: (...a: unknown[]) => requestChanges(...a),
}));

const { taskControlAction } = await import("@/app/actions");
const { overrideFromForm } = await import("@/lib/run-override");
const { overrideBadge } = await import("@/lib/run-agent");
const { I18nProvider } = await import("@/i18n/provider");
const { getCatalog } = await import("@/i18n/messages");
const { TaskControls } = await import("@/components/task-controls");
const { CurrentUserProvider } = await import("@/components/current-user");
const { LiveLog } = await import("@/components/live-log");
const { tDe, tEn } = await import("./helpers/i18n");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const render = (locale: "de" | "en", el: ReactElement): string => renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: getCatalog(locale), timeZone: "UTC", children: el }));

beforeEach(() => {
  taskAction.mockReset().mockResolvedValue({});
  requestChanges.mockReset().mockResolvedValue({ task: {}, prCommented: false });
});

describe("overrideFromForm", () => {
  it("leer = keine Abweichung", () => {
    expect(overrideFromForm(form({ overrideAgent: "", overrideModel: "  ", overrideEffort: "" }))).toEqual({});
    expect(overrideFromForm(form({}))).toEqual({});
  });
  it("liest Agent, Modell und Aufwand", () => {
    expect(overrideFromForm(form({ overrideAgent: "impl2", overrideModel: "opus", overrideEffort: "high" }))).toEqual({ override: { agentId: "impl2", model: "opus", effort: "high" } });
  });
  it("ungültiges Modell und ungültiger Aufwand", () => {
    expect(overrideFromForm(form({ overrideModel: "a b" })).error).toBe("model");
    expect(overrideFromForm(form({ overrideEffort: "max" })).error).toBe("effort");
  });
});

describe("taskControlAction mit Abweichung", () => {
  it("retry reicht override durch; ohne Felder bleibt der Body leer", async () => {
    await taskControlAction(undefined, form({ action: "retry", taskId: "t", overrideModel: "opus", overrideEffort: "low" }));
    expect(taskAction).toHaveBeenLastCalledWith("t", "retry", { override: { model: "opus", effort: "low" } });
    await taskControlAction(undefined, form({ action: "retry", taskId: "t" }));
    expect(taskAction).toHaveBeenLastCalledWith("t", "retry", {});
  });
  it("request-changes reicht override durch", async () => {
    await taskControlAction(undefined, form({ action: "request-changes", taskId: "t", comment: "bitte", overrideAgent: "impl2" }));
    expect(requestChanges).toHaveBeenCalledWith("t", "bitte", { agentId: "impl2" });
    await taskControlAction(undefined, form({ action: "request-changes", taskId: "t", comment: "bitte" }));
    expect(requestChanges).toHaveBeenLastCalledWith("t", "bitte", undefined);
  });
  it("ungültiges Modell: Fehlermeldung, kein Aufruf", async () => {
    const r = await taskControlAction(undefined, form({ action: "retry", taskId: "t", overrideModel: "a;b" }));
    expect(r.ok).toBe(false);
    expect(taskAction).not.toHaveBeenCalled();
  });
  it("cancel ignoriert Override-Felder", async () => {
    await taskControlAction(undefined, form({ action: "cancel", taskId: "t", overrideModel: "opus" }));
    expect(taskAction).toHaveBeenLastCalledWith("t", "cancel", {});
  });
});

describe("TaskControls: Bereich „Nur für diesen Lauf“", () => {
  const agents = [{ id: "impl2", name: "Stark", role: "implementer" }];
  const all = { actions: { requestChanges: true, retryTask: true, startTask: true, cancelTask: true } } as never;
  const withUser = (user: object, el: ReactElement) => createElement(CurrentUserProvider, { user, children: el });
  const show = (status: string, user: object = all) => render("de", withUser(user, createElement(TaskControls, { taskId: "t", status, agents })));
  it("bei Wiederholen (failed, cancelled) und Nachbessern (in-review)", () => {
    for (const s of ["failed", "cancelled"]) {
      const html = show(s);
      expect(html).toContain('data-testid="override-retry"');
      expect(html).toContain("Nur für diesen Lauf");
      expect(html).toContain('name="overrideAgent"');
      expect(html).toContain("Stark (implementer)");
    }
    const review = show("in-review");
    expect(review).toContain('data-testid="override-changes"');
    expect(review).not.toContain('data-testid="override-retry"');
    expect(render("en", withUser(all, createElement(TaskControls, { taskId: "t", status: "failed", agents })))).toContain("For this run only");
  });
  it("ohne Recht nicht", () => {
    expect(show("failed", {})).not.toContain("override-");
    expect(show("in-review", { actions: { retryTask: true } })).not.toContain("override-");
  });
  it("sonst nicht; ohne Agenten keine Agentenauswahl", () => {
    expect(show("planning")).not.toContain("override-");
    expect(show("running")).not.toContain("override-");
    expect(render("de", withUser(all, createElement(TaskControls, { taskId: "t", status: "failed" })))).not.toContain('name="overrideAgent"');
  });
});

describe("Abzeichen „abweichend“", () => {
  const run = { override: { model: "opus", from: { agentId: "implementer", model: "sonnet" } } };
  it("Tooltip nennt den Standard", () => {
    expect(overrideBadge(run, tDe)).toEqual({ label: "abweichend", title: "Standard: implementer · sonnet · Standard des Agents" });
    expect(overrideBadge(run, tEn)?.label).toBe("overridden");
    expect(overrideBadge({}, tDe)).toBeUndefined();
  });
  it("Laufkarte zeigt es nur bei Abweichung", () => {
    const event: AgentEvent = { type: "message", text: "x" };
    const lines = [{ runId: "r1", at: "2026-12-09T10:00:00.000Z", seq: 1, event }];
    const html = render("de", createElement(LiveLog, { taskId: "t", runs: [{ id: "r1", phase: "build", status: "running", model: "opus", ...run }, { id: "r2", phase: "plan", status: "succeeded", model: "opus" }], log: { lines, truncated: [], loading: false } }));
    expect(html).toContain('data-testid="run-override-build"');
    expect(html).toContain("Standard: implementer · sonnet");
    expect(html).not.toContain('data-testid="run-override-plan"');
  });
});
