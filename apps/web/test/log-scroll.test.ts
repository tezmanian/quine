import { describe, expect, it } from "vitest";
import { isAtBottom, showJumpToEnd } from "../src/lib/log-scroll";

const m = (scrollTop: number, clientHeight = 100, scrollHeight = 500) => ({ scrollTop, clientHeight, scrollHeight });

describe("isAtBottom", () => {
  it("ganz unten", () => expect(isAtBottom(m(400))).toBe(true));
  it("genau an der Schwelle", () => expect(isAtBottom(m(392))).toBe(true));
  it("knapp darüber", () => expect(isAtBottom(m(391))).toBe(false));
  it("hochgescrollt", () => expect(isAtBottom(m(0))).toBe(false));
  it("leerer Inhalt zählt als unten", () => expect(isAtBottom(m(0, 100, 0))).toBe(true));
  it("Inhalt kleiner als die Box", () => expect(isAtBottom(m(0, 100, 60))).toBe(true));
  it("eigene Schwelle", () => expect(isAtBottom(m(380), 20)).toBe(true));
});

describe("showJumpToEnd", () => {
  it("sichtbar, wenn nicht unten", () => expect(showJumpToEnd(false, true)).toBe(true));
  it("unsichtbar, wenn unten", () => expect(showJumpToEnd(true, true)).toBe(false));
  it("unsichtbar ohne Zeilen", () => expect(showJumpToEnd(false, false)).toBe(false));
});
