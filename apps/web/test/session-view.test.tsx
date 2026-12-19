// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { SessionView } from "@/components/session-view";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { LogLine } from "@/lib/merge-history";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const ev = (event: AgentEvent, sec: number): LogLine => ({ runId: "r1", at: new Date(Date.UTC(2026, 11, 10, 12, 0, sec)).toISOString(), seq: sec + 1, event });
const LINES: LogLine[] = [
  ev({ type: "message", text: "Ich starte" }, 0),
  ev({ type: "tool_call", name: "Bash", input: { command: "pnpm test" } }, 2),
  ev({ type: "tool_call", name: "Edit", input: { file_path: "a.ts", old_string: "alt", new_string: "neu" } }, 4),
  ev({ type: "done", ok: false, summary: "kaputt" }, 6),
];

function render(lines = LINES) {
  act(() =>
    root.render(
      <I18nProvider locale="de" catalog={getCatalog("de")}>
        <SessionView lines={lines} runs={[{ id: "r1", phase: "build" }]} />
      </I18nProvider>,
    ),
  );
}
const click = (el: Element) => act(() => (el as HTMLElement).click());
const steps = () => [...host.querySelectorAll("[data-step-key]")];
const type = (value: string) =>
  act(() => {
    const input = host.querySelector<HTMLInputElement>("[data-testid=session-search]")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("SessionView", () => {
  it("zeigt alle Schritte mit Uhrzeit und Dauer", () => {
    render();
    expect(steps()).toHaveLength(4);
    expect(host.querySelectorAll("[data-testid=log-time]")).toHaveLength(4);
    expect(host.querySelector("[data-testid=step-duration]")?.textContent).toContain("2 s");
  });

  it("klappt Befehl auf: Exit-Code und Ausgabe sind „nicht verfügbar“, nichts erfunden", () => {
    render();
    expect(host.querySelector("[data-testid=step-detail]")).toBeNull();
    click(host.querySelector("[data-kind=command] button[aria-expanded]")!);
    const detail = host.querySelector("[data-testid=step-detail]")!;
    expect(detail.textContent).toContain("pnpm test");
    expect(detail.textContent).toContain("Exit-Code: nicht verfügbar");
    expect(detail.textContent).toContain("Ausgabe: nicht verfügbar");
    click(host.querySelector("[data-kind=command] button[aria-expanded]")!);
    expect(host.querySelector("[data-testid=step-detail]")).toBeNull();
  });

  it("zeigt die Änderung als Diff", () => {
    render();
    click(host.querySelector("[data-kind=edit] button[aria-expanded]")!);
    const diff = host.querySelector("[data-testid=step-diff]")!;
    expect(diff.textContent).toContain("- alt");
    expect(diff.textContent).toContain("+ neu");
  });

  it("Filter „Nur Befehle“ und „Nur Änderungen“", () => {
    render();
    click(host.querySelector("[data-testid=session-filter-commands]")!);
    expect(steps().map((s) => s.getAttribute("data-kind"))).toEqual(["command"]);
    click(host.querySelector("[data-testid=session-filter-changes]")!);
    expect(steps().map((s) => s.getAttribute("data-kind"))).toEqual(["edit"]);
    click(host.querySelector("[data-testid=session-filter-all]")!);
    expect(steps()).toHaveLength(4);
  });

  it("Suche zählt Treffer", () => {
    render();
    type("pnpm");
    expect(host.querySelector("[data-testid=session-matches]")?.textContent).toBe("1 von 1 Treffern");
    type("gibtsnicht");
    expect(host.querySelector("[data-testid=session-matches]")?.textContent).toBe("Keine Treffer");
  });

  it("„Zum ersten Fehler“ markiert den Fehlerschritt; ohne Fehler kommt ein Hinweis", () => {
    render();
    click(host.querySelector("[data-testid=session-first-error]")!);
    expect(host.querySelector("[data-error=true]")?.getAttribute("data-kind")).toBe("done");
    render(LINES.slice(0, 2));
    click(host.querySelector("[data-testid=session-first-error]")!);
    expect(host.textContent).toContain("Kein Fehler im Log");
  });

  it("aufgeklappte Schritte bleiben bei neuen Ereignissen aufgeklappt (stabile Schlüssel)", () => {
    render();
    click(host.querySelector("[data-kind=command] button[aria-expanded]")!);
    render([...LINES, ev({ type: "message", text: "weiter" }, 8)]);
    expect(host.querySelector("[data-kind=command] [data-testid=step-detail]")).not.toBeNull();
  });

  describe("Subagents (Entscheidung 0049, Baustein F)", () => {
    const call = (name: string, id: string, parentId: string | undefined, input: Record<string, unknown>, sec: number): LogLine =>
      ev({ type: "tool_call", name, input, id, ...(parentId ? { parentId } : {}) } as AgentEvent, sec);
    const SUB: LogLine[] = [
      ev({ type: "message", text: "Subagents: bis zu 2" }, 0),
      call("Agent", "A1", undefined, { description: "Suche" }, 1),
      call("Agent", "A2", undefined, { description: "Prüfung" }, 2),
      call("Read", "R1", "A1", { file_path: "eins.ts" }, 3),
      call("Read", "R2", "A2", { file_path: "zwei.ts" }, 4),
      call("Bash", "B1", undefined, { command: "pnpm test" }, 5),
    ];
    const margin = (text: string) => (steps().find((s) => s.textContent?.includes(text)) as HTMLElement | undefined)?.style.marginLeft;

    it("rückt Aufrufe der Subagents unter dem Agent-Schritt ein, mehrere parallel", () => {
      render(SUB);
      expect(steps().filter((s) => s.getAttribute("data-kind") === "subagent")).toHaveLength(2);
      expect(margin("eins.ts")).toBe("16px");
      expect(margin("zwei.ts")).toBe("16px");
      expect(margin("pnpm test")).toBe("0px");
    });

    it("zeigt den Hinweis „Subagents: bis zu N“ im Log", () => {
      render(SUB);
      expect(host.textContent).toContain("Subagents: bis zu 2");
    });

    it("Suche zählt den Treffer im Kind, der Eltern-Schritt bleibt sichtbar", () => {
      render(SUB);
      type("eins.ts");
      expect(host.querySelector("[data-testid=session-matches]")?.textContent).toBe("1 von 1 Treffern");
      const texts = steps().map((s) => s.textContent ?? "");
      expect(texts.some((t) => t.includes("Suche"))).toBe(true);
      expect(texts.some((t) => t.includes("eins.ts"))).toBe(true);
    });

    it("Alias Task wird wie Agent behandelt", () => {
      render([call("Task", "T1", undefined, { description: "Alt" }, 0), call("Read", "R9", "T1", { file_path: "x.ts" }, 1)]);
      expect(steps()[0]?.getAttribute("data-kind")).toBe("subagent");
      expect(margin("x.ts")).toBe("16px");
    });
  });
});
