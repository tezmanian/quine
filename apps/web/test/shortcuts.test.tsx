// @vitest-environment jsdom
import { createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider, ProjectScope, type CurrentUser } from "@/components/current-user";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { NAV_ITEMS } from "@/lib/nav";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/" }));

const { ShortcutsProvider } = await import("@/components/shortcuts-provider");
const { CommandPalette } = await import("@/components/command-palette");
const { ShortcutHelp } = await import("@/components/shortcut-help");
const { TaskShortcuts } = await import("@/components/task-shortcuts");

const decider: CurrentUser = { id: "u", role: "viewer", actions: {}, projects: { p1: { role: "maintainer", rights: [], actions: { decidePlan: true, cancelTask: true, requestChanges: true } } } };
/** Global alles erlaubt, im Projekt p1 aber nichts: die Projektrolle zählt */
const globalOnly: CurrentUser = { id: "u", role: "admin", actions: { decidePlan: true, cancelTask: true }, projects: { p1: { role: "viewer", rights: [], actions: {} } } };

let host: HTMLElement;
let root: Root;
function mount(user: CurrentUser, task?: { status: string; planOpen: boolean }, extra?: ReactNode) {
  act(() =>
    root.render(
      createElement(
        I18nProvider,
        { locale: "de", catalog: getCatalog("de") },
        createElement(
          CurrentUserProvider,
          { user },
          createElement(
            ShortcutsProvider,
            null,
            createElement(CommandPalette, { pages: NAV_ITEMS, projects: [], tasks: [] }),
            createElement(ShortcutHelp),
            task && createElement(ProjectScope, { projectId: "p1" }, createElement(TaskShortcuts, { ...task, runs: [{ id: "r1", phase: "plan" }, { id: "r2", phase: "build" }] })),
            extra,
          ),
        ),
      ),
    ),
  );
}
const key = (k: string, target: EventTarget = document.body, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void target.dispatchEvent(e));
  return e;
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const announce = () => document.querySelector('[data-testid="shortcut-announce"]')?.textContent ?? "";
const optionLabels = () => Array.from(document.querySelectorAll('[role="option"]')).map((o) => o.textContent ?? "");

beforeEach(() => {
  push.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.querySelectorAll("[data-fixture]").forEach((e) => e.remove());
});

