import { describe, expect, it } from "vitest";
import { baseVariant, comparableVariants, diffLines, diffPlans, MAX_DIFF_LINES, previousPlan, variantPairs, type PlanContent } from "@/lib/plan-diff";

const kinds = (a: string[], b: string[]) => diffLines(a, b).map((l) => `${l.kind === "same" ? " " : l.kind === "added" ? "+" : "-"}${l.text}`);
const plan = (over: Partial<PlanContent> = {}): PlanContent => ({ summary: "Ziel", steps: ["a", "b"], files: ["x.ts"], tests: ["t"], risks: ["r"], ...over });

describe("diffLines", () => {
  it("gleiche Listen, leere Listen", () => {
    expect(kinds(["a", "b"], ["a", "b"])).toEqual([" a", " b"]);
    expect(diffLines([], [])).toEqual([]);
  });
  it("reines Hinzufügen und Entfernen", () => {
    expect(kinds([], ["a", "b"])).toEqual(["+a", "+b"]);
    expect(kinds(["a", "b"], [])).toEqual(["-a", "-b"]);
    expect(kinds(["a", "c"], ["a", "b", "c"])).toEqual([" a", "+b", " c"]);
    expect(kinds(["a", "b", "c"], ["a", "c"])).toEqual([" a", "-b", " c"]);
  });
  it("Ersetzen: Entferntes vor Neuem", () => {
    expect(kinds(["a", "b", "c"], ["a", "x", "c"])).toEqual([" a", "-b", "+x", " c"]);
  });
  it("Umsortieren", () => {
    const d = diffLines(["a", "b", "c"], ["c", "a", "b"]);
    expect(d.filter((l) => l.kind === "same").map((l) => l.text)).toEqual(["a", "b"]);
    expect(d.filter((l) => l.kind !== "same")).toHaveLength(2);
  });
  it("doppelte Zeilen", () => {
    expect(kinds(["a", "a", "b"], ["a", "b", "b"])).toEqual([" a", "-a", " b", "+b"]);
    expect(kinds(["a", "a"], ["a"])).toEqual([" a", "-a"]);
  });
  it("Größengrenze: alles entfernt, alles neu", () => {
    const big = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, i) => `z${i}`);
    const d = diffLines(big, ["z0"]);
    expect(d).toHaveLength(big.length + 1);
    expect(d.every((l) => l.kind !== "same")).toBe(true);
    expect(d.at(-1)).toEqual({ kind: "added", text: "z0" });
  });
});

describe("diffPlans", () => {
  it("je Abschnitt mit Zählern und changed", () => {
    const d = diffPlans(plan({ summary: "Ziel\nMehr" }), plan({ steps: ["a", "b", "c"], risks: [] }));
    const by = Object.fromEntries(d.map((s) => [s.section, s]));
    expect(d.map((s) => s.section)).toEqual(["summary", "steps", "files", "tests", "risks"]);
    expect(by.summary).toMatchObject({ changed: true, added: 0, removed: 1 });
    expect(by.steps).toMatchObject({ changed: true, added: 1, removed: 0 });
    expect(by.files).toMatchObject({ changed: false, added: 0, removed: 0 });
    expect(by.risks).toMatchObject({ changed: true, removed: 1 });
  });
  it("gleiche Pläne ändern nichts; leere Zusammenfassung hat keine Zeilen", () => {
    expect(diffPlans(plan(), plan()).some((s) => s.changed)).toBe(false);
    expect(diffPlans(plan({ summary: "" }), plan({ summary: "  " }))[0]!.lines).toEqual([]);
  });
});

describe("Hilfen", () => {
  it("previousPlan: der erste hat keinen Vorgänger", () => {
    const plans = ["p1", "p2", "p3"];
    expect(previousPlan(plans, 0)).toBeUndefined();
    expect(previousPlan(plans, 2)).toBe("p2");
    expect(previousPlan(plans, 5)).toBeUndefined();
    expect(previousPlan([], -1)).toBeUndefined();
  });
  it("Basisvariante und Paare", () => {
    const v = [{ variant: 2 }, { variant: 1 }, { variant: 3 }];
    expect(baseVariant(v)).toBe(v[0]);
    expect(baseVariant(v, 3)).toBe(v[2]);
    expect(baseVariant(v, 9)).toBe(v[0]);
    expect(baseVariant([])).toBeUndefined();
    expect(variantPairs(v).map((p) => p.other.variant)).toEqual([1, 3]);
    expect(variantPairs(v, 1).map((p) => p.other.variant)).toEqual([2, 3]);
    expect(variantPairs([])).toEqual([]);
    expect(comparableVariants([1])).toBe(false);
    expect(comparableVariants([1, 2])).toBe(true);
  });
});
