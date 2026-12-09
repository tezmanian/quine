import { describe, expect, it } from "vitest";
import type { ReviewFeedback } from "@quine/plugin-sdk";
import { MAX_REFS, MAX_REVIEW_TEXT, buildOrdersText, buildRefs, isConflictOrder, orderFromComment, parseQuineCommand, type Order } from "../src/quine-commands.js";

const item = (body: string, over: Partial<ReviewFeedback> = {}): ReviewFeedback => ({ id: "issue:1", author: "alice", kind: "comment", body, createdAt: "2026-12-09T10:00:00Z", ...over });
const order = (id: string, author: string, text: string): Order => ({ id, author, text, createdAt: "2026-12-09T10:00:00Z" });

describe("parseQuineCommand", () => {
  it("erkennt /quine am Anfang, entfernt das Präfix und trimmt", () => {
    expect(parseQuineCommand("/quine Bitte Tests ergänzen")).toBe("Bitte Tests ergänzen");
    expect(parseQuineCommand("  /quine\nzweite Zeile")).toBe("zweite Zeile");
    expect(parseQuineCommand("/QUINE: egal")).toBe(": egal");
  });

  it("Wortgrenze: /quines, /quine-x, /quine_x zählen nicht; /quine mitten im Text auch nicht", () => {
    for (const body of ["/quines tu was", "/quine-x tu was", "/quine_x tu was", "Hallo /quine tu was", "quine tu was"]) expect(parseQuineCommand(body)).toBeUndefined();
  });

  it("leere Aufträge und Quine-Markierung zählen nie", () => {
    expect(parseQuineCommand("/quine")).toBeUndefined();
    expect(parseQuineCommand("/quine   \n ")).toBeUndefined();
    expect(parseQuineCommand("/quine tu das <!-- quine:fix task=1 -->")).toBeUndefined();
  });
});

describe("orderFromComment", () => {
  it("entschärft den Text (@, HTML-Kommentare) und behält ID und Autor", () => {
    const o = orderFromComment(item("/quine ping @bob <!-- x -->"));
    expect(o).toMatchObject({ id: "issue:1", author: "alice" });
    expect(o?.text).not.toMatch(/@(?!\u200B)/);
    expect(o?.text).not.toContain("<!--");
  });
  it("kein Auftrag: undefined", () => expect(orderFromComment(item("danke"))).toBeUndefined());
});

describe("isConflictOrder", () => {
  it("Stichworte Konflikt, conflict, merge", () => {
    for (const text of ["bitte den Konflikt lösen", "resolve the merge conflict", "Merge-Konflikte beheben", "merge main"]) expect(isConflictOrder({ text })).toBe(true);
    for (const text of ["Tests ergänzen", "emergency", "mergeable machen"]) expect(isConflictOrder({ text })).toBe(false);
  });
});

describe("buildOrdersText / buildRefs", () => {
  it("je Auftrag Autor und Text, in der Reihenfolge", () => {
    const text = buildOrdersText([order("a", "alice", "Test ergänzen"), order("b", "bo`b\nx", "Name ändern")]);
    expect(text).toBe("Auftrag 1 von alice:\nTest ergänzen\n\nAuftrag 2 von bo b x:\nName ändern");
  });

  it("zusammen höchstens 20.000 Zeichen", () => {
    const text = buildOrdersText([order("a", "alice", "x".repeat(15_000)), order("b", "bob", "y".repeat(15_000))]);
    expect(text.length).toBeLessThanOrEqual(MAX_REVIEW_TEXT);
    expect(text.endsWith("[gekürzt]")).toBe(true);
  });

  it("Verweise: Autor und Kurzauszug in einer Zeile, höchstens MAX_REFS", () => {
    const refs = buildRefs(Array.from({ length: MAX_REFS + 5 }, (_, i) => order(String(i), "alice", `Zeile eins\nZeile @zwei ${"x".repeat(200)}`)));
    expect(refs).toHaveLength(MAX_REFS);
    expect(refs[0]?.excerpt.length).toBeLessThanOrEqual(80);
    expect(refs[0]?.excerpt).not.toContain("\n");
    expect(refs[0]?.excerpt).not.toMatch(/@(?!\u200B)/);
  });
});
