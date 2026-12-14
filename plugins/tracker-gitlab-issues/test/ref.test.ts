import { describe, expect, it } from "vitest";
import { TrackerError, formatExternalId, parseBlockedBy, parseExternalId, parseProject } from "../src/index.js";

describe("parseProject", () => {
  it("einfache und verschachtelte Pfade", () => {
    expect(parseProject("gruppe/projekt")).toEqual({ path: "gruppe/projekt" });
    expect(parseProject("a/b/c/d")).toEqual({ path: "a/b/c/d" });
    expect(parseProject(Array.from({ length: 21 }, (_, i) => `s${i}`).join("/")).path.split("/")).toHaveLength(21);
  });
  it("lehnt ungültige Pfade ab", () => {
    for (const bad of ["a", "", "a//b", "../b", "a/..", "a/b.git", "a/-b", "a/b c", "a/b?x", Array.from({ length: 22 }, (_, i) => `s${i}`).join("/")]) {
      expect(() => parseProject(bad), bad).toThrow(TrackerError);
    }
  });
});

describe("parseExternalId", () => {
  it("Pfad und Nummer, auch mit Untergruppen", () => {
    expect(parseExternalId("g/p#12")).toEqual({ path: "g/p", number: 12 });
    expect(parseExternalId("g/u1/u2/p#3")).toEqual({ path: "g/u1/u2/p", number: 3 });
  });
  it("lehnt Ungültiges ab", () => {
    for (const bad of ["g/p", "g/p#0", "g/p#01", "g/p#x", "g/p#", "g#1", "g/p#1#2", "g/p#12345678901", "#1"]) expect(() => parseExternalId(bad), bad).toThrow(TrackerError);
  });
  it("formatExternalId ist die Umkehrung", () => {
    expect(formatExternalId({ path: "g/u/p" }, 7)).toBe("g/u/p#7");
    expect(parseExternalId(formatExternalId({ path: "g/u/p" }, 7))).toEqual({ path: "g/u/p", number: 7 });
  });
});

describe("parseBlockedBy", () => {
  it("nur Zeilenanfang, nur #n, ohne Doppelte, höchstens 50", () => {
    expect(parseBlockedBy("Text\nBlocked by: #12, #15\nblocked by:#12 #20; #21")).toEqual([12, 15, 20, 21]);
    expect(parseBlockedBy("Das ist Blocked by: #3 mitten im Satz")).toEqual([]);
    expect(parseBlockedBy("  Blocked by: #3")).toEqual([]);
    expect(parseBlockedBy("Blocked by: other/repo#4, #0, #x, #05, acme#6, #7")).toEqual([7]);
    expect(parseBlockedBy("Blocked by: #1\r\nBlocked by: #2")).toEqual([1, 2]);
    expect(parseBlockedBy(Array.from({ length: 80 }, (_, i) => `Blocked by: #${i + 1}`).join("\n"))).toHaveLength(50);
  });
});
