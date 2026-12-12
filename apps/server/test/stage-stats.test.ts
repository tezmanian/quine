import { describe, expect, it } from "vitest";
import type { Run } from "@quine/plugin-sdk";
import { aggregateStageStats, median, percentile, stageOfPhase, type StageStat } from "../src/stage-stats.js";
import type { RunUsageRecord, UsageStage } from "../src/run-usage.js";

const NOW = new Date("2026-12-12T12:00:00.000Z");
const H = 3_600_000;
const D = 24 * H;
const at = (agoMs: number): string => new Date(NOW.getTime() - agoMs).toISOString();

let n = 0;
/** Lauf, der `agoMs` vor NOW endete und `durMs` dauerte (`durMs` undefined: ohne startedAt) */
const run = (over: Partial<Run> & { agoMs?: number; durMs?: number | undefined } = {}): Run => {
  const { agoMs = H, ...rest0 } = over;
  const { durMs = "durMs" in over ? undefined : 1000, ...rest } = rest0;
  n += 1;
  return { id: `r${n}`, taskId: "t", phase: "build", agent: "a", status: "succeeded", finishedAt: at(agoMs), ...(durMs === undefined ? {} : { startedAt: at(agoMs + durMs) }), ...rest };
};
const usage = (r: Run, stage: UsageStage, over: Partial<RunUsageRecord> = {}): RunUsageRecord => ({ runId: r.id, taskId: r.taskId, projectId: "p", stage, at: at(0), ...over });
const stat = (stages: StageStat[], stage: UsageStage): StageStat => stages.find((s) => s.stage === stage) as StageStat;
const agg = (runs: Run[], u: RunUsageRecord[] = [], days = 30, baselineDays?: number) => aggregateStageStats(runs, u, { now: NOW, days, ...(baselineDays === undefined ? {} : { baselineDays }) });

describe("percentile/median", () => {
  it("einzelner Wert", () => {
    expect(median([5])).toBe(5);
    expect(percentile([5], 0.9)).toBe(5);
  });
  it("ungerade und gerade Anzahl", () => {
    expect(median([1, 2, 9])).toBe(2);
    expect(median([1, 2, 4, 10])).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([1, 2, 3], 0.9)).toBe(3);
  });
});

describe("stageOfPhase", () => {
  it("ordnet Phasen zu, check zählt nicht", () => {
    expect(stageOfPhase("analyze")).toBe("plan");
    expect(stageOfPhase("plan")).toBe("plan");
    expect(stageOfPhase("plan-review")).toBe("plan-review");
    expect(stageOfPhase("build")).toBe("build");
    expect(stageOfPhase("review")).toBe("review");
    expect(stageOfPhase("check")).toBeUndefined();
  });
});

