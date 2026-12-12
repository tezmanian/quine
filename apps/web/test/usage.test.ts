import { describe, expect, it } from "vitest";
import { agentUsageRows, formatTokens, formatUsd, roleUsageRows, runUsageSummary, taskUsageSummary } from "@/lib/usage";

describe("Kosten-Formatierung", () => {
  it("zwei Nachkommastellen, Tausendertrennung nach Sprache", () => {
    expect(formatUsd(0.42, "de")).toBe("0,42\u00a0$");
    expect(formatUsd(1234.5, "de")).toBe("1.234,50\u00a0$");
    expect(formatUsd(0.42, "en")).toBe("$0.42");
    expect(formatUsd(1234.5, "en")).toBe("$1,234.50");
  });
  it("unter einem Cent: „< 0,01 $“ bzw. „< $0.01“; null bleibt 0,00", () => {
    expect(formatUsd(0.004, "de")).toBe("< 0,01\u00a0$");
    expect(formatUsd(0.004, "en")).toBe("< $0.01");
    expect(formatUsd(0.01, "en")).toBe("$0.01");
    expect(formatUsd(0, "en")).toBe("$0.00");
  });
  it("fehlende Kosten ergeben keine Angabe", () => {
    expect(formatUsd(undefined, "de")).toBeUndefined();
    expect(formatUsd(Number.NaN, "de")).toBeUndefined();
  });
  it("Tokens mit Tausendertrennung", () => {
    expect(formatTokens(1234567, "de")).toBe("1.234.567");
    expect(formatTokens(1234567, "en")).toBe("1,234,567");
  });
  it("Zusammenfassung je Lauf und je Aufgabe", () => {
    const s = runUsageSummary({ stage: "build", at: "x", models: [{ model: "m", input: 3, output: 4 }, { model: "m" }], costUsd: 0.5 }, "de");
    expect(s).toEqual({ models: ["m"], tokens: 7, cost: "0,50\u00a0$" });
    expect(runUsageSummary(null, "de")).toBeUndefined();
    expect(taskUsageSummary(undefined, "de")).toBeUndefined();
    expect(taskUsageSummary({ runs: 2, tokens: 1000, costUsd: 2, incomplete: true, byStage: {}, byModel: {} }, "en")).toEqual({ cost: "$2.00", tokens: "1,000", runs: 2, incomplete: true });
  });
});

describe("Kosten je Rolle/Agent", () => {
  const row = { runs: 2, tokens: 1500, incomplete: false };
  it("Abweichungszahl nur bei > 0", () => {
    const rows = agentUsageRows({ byAgent: [{ agentId: "a", role: "implementer", ...row, costUsd: 1, overridden: 2 }, { agentId: "b", role: "implementer", ...row, costUsd: 1, overridden: 0 }, { agentId: "c", role: "planner", ...row }] }, "en");
    expect(rows.map((r) => r.overridden)).toEqual([2, undefined, undefined]);
    expect(rows[0]).toMatchObject({ agentId: "a", cost: "$1.00", tokens: "1,500" });
  });
  it("fehlende Kosten bleiben undefined", () => {
    expect(roleUsageRows({ byRole: [{ role: "planner", ...row }] }, "de")[0]?.cost).toBeUndefined();
  });
  it("ältere Server ohne byRole/byAgent", () => {
    expect(roleUsageRows({}, "de")).toEqual([]);
    expect(agentUsageRows({}, "de")).toEqual([]);
  });
});
