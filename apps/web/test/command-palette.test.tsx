// @vitest-environment jsdom
import { createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { NAV_ITEMS } from "@/lib/nav";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/" }));

const { ShortcutsProvider } = await import("@/components/shortcuts-provider");
const { CommandPalette } = await import("@/components/command-palette");
const { ShortcutHelp } = await import("@/components/shortcut-help");

const tasks = [
  { id: "t1", title: "Login reparieren", ticket: "#12", projectName: "Web", status: "queued" },
  { id: "t2", title: "Archiv sortieren", projectName: "Web", status: "done" },
];
const projects = [{ id: "p1", name: "Web" }];

let host: HTMLElement;
let root: Root;
let before: HTMLButtonElement;

function mount(extra?: ReactNode) {
  act(() =>
    root.render(
      createElement(
        I18nProvider,
        { locale: "de", catalog: getCatalog("de") },
        createElement(ShortcutsProvider, null, createElement("button", { id: "before" }, "vorher"), createElement(CommandPalette, { pages: NAV_ITEMS, projects, tasks }), createElement(ShortcutHelp), extra),
      ),
    ),
  );
  before = host.querySelector("#before") as HTMLButtonElement;
}
const key = (k: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void target.dispatchEvent(e));
  return e;
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]') as HTMLInputElement;
const type = (value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set as (v: string) => void;
  act(() => {
    set.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  push.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("Befehlspalette", () => {
  it("Strg+K und Cmd+K öffnen und schließen; preventDefault gegen die Suchleiste des Browsers", () => {
    mount();
    expect(dialog()).toBeNull();
    const open = key("k", { ctrlKey: true });
    expect(open.defaultPrevented).toBe(true);
    expect(dialog()).not.toBeNull();
    expect(key("k", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(dialog()).toBeNull();
    key("k", { metaKey: true });
    expect(dialog()).not.toBeNull();
    key("k", { metaKey: true });
    expect(dialog()).toBeNull();
  });

  it("Fokus ins Suchfeld, Rollen und Namen", () => {
    mount();
    act(() => before.focus());
    key("k", { ctrlKey: true });
    const d = dialog() as HTMLElement;
    expect(d.getAttribute("aria-modal")).toBe("true");
    expect(d.getAttribute("aria-label")).toBe("Befehlspalette");
    expect(document.activeElement).toBe(input());
    expect(input().getAttribute("aria-label")).toBeTruthy();
    const list = document.querySelector('[role="listbox"]') as HTMLElement;
    expect(input().getAttribute("aria-controls")).toBe(list.id);
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(list.querySelectorAll('[role="group"]').length).toBeGreaterThan(0);
    for (const g of list.querySelectorAll('[role="group"]')) expect(document.getElementById(g.getAttribute("aria-labelledby") as string)?.textContent).toBeTruthy();
    expect(list.querySelectorAll('[role="option"]').length).toBe(2 + 1 + NAV_ITEMS.length);
  });

  it("sperrt den Hintergrund (inert) und gibt ihn beim Schließen frei", () => {
    mount();
    key("k", { ctrlKey: true });
    expect(host.hasAttribute("inert")).toBe(true);
    key("Escape");
    expect(host.hasAttribute("inert")).toBe(false);
  });

  it("Escape schließt und gibt den Fokus zurück", () => {
    mount();
    act(() => before.focus());
    key("k", { ctrlKey: true });
    key("Escape", {}, input());
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(before);
  });

  it("Fokusfalle: Tab und Shift+Tab bleiben im Dialog", () => {
    mount();
    key("k", { ctrlKey: true });
    const close = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Schließen") as HTMLButtonElement;
    expect(document.activeElement).toBe(input());
    expect(key("Tab", { shiftKey: true }, input()).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    expect(key("Tab", {}, close).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input());
  });

  it("Pfeiltasten und Enter navigieren per Router; aria-activedescendant folgt", () => {
    mount();
    key("k", { ctrlKey: true });
    const options = () => Array.from(document.querySelectorAll('[role="option"]'));
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    key("ArrowDown", {}, input());
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[1]?.id);
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    key("ArrowUp", {}, input());
    key("ArrowUp", {}, input()); // springt ans Ende
    expect(input().getAttribute("aria-activedescendant")).toBe(options().at(-1)?.id);
    type("login");
    key("Enter", {}, input());
    expect(push).toHaveBeenCalledWith("/tasks/t1");
    expect(dialog()).toBeNull();
  });

  it("Suche nach Ticket-Nummer, Seiten und Projekten; Trefferzahl in aria-live", () => {
    mount();
    key("k", { ctrlKey: true });
    type("#12");
    const status = document.querySelector('[data-testid="palette-count"]') as HTMLElement;
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("1 Treffer");
    type("12");
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
    type("projekte");
    key("Enter", {}, input());
    expect(push).toHaveBeenCalledWith("/projects");
  });

  it("keine Treffer", () => {
    mount();
    key("k", { ctrlKey: true });
    type("zzzzz");
    expect(document.querySelector('[data-testid="palette-count"]')?.textContent).toBe("Keine Treffer");
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("Klick auf einen Treffer öffnet ihn", () => {
    mount();
    key("k", { ctrlKey: true });
    type("archiv sortieren");
    act(() => (document.querySelector('[role="option"]') as HTMLElement).click());
    expect(push).toHaveBeenCalledWith("/tasks/t2");
  });

  it("nur ein Dialog gleichzeitig: ? öffnet die Hilfe, Strg+K bei offener Hilfe nicht die Palette", () => {
    mount();
    key("?", { shiftKey: true });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(dialog()?.getAttribute("aria-label")).toBe("Tastenkürzel");
    key("k", { ctrlKey: true });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(dialog()?.getAttribute("aria-label")).toBe("Tastenkürzel");
    // alle Kürzel der Tabelle stehen in der Hilfe
    expect(dialog()?.textContent).toContain("Zum Board");
    expect(dialog()?.textContent).toContain("Voriger Lauf");
  });
});
