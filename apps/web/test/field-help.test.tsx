// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FieldHelp, helpId, splitDescription } from "@/components/field-help";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";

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

function render() {
  act(() =>
    root.render(
      <I18nProvider locale="de" catalog={getCatalog("de")}>
        <label htmlFor="f">Feld</label>
        <FieldHelp id={helpId("f")}>Erklärung A</FieldHelp>
        <input id="f" aria-describedby={helpId("f")} />
        <FieldHelp id={helpId("g")}>Erklärung B</FieldHelp>
        <button id="outside">außen</button>
      </I18nProvider>,
    ),
  );
  const buttons = host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]");
  const tips = host.querySelectorAll<HTMLElement>("[role=tooltip]");
  return { a: buttons[0]!, b: buttons[1]!, tipA: tips[0]!, tipB: tips[1]! };
}

describe("FieldHelp", () => {
  it("ist zu, hat role=tooltip, Button ohne Formular-Submit und aria-describedby zeigt auf den Tooltip", () => {
    const { a, tipA } = render();
    expect(a.type).toBe("button");
    expect(a.getAttribute("aria-label")).toBe("Erklärung anzeigen");
    expect(a.getAttribute("aria-expanded")).toBe("false");
    expect(tipA.hidden).toBe(true);
    const input = host.querySelector("input")!;
    expect(document.getElementById(input.getAttribute("aria-describedby")!)).toBe(tipA);
    expect(tipA.textContent).toBe("Erklärung A");
  });

  it("öffnet bei Hover und schließt beim Verlassen", () => {
    const { a, tipA } = render();
    const wrap = a.parentElement!;
    act(() => wrap.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(tipA.hidden).toBe(false);
    act(() => wrap.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })));
    expect(tipA.hidden).toBe(true);
  });

  it("öffnet bei Fokus (Tastatur) und schließt bei Blur", () => {
    const { a, tipA } = render();
    expect(a.tabIndex).toBeGreaterThanOrEqual(0);
    act(() => a.focus());
    expect(tipA.hidden).toBe(false);
    expect(a.getAttribute("aria-expanded")).toBe("true");
    act(() => a.blur());
    expect(tipA.hidden).toBe(true);
  });

  it("Klick zeigt den Tooltip auch ohne Hover, Esc schließt ihn", () => {
    const { a, tipA } = render();
    act(() => a.click());
    expect(tipA.hidden).toBe(false);
    act(() => void a.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(tipA.hidden).toBe(true);
    expect(a.getAttribute("aria-expanded")).toBe("false");
  });

  it("Klick außerhalb schließt einen angeklickten Tooltip", () => {
    const { a, tipA } = render();
    act(() => a.click());
    act(() => void document.getElementById("outside")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(tipA.hidden).toBe(true);
  });

  it("ids sind eindeutig", () => {
    const { tipA, tipB } = render();
    expect(tipA.id).not.toBe(tipB.id);
  });
});

describe("splitDescription", () => {
  it("kurzer Text bleibt ganz sichtbar", () => {
    expect(splitDescription("Kurz.")).toEqual({ first: "Kurz.", rest: "" });
  });
  it("teilt an der ersten Zeile", () => {
    expect(splitDescription("Erste.\nZweite\nDritte")).toEqual({ first: "Erste.", rest: "Zweite\nDritte" });
  });
  it("teilt langen Text ohne Umbruch nach dem ersten Satz", () => {
    const long = `Erster Satz mit etwas Länge. ${"Weiter ".repeat(30)}`;
    const r = splitDescription(long);
    expect(r.first).toBe("Erster Satz mit etwas Länge.");
    expect(r.rest.startsWith("Weiter")).toBe(true);
  });
});
