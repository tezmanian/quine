import { formatUsd } from "./usage";
import type { StageStatView } from "./types";

/** Dauer kompakt und sprachneutral: `850 ms`, `12 s`, `3 min 20 s`, `1 h 05 min`; `null` → `undefined` */
export function formatDuration(ms: number | null): string | undefined {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")} min`;
  if (m > 0) return `${m} min ${s} s`;
  return `${s} s`;
}

/** Anteil (0–1) als ganze Prozent; `null` → `undefined` */
export function formatPercent(rate: number | null, locale: string): string | undefined {
  if (rate === null || !Number.isFinite(rate)) return undefined;
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(rate);
}

export interface StageRow {
  stage: string;
  count: number;
  /** `undefined`: keine Angabe (Anzeige „–“) */
  successRate: string | undefined;
  median: string | undefined;
  p90: string | undefined;
  cost: string | undefined;
  incomplete: boolean;
  flags: { lowSuccess: boolean; slow: boolean };
  flagged: boolean;
}

/** Zeilen der Tabelle in der Reihenfolge des Servers; Kosten nur, wenn Angaben vorliegen */
export function stageRows(stages: readonly StageStatView[], locale: string): StageRow[] {
  return stages.map((s) => ({
    stage: s.stage,
    count: s.count,
    successRate: formatPercent(s.successRate, locale),
    median: formatDuration(s.medianMs),
    p90: formatDuration(s.p90Ms),
    cost: formatUsd(s.costUsd ?? undefined, locale),
    incomplete: s.incomplete && s.count > 0,
    flags: s.flags,
    flagged: s.flags.lowSuccess || s.flags.slow,
  }));
}
