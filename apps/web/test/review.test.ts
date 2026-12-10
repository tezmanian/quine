import { describe, expect, it } from "vitest";
import { tDe } from "./helpers/i18n";
import { findingPlace, reviewHeadline, scopeLabel, sortFindings } from "@/lib/review";
import type { ReviewFinding } from "@/lib/types";

const f = (severity: ReviewFinding["severity"], over: Partial<ReviewFinding> = {}): ReviewFinding => ({ severity, file: "src/a.ts", line: 3, reason: "Grund", ...over });

describe("Anzeige der Befunde des Review-Agenten", () => {
  it("wichtige Befunde zuerst, sonst in der Reihenfolge des Agenten", () => {
    const sorted = sortFindings([f("minor", { reason: "a" }), f("important", { reason: "b" }), f("minor", { reason: "c" }), f("important", { reason: "d" })]);
    expect(sorted.map((x) => x.reason)).toEqual(["b", "d", "a", "c"]);
  });

  it("Ort: Datei:Zeile, nur Datei, leer", () => {
    expect(findingPlace(f("minor"))).toBe("src/a.ts:3");
    expect(findingPlace(f("minor", { line: undefined }))).toBe("src/a.ts");
    expect(findingPlace(f("minor", { file: "" }))).toBe("");
  });

  it("Überschrift: Hinweis, keine Befunde, Zahl mit wichtigen", () => {
    expect(reviewHeadline(tDe, { findings: [], notice: "Datei fehlt" })).toBe("Datei fehlt");
    expect(reviewHeadline(tDe, { findings: [], notice: null })).toBe("Keine Befunde.");
    expect(reviewHeadline(tDe, { findings: [f("important")], notice: null })).toBe("1 Befund, davon 1 wichtig.");
    expect(reviewHeadline(tDe, { findings: [f("important"), f("minor"), f("minor")], notice: null })).toBe("3 Befunde, davon 1 wichtig.");
  });

  it("scopeLabel: Einordnung als Text, ohne Einordnung nichts", () => {
    expect(scopeLabel("plan", tDe)).toBe("im Plan");
    expect(scopeLabel("beyond", tDe)).toBe("über den Plan hinaus");
    expect(scopeLabel(undefined, tDe)).toBeUndefined();
  });
});