describe("globale Kürzel", () => {
  it("g b → Board, g a → Archiv", () => {
    mount({});
    key("g");
    key("b");
    expect(push).toHaveBeenLastCalledWith("/board");
    key("g");
    key("a");
    expect(push).toHaveBeenLastCalledWith("/tasks");
  });

  it("? öffnet die Hilfe, / ohne Suchfeld die Palette", () => {
    mount({});
    key("?", document.body, { shiftKey: true });
    expect(dialog()?.getAttribute("aria-label")).toBe("Tastenkürzel");
    key("Escape");
    key("/");
    expect(dialog()?.getAttribute("aria-label")).toBe("Befehlspalette");
  });

  it("/ fokussiert das Suchfeld der Seite, ohne ein „/“ einzutippen", () => {
    mount({}, undefined, createElement("input", { "data-palette-search": "", id: "q" }));
    const e = key("/");
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe("q");
    expect(dialog()).toBeNull();
  });

  it("wirken nicht beim Tippen in Feldern, mit Modifikator oder bei IME", () => {
    mount({}, undefined, createElement("input", { id: "f" }));
    const field = document.getElementById("f") as HTMLElement;
    key("?", field);
    key("g", field);
    key("b", field);
    key("/", field);
    key("g", document.body, { ctrlKey: true });
    key("b", document.body, { ctrlKey: true });
    key("?", document.body, { isComposing: true });
    expect(push).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("g und b mit Zeitlimit: zu spät zählt nicht", () => {
    vi.useFakeTimers();
    try {
      mount({});
      key("g");
      vi.advanceTimersByTime(1500);
      key("b");
      expect(push).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bei offenem Dialog der Seite gelten keine Kürzel", () => {
    mount({});
    const other = document.createElement("div");
    other.setAttribute("role", "dialog");
    other.setAttribute("aria-modal", "true");
    other.dataset["fixture"] = "";
    document.body.append(other);
    key("g");
    key("b");
    key("?");
    expect(push).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  });
});

describe("Aufgabenseite", () => {
  function fixture() {
    const el = document.createElement("div");
    el.dataset["fixture"] = "";
    el.innerHTML = `<section id="letzter-lauf"><div data-testid="last-run" tabindex="0"></div></section><ol><li id="run-r1">Plan</li><li id="run-r2">Bau</li></ol>`;
    document.body.append(el);
  }

  it("l springt zum Live-Log", () => {
    fixture();
    mount({}, { status: "queued", planOpen: false });
    key("l");
    expect((document.activeElement as HTMLElement).dataset["testid"]).toBe("last-run");
  });

  it("[ und ] gehen durch die Läufe und sagen die Stelle an; an den Enden ohne Wirkung mit Ansage", () => {
    fixture();
    mount({}, { status: "queued", planOpen: false });
    key("]");
    expect(announce()).toBe("Das ist der letzte Lauf.");
    key("[");
    expect(document.activeElement?.id).toBe("run-r1");
    expect(announce()).toBe("Lauf 1 von 2: Planung");
    key("[");
    expect(announce().trim()).toBe("Das ist der erste Lauf.");
    expect(document.activeElement?.id).toBe("run-r1");
    key("]");
    expect(document.activeElement?.id).toBe("run-r2");
    expect(announce()).toContain("Lauf 2 von 2");
  });

  it("l, [ und ] tun ohne Aufgabenseite nichts", () => {
    mount({});
    expect(key("l").defaultPrevented).toBe(false);
    expect(key("[").defaultPrevented).toBe(false);
  });

  const open = () => {
    key("k", document.body, { ctrlKey: true });
  };

  it("„Plan freigeben“ nur mit decidePlan im Projekt und nur bei offenem Plan", () => {
    mount(decider, { status: "awaiting-approval", planOpen: true });
    open();
    expect(optionLabels()).toContain("Plan freigeben");
    key("Escape");
    mount(decider, { status: "awaiting-approval", planOpen: false });
    open();
    expect(optionLabels()).not.toContain("Plan freigeben");
    key("Escape");
    mount(decider, { status: "queued", planOpen: false });
    open();
    expect(optionLabels()).not.toContain("Plan freigeben");
  });

  it("Rechte aus der Projektrolle, nicht global", () => {
    mount(globalOnly, { status: "awaiting-approval", planOpen: true });
    open();
    expect(optionLabels().filter((l) => l === "Plan freigeben" || l === "Aufgabe abbrechen")).toEqual([]);
  });

  it("die Aktion löst den vorhandenen Knopf aus", () => {
    vi.useFakeTimers();
    try {
      const button = document.createElement("button");
      button.dataset["fixture"] = "";
      button.dataset["paletteAction"] = "approve-plan";
      const click = vi.fn();
      button.addEventListener("click", click);
      document.body.append(button);
      mount(decider, { status: "awaiting-approval", planOpen: true });
      open();
      const option = Array.from(document.querySelectorAll('[role="option"]')).find((o) => o.textContent === "Plan freigeben") as HTMLElement;
      act(() => option.click());
      act(() => void vi.runAllTimers());
      expect(click).toHaveBeenCalledTimes(1);
      expect(dialog()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Abbrechen fragt in der Palette nach", () => {
    vi.useFakeTimers();
    try {
      const button = document.createElement("button");
      button.dataset["fixture"] = "";
      button.dataset["paletteAction"] = "cancel-task";
      const click = vi.fn();
      button.addEventListener("click", click);
      document.body.append(button);
      mount(decider, { status: "queued", planOpen: false });
      open();
      act(() => (Array.from(document.querySelectorAll('[role="option"]')).find((o) => o.textContent === "Aufgabe abbrechen") as HTMLElement).click());
      act(() => void vi.runAllTimers());
      expect(click).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="palette-confirm"]')?.textContent).toContain("wirklich abbrechen");
      act(() => (document.querySelector('[data-testid="palette-confirm-yes"]') as HTMLElement).click());
      act(() => void vi.runAllTimers());
      expect(click).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Statuswechsel nimmt den Eintrag zurück", () => {
    mount(decider, { status: "awaiting-approval", planOpen: true });
    open();
    expect(optionLabels()).toContain("Plan freigeben");
    key("Escape");
    mount(decider, { status: "approved", planOpen: false });
    open();
    expect(optionLabels()).not.toContain("Plan freigeben");
  });
});
