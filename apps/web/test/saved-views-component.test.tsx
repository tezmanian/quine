// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { SavedView } from "@/lib/saved-views";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const nav = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn() }));
const actions = vi.hoisted(() => ({ saveViewAction: vi.fn(), renameViewAction: vi.fn(), setDefaultViewAction: vi.fn(), deleteViewAction: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));
vi.mock("@/app/views-actions", () => actions);

const { SavedViews } = await import("@/components/saved-views");
const { TaskViewNav } = await import("@/components/task-view-nav");

const view = (over: Partial<SavedView> = {}): SavedView => ({ id: "v1", name: "Nur Tickets", scope: "board", query: { filter: "tickets" }, isDefault: false, createdAt: "2026-12-12T10:00:00Z", ...over });

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  for (const f of [...Object.values(nav), ...Object.values(actions)]) f.mockReset();
  for (const f of Object.values(actions)) f.mockResolvedValue({ ok: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const mount = async (el: ReactElement) => {
  await act(async () => {
    root.render(createElement(I18nProvider, { locale: "de", catalog: getCatalog("de"), children: el }));
  });
};
const q = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid=${id}]`);
const click = async (id: string) => act(async () => q(id)!.click());
const type = async (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("SavedViews", () => {
  it("zeigt Ansichten als Links, markiert die aktuelle und den Standard", async () => {
    await mount(createElement(SavedViews, { scope: "board", views: [view({ isDefault: true }), view({ id: "v2", name: "Alle", query: {} })], current: { filter: "tickets" } }));
    const links = [...host.querySelectorAll<HTMLAnchorElement>("[data-testid=saved-view]")];
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/board?filter=tickets", "/board"]);
    expect(links[0]?.getAttribute("aria-current")).toBe("true");
    expect(links[0]?.textContent).toContain("★");
    expect(links[1]?.getAttribute("aria-current")).toBeNull();
  });

  it("speichert die aktuellen Parameter unter einem Namen, optional als Standard", async () => {
    await mount(createElement(SavedViews, { scope: "board", views: [], current: { q: "x" } }));
    expect(q("saved-views-none")).not.toBeNull();
    expect(q("view-default")).toBeNull(); // keine aktuelle gespeicherte Ansicht
    await click("view-save");
    await type(q<HTMLInputElement>("view-name")!, "Suche x");
    await click("view-as-default");
    await act(async () => q<HTMLFormElement>("view-form")!.requestSubmit());
    expect(actions.saveViewAction).toHaveBeenCalledWith("board", "Suche x", { q: "x" }, true);
    expect(nav.refresh).toHaveBeenCalled();
    expect(q("view-form")).toBeNull();
  });

  it("zeigt den Fehler des Servers und behält das Formular", async () => {
    actions.saveViewAction.mockResolvedValue({ ok: false, error: "Es gibt schon eine Ansicht" });
    await mount(createElement(SavedViews, { scope: "archive", views: [], current: {} }));
    await click("view-save");
    await type(q<HTMLInputElement>("view-name")!, "A");
    await act(async () => q<HTMLFormElement>("view-form")!.requestSubmit());
    expect(q("view-error")?.textContent).toBe("Es gibt schon eine Ansicht");
    expect(q("view-form")).not.toBeNull();
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it("Standard setzen und entfernen, Umbenennen, Löschen wirken auf die aktuelle Ansicht", async () => {
    await mount(createElement(SavedViews, { scope: "board", views: [view()], current: { filter: "tickets" } }));
    await click("view-default");
    expect(actions.setDefaultViewAction).toHaveBeenCalledWith("board", "v1", true);
    await click("view-rename");
    expect(q<HTMLInputElement>("view-name")!.value).toBe("Nur Tickets");
    await type(q<HTMLInputElement>("view-name")!, "Tickets");
    await act(async () => q<HTMLFormElement>("view-form")!.requestSubmit());
    expect(actions.renameViewAction).toHaveBeenCalledWith("board", "v1", "Tickets");
    await click("view-delete");
    expect(actions.deleteViewAction).toHaveBeenCalledWith("board", "v1");
    expect(nav.replace).toHaveBeenCalledWith("/board?view=none"); // sonst griffe die Standardansicht sofort wieder
  });

  it("bei einer Standardansicht heißt der Knopf „Standard entfernen“", async () => {
    await mount(createElement(SavedViews, { scope: "board", views: [view({ isDefault: true })], current: { filter: "tickets" } }));
    await click("view-default");
    expect(actions.setDefaultViewAction).toHaveBeenCalledWith("board", "v1", false);
  });

  it("Link kopieren legt die aktuelle URL in die Zwischenablage", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await mount(createElement(SavedViews, { scope: "board", views: [], current: {} }));
    await click("view-copy");
    expect(writeText).toHaveBeenCalledWith(window.location.href);
  });

  it("ohne auth-Plugin: Hinweis, kein Speichern, Link kopieren bleibt; bei Ladefehler ein Fehlertext", async () => {
    await mount(createElement(SavedViews, { scope: "board", views: undefined, status: "off", current: {} }));
    expect(q("saved-views-off")).not.toBeNull();
    expect(q("view-save")).toBeNull();
    expect(q("view-copy")).not.toBeNull();
    await mount(createElement(SavedViews, { scope: "board", views: undefined, status: "error", current: {} }));
    expect(q("saved-views-error")).not.toBeNull();
    expect(q("view-save")).toBeNull();
  });
});

describe("TaskViewNav", () => {
  const runs = [
    { id: "r1", phase: "planning", status: "succeeded" },
    { id: "r2", phase: "build", status: "failed" },
  ];
  it("schreibt Abschnitt und Lauf per router.replace ohne Scrollsprung in die URL", async () => {
    await mount(createElement(TaskViewNav, { taskId: "t1", runs, view: {}, sections: ["log", "plan"] }));
    expect(q("section-review")).toBeNull(); // nur vorhandene Abschnitte
    await click("section-plan");
    expect(nav.replace).toHaveBeenLastCalledWith("/tasks/t1?section=plan", { scroll: false });
    const select = q<HTMLSelectElement>("run-select")!;
    await act(async () => {
      select.value = "r2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(nav.replace).toHaveBeenLastCalledWith("/tasks/t1?run=r2", { scroll: false });
  });

  it("zeigt die Wahl aus der URL und behält den Abschnitt bei Laufwechsel; „Alle Läufe“ entfernt run", async () => {
    await mount(createElement(TaskViewNav, { taskId: "t1", runs, view: { run: "r2", section: "log" }, sections: ["log"] }));
    expect(q("section-log")?.getAttribute("aria-pressed")).toBe("true");
    expect(q<HTMLSelectElement>("run-select")!.value).toBe("r2");
    const select = q<HTMLSelectElement>("run-select")!;
    await act(async () => {
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(nav.replace).toHaveBeenLastCalledWith("/tasks/t1?section=log", { scroll: false });
  });

  it("springt beim Öffnen zum Abschnitt", async () => {
    const target = document.createElement("div");
    target.id = "task-section-review";
    target.scrollIntoView = vi.fn();
    document.body.append(target);
    await mount(createElement(TaskViewNav, { taskId: "t1", runs, view: { section: "review" }, sections: ["review"] }));
    expect(target.scrollIntoView).toHaveBeenCalled();
    target.remove();
  });
});
