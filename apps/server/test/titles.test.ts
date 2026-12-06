import { describe, expect, it } from "vitest";
import { MAX_TITLE, splitTitle } from "../src/app.js";
import { pullRequestTitle } from "../src/pull-requests.js";

describe("splitTitle (Aufgaben anlegen)", () => {
  it("einzeiliger Titel bleibt unverändert", () => {
    expect(splitTitle({ title: "  Board verbessern ", body: "Details" })).toEqual({ title: "Board verbessern", body: "Details" });
  });

  it("ganzer Chat-Text als Titel: erste Zeile wird Titel, der Rest kommt vor die Beschreibung", () => {
    const r = splitTitle({ title: "Neues Plugin X\n\nLege X an.\n- Punkt 1", body: "" });
    expect(r).toEqual({ title: "Neues Plugin X", body: "Lege X an.\n- Punkt 1" });
  });

  it("vorhandene Beschreibung bleibt hinter dem Rest der ersten Eingabe", () => {
    expect(splitTitle({ title: "T\nRest", body: "Alt" })).toEqual({ title: "T", body: "Rest\n\nAlt" });
  });

  it("zu lange erste Zeile wird gekürzt; der volle Text steht in der Beschreibung", () => {
    const long = "a".repeat(MAX_TITLE + 50);
    const r = splitTitle({ title: long, body: "B" });
    expect(r.title.length).toBe(MAX_TITLE);
    expect(r.title.endsWith("…")).toBe(true);
    expect(r.body).toBe(`${long}\n\nB`);
  });
});

describe("pullRequestTitle", () => {
  it("nimmt nur die erste Zeile und kürzt auf 120 Zeichen (GitHub erlaubt 256)", () => {
    expect(pullRequestTitle("Titel\nmit Rest")).toBe("Titel");
    const t = pullRequestTitle("x ".repeat(400));
    expect(t.length).toBeLessThanOrEqual(120);
    expect(t.endsWith("…")).toBe(true);
  });
});