describe("aggregateStageStats", () => {
  it("liefert alle Stufen, auch ohne Läufe", () => {
    const s = agg([]);
    expect(s.map((x) => x.stage)).toEqual(["plan", "plan-review", "build", "ci-fix", "conflict-fix", "review", "learner"]);
    expect(s[0]).toMatchObject({ count: 0, successRate: null, medianMs: null, p90Ms: null, costUsd: null, incomplete: false, flags: { lowSuccess: false, slow: false } });
  });

  it("Erfolgsquote ohne cancelled/limit-paused/laufende Läufe", () => {
    const s = agg([run(), run(), run({ status: "failed" }), run({ status: "cancelled" }), run({ status: "limit-paused" }), run({ status: "running" }), run({ status: "queued" })]);
    expect(stat(s, "build")).toMatchObject({ count: 3, succeeded: 2, failed: 1 });
    expect(stat(s, "build").successRate).toBeCloseTo(2 / 3);
  });

  it("Median und p90 aus Start und Ende; Läufe ohne startedAt zählen nur in der Quote", () => {
    const s = agg([run({ durMs: 1000 }), run({ durMs: 3000 }), run({ durMs: 2000 }), run({ durMs: 4000 }), run({ durMs: undefined })]);
    expect(stat(s, "build")).toMatchObject({ count: 5, medianMs: 2500, p90Ms: 4000 });
    expect(stat(agg([run({ durMs: undefined })]), "build")).toMatchObject({ count: 1, medianMs: null, p90Ms: null });
  });

  it("Zeitraum: nur Läufe, die im Fenster endeten", () => {
    const runs = [run({ agoMs: 1 * D }), run({ agoMs: 6.9 * D }), run({ agoMs: 8 * D }), run({ agoMs: 29 * D }), run({ agoMs: 31 * D })];
    expect(stat(agg(runs, [], 7), "build").count).toBe(2);
    expect(stat(agg(runs, [], 30), "build").count).toBe(4);
    expect(stat(agg([run({ agoMs: -H })], [], 7), "build").count).toBe(0);
  });

  it("Stufe aus run-usage vor phase; check wird ignoriert", () => {
    const a = run({ phase: "build" });
    const b = run({ phase: "build" });
    const c = run({ phase: "check" });
    const d = run({ phase: "analyze" });
    const s = agg([a, b, c, d], [usage(a, "ci-fix"), usage(b, "conflict-fix")]);
    expect(stat(s, "ci-fix").count).toBe(1);
    expect(stat(s, "conflict-fix").count).toBe(1);
    expect(stat(s, "build").count).toBe(0);
    expect(stat(s, "plan").count).toBe(1);
  });

  it("Kosten: Summe, fehlende Angaben machen unvollständig, keine Angabe → null", () => {
    const a = run();
    const b = run();
    const c = run();
    const s = agg([a, b, c], [usage(a, "build", { costUsd: 0.5, tokens: 10 }), usage(b, "build", { costUsd: 0.25 })]);
    expect(stat(s, "build")).toMatchObject({ costUsd: 0.75, incomplete: true });
    const x = run();
    const y = agg([x], [usage(x, "build", { costUsd: 1 })]);
    expect(stat(y, "build")).toMatchObject({ costUsd: 1, incomplete: false });
    expect(stat(agg([run()]), "build")).toMatchObject({ costUsd: null, incomplete: true });
  });
});

describe("Ausreißer-Kennzeichen", () => {
  const many = (count: number, failed: number, durMs = 1000, agoMs = H): Run[] => Array.from({ length: count }, (_, i) => run({ status: i < failed ? "failed" : "succeeded", durMs, agoMs }));

  it("lowSuccess: Quote < 70 % ab 5 Läufen", () => {
    expect(stat(agg(many(5, 2)), "build").flags.lowSuccess).toBe(true); // 60 %
    expect(stat(agg(many(10, 3)), "build").flags.lowSuccess).toBe(false); // genau 70 %
    expect(stat(agg(many(4, 3)), "build").flags.lowSuccess).toBe(false); // zu wenige Läufe
  });

  it("slow: p90 > 3 × Median ab 5 Läufen", () => {
    const slow = [...many(4, 0, 1000), run({ durMs: 10_000 })];
    expect(stat(agg(slow), "build").flags.slow).toBe(true);
    const ok = [...many(4, 0, 1000), run({ durMs: 3000 })];
    expect(stat(agg(ok), "build").flags.slow).toBe(false);
    expect(stat(agg(slow.slice(1)), "build").flags.slow).toBe(false); // nur 4 Läufe
  });

  it("Vergleich mit dem längeren Fenster", () => {
    const old = many(10, 0, 1000, 20 * D); // 10 Erfolge, Median 1 s
    const recent = [...many(3, 1, 2000, 1 * D)]; // 67 % Erfolg, Median 2 s
    const s = agg([...old, ...recent], [], 7, 30);
    expect(stat(s, "build")).toMatchObject({ count: 3, flags: { lowSuccess: true, slow: true } });
    const same = agg([...many(10, 0, 1000, 20 * D), ...many(3, 0, 1400, 1 * D)], [], 7, 30);
    expect(stat(same, "build").flags).toEqual({ lowSuccess: false, slow: false });
    // ohne Vergleichsfenster keine relativen Kennzeichen
    expect(stat(agg([...old, ...recent], [], 7), "build").flags).toEqual({ lowSuccess: false, slow: false });
  });
});
