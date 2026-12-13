import type { Id, Run } from "@quine/plugin-sdk";
import { summarize, USAGE_STAGES, type RunUsageRecord, type UsageStage } from "./run-usage.js";

/**
 * Statistik je Stufe (Vorbild: Dagu „History“): Anzahl, Erfolgsquote, typische Dauer und Kosten der beendeten Läufe eines Zeitraums.
 * Reine Funktionen; Datenquellen sind die Läufe (`runs`) und die Kostenmeldungen (`run-usage`, Entscheidung 0035).
 */

const DAY_MS = 86_400_000;

/** Ab so vielen Läufen im Fenster gelten die absoluten Schwellen */
export const MIN_RUNS = 5;
/** Erfolgsquote darunter (bei mindestens `MIN_RUNS` Läufen) ist ein Ausreißer */
export const LOW_SUCCESS_RATE = 0.7;
/** Quote, die um mehr als so viel (Anteil) schlechter ist als im längeren Fenster, ist ein Ausreißer */
export const SUCCESS_DROP = 0.15;
/** p90 über diesem Vielfachen des Medians (bei mindestens `MIN_RUNS` Läufen) ist ein Ausreißer */
export const P90_TO_MEDIAN = 3;
/** Median über diesem Vielfachen des Medians im längeren Fenster ist ein Ausreißer */
export const MEDIAN_GROWTH = 1.5;
/** Für Vergleiche mit dem längeren Fenster: Mindestzahl Läufe im kürzeren Fenster */
export const MIN_RUNS_COMPARE = 3;

export interface StageFlags {
  lowSuccess: boolean;
  slow: boolean;
}

export interface StageStat {
  stage: UsageStage;
  /** beendete Läufe (erfolgreich oder fehlgeschlagen) */
  count: number;
  succeeded: number;
  failed: number;
  /** Anteil erfolgreicher Läufe (0–1); `null` ohne Läufe */
  successRate: number | null;
  /** Dauer (ms) von Start bis Ende; `null`, wenn kein Lauf Start und Ende hat */
  medianMs: number | null;
  p90Ms: number | null;
  /** Summe der gemeldeten Kosten in USD (Schätzung zum API-Preis); `null`, wenn kein Lauf eine Kostenangabe hat */
  costUsd: number | null;
  /** mindestens ein Lauf hat keine Kostenangabe */
  incomplete: boolean;
  flags: StageFlags;
}

export interface StageStatsOptions {
  now: Date;
  days: number;
  /** längeres Fenster für den Vergleich der Ausreißer-Kennzeichen (z. B. 30 bei 7 Tagen) */
  baselineDays?: number;
}

/** Stufe eines Laufs ohne Kostenmeldung aus der Phase; `undefined`: zählt nicht (z. B. `check`) */
export function stageOfPhase(phase: Run["phase"]): UsageStage | undefined {
  switch (phase) {
    case "analyze":
    case "plan":
      return "plan";
    case "plan-review":
      return "plan-review";
    case "build":
      return "build";
    case "review":
      return "review";
    default:
      return undefined;
  }
}

/** Nearest-Rank-Perzentil (p in 0–1) einer aufsteigend sortierten, nicht leeren Liste */
export function percentile(sorted: readonly number[], p: number): number {
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1] as number;
}

/** Median einer aufsteigend sortierten, nicht leeren Liste (bei gerader Anzahl der Mittelwert der beiden mittleren) */
export function median(sorted: readonly number[]): number {
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

const ms = (iso: string | undefined): number | undefined => {
  if (iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
};

interface Counted {
  stage: UsageStage;
  run: Run;
}

function stats(stage: UsageStage, runs: readonly Counted[], costs: ReadonlyMap<Id, RunUsageRecord>): Omit<StageStat, "flags"> {
  const own = runs.filter((r) => r.stage === stage).map((r) => r.run);
  const succeeded = own.filter((r) => r.status === "succeeded").length;
  const durations = own
    .flatMap((r) => {
      const a = ms(r.startedAt);
      const b = ms(r.finishedAt);
      return a === undefined || b === undefined || b < a ? [] : [b - a];
    })
    .sort((a, b) => a - b);
  const entries = own.map((r) => costs.get(r.id));
  const total = summarize(entries.flatMap((e) => (e === undefined ? [] : [e])));
  const withCost = entries.filter((e) => e?.costUsd !== undefined).length;
  return {
    stage,
    count: own.length,
    succeeded,
    failed: own.length - succeeded,
    successRate: own.length === 0 ? null : succeeded / own.length,
    medianMs: durations.length === 0 ? null : median(durations),
    p90Ms: durations.length === 0 ? null : percentile(durations, 0.9),
    costUsd: withCost === 0 ? null : total.costUsd,
    incomplete: withCost < own.length && own.length > 0,
  };
}

function window(runs: readonly Run[], usage: readonly RunUsageRecord[], now: Date, days: number): { counted: Counted[]; costs: Map<Id, RunUsageRecord> } {
  const costs = new Map(usage.map((u) => [u.runId, u] as const));
  const from = now.getTime() - days * DAY_MS;
  const counted = runs.flatMap((run): Counted[] => {
    if (run.status !== "succeeded" && run.status !== "failed") return [];
    const end = ms(run.finishedAt);
    if (end === undefined || end < from || end > now.getTime()) return [];
    const stage = costs.get(run.id)?.stage ?? stageOfPhase(run.phase);
    return stage === undefined ? [] : [{ stage, run }];
  });
  return { counted, costs };
}

function flagsOf(s: Omit<StageStat, "flags">, base: Omit<StageStat, "flags"> | undefined): StageFlags {
  const comparable = base !== undefined && s.count >= MIN_RUNS_COMPARE && base.count >= MIN_RUNS;
  const lowSuccess =
    (s.successRate !== null && s.count >= MIN_RUNS && s.successRate < LOW_SUCCESS_RATE) ||
    (comparable && s.successRate !== null && base.successRate !== null && base.successRate - s.successRate > SUCCESS_DROP);
  const slow =
    (s.count >= MIN_RUNS && s.medianMs !== null && s.p90Ms !== null && s.medianMs > 0 && s.p90Ms > P90_TO_MEDIAN * s.medianMs) ||
    (comparable && s.medianMs !== null && base.medianMs !== null && base.medianMs > 0 && s.medianMs > MEDIAN_GROWTH * base.medianMs);
  return { lowSuccess, slow };
}

/** Statistik aller Stufen (in der Reihenfolge von `USAGE_STAGES`; Stufen ohne Läufe mit `count` 0) */
export function aggregateStageStats(runs: readonly Run[], usage: readonly RunUsageRecord[], opts: StageStatsOptions): StageStat[] {
  const { counted, costs } = window(runs, usage, opts.now, opts.days);
  const baseline = opts.baselineDays !== undefined && opts.baselineDays > opts.days ? window(runs, usage, opts.now, opts.baselineDays) : undefined;
  return USAGE_STAGES.map((stage) => {
    const s = stats(stage, counted, costs);
    const base = baseline === undefined ? undefined : stats(stage, baseline.counted, baseline.costs);
    return { ...s, flags: flagsOf(s, base) };
  });
}
