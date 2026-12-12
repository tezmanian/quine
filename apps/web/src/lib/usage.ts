import type { AttributedUsage, ProjectUsageView, RunView, UsageTotals } from "./types";

/**
 * Kosten-Anzeige (Entscheidung 0035, Baustein B). Alle Beträge sind Schätzungen zum API-Preis (USD); im Abo wird nichts abgerechnet.
 */

/** Betrag in USD: zwei Nachkommastellen, Beträge unter einem Cent (aber über null) als „< 0,01 $“ bzw. „< $0.01“; `undefined` (keine Angabe) → `undefined` */
export function formatUsd(value: number | undefined, locale: string): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const fmt = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (value > 0 && value < 0.01) {
    const cent = fmt.format(0.01);
    return `< ${cent}`;
  }
  return fmt.format(value);
}

export const formatTokens = (value: number, locale: string): string => new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.round(value));

/** Tokens eines Laufs: die gemeldete Summe, sonst die Summe über die Modelle (wie im Server) */
export function runTokens(usage: NonNullable<RunView["usage"]>): number {
  if (usage.tokens !== undefined) return usage.tokens;
  return (usage.models ?? []).reduce((n, m) => n + (m.input ?? 0) + (m.output ?? 0) + (m.cacheRead ?? 0) + (m.cacheWrite ?? 0), 0);
}

export interface RunUsageSummary {
  models: string[];
  tokens: number;
  /** `undefined`: keine Kostenangabe des Agenten */
  cost: string | undefined;
}

/** Angaben je Lauf für die Zeitleiste; `null`/fehlend → `undefined` */
export function runUsageSummary(usage: RunView["usage"] | undefined, locale: string): RunUsageSummary | undefined {
  if (!usage) return undefined;
  return { models: [...new Set((usage.models ?? []).map((m) => m.model))], tokens: runTokens(usage), cost: formatUsd(usage.costUsd, locale) };
}

/** Summe einer Aufgabe: Kosten (mit „unvollständig“-Marker durch den Aufrufer), Tokens, Läufe; `undefined` ohne Läufe mit Angaben */
export function taskUsageSummary(usage: UsageTotals | undefined, locale: string): { cost: string; tokens: string; runs: number; incomplete: boolean } | undefined {
  if (!usage || usage.runs === 0) return undefined;
  return { cost: formatUsd(usage.costUsd, locale) ?? "", tokens: formatTokens(usage.tokens, locale), runs: usage.runs, incomplete: usage.incomplete };
}

export interface UsageRow {
  key: string;
  role: string;
  /** nur bei „Nach Agent“ */
  agentId?: string;
  runs: number;
  tokens: string;
  /** `undefined`: keine Kostenangabe */
  cost: string | undefined;
  incomplete: boolean;
  /** Läufe mit Abweichung; nur bei > 0 */
  overridden?: number;
}

const rowOf = (u: AttributedUsage, key: string, locale: string, agentId?: string): UsageRow => ({
  key,
  role: u.role,
  ...(agentId === undefined ? {} : { agentId }),
  runs: u.runs,
  tokens: formatTokens(u.tokens, locale),
  cost: formatUsd(u.costUsd, locale),
  incomplete: u.incomplete,
  ...(typeof u.overridden === "number" && u.overridden > 0 ? { overridden: u.overridden } : {}),
});

/** Zeilen „Nach Rolle“; leer bei älteren Servern ohne `byRole` */
export const roleUsageRows = (usage: Pick<ProjectUsageView, "byRole">, locale: string): UsageRow[] => (usage.byRole ?? []).map((r) => rowOf(r, `role-${r.role}`, locale));

/** Zeilen „Nach Agent“; leer bei älteren Servern ohne `byAgent` */
export const agentUsageRows = (usage: Pick<ProjectUsageView, "byAgent">, locale: string): UsageRow[] => (usage.byAgent ?? []).map((a) => rowOf(a, `agent-${a.role}-${a.agentId}`, locale, a.agentId));
