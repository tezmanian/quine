import type { PlanReviewEntry, PlanReviewView, PlanVariant } from "./types";

/**
 * Planung mit Prüfern (Entscheidung 0029, Baustein C): Hilfen für die Anzeige. Alles rein, damit es ohne Browser testbar ist.
 */

/** Standardwerte, solange das Formular kein Feld hat (wie im Register des Servers) */
export const DEFAULT_CRITICS = 0;
export const DEFAULT_MAX_ROUNDS = 1;

/** Obergrenze der Läufe je Aufgabe: Prüfläufe `critics × (maxRounds + 1)`, zusätzlich bis zu `maxRounds` Läufe des Planers für Überarbeitungen. */
export function planningLimits(critics: number, maxRounds: number): { critics: number; reviewRuns: number; planRuns: number } {
  const c = Number.isFinite(critics) ? Math.max(0, Math.floor(critics)) : DEFAULT_CRITICS;
  const r = Number.isFinite(maxRounds) ? Math.max(0, Math.floor(maxRounds)) : DEFAULT_MAX_ROUNDS;
  return { critics: c, reviewRuns: c * (r + 1), planRuns: c === 0 ? 0 : r };
}

/** Zahl aus dem Eingabefeld; leer oder ungültig = `fallback` (Standard bzw. geerbter Wert) */
export function parseCount(text: string | undefined, fallback: number): number {
  const trimmed = (text ?? "").trim();
  if (trimmed === "" || !/^\d+$/.test(trimmed)) return fallback;
  return Number(trimmed);
}

/** Bewertungen nach Runden gruppiert (aufsteigend), je Runde nach Prüfer sortiert */
export function reviewsByRound(view: PlanReviewView): { round: number; entries: PlanReviewEntry[] }[] {
  const rounds = new Map<number, PlanReviewEntry[]>();
  for (const entry of view.reviews) rounds.set(entry.round, [...(rounds.get(entry.round) ?? []), entry]);
  return [...rounds.entries()].sort((a, b) => a[0] - b[0]).map(([round, entries]) => ({ round, entries: [...entries].sort((a, b) => a.critic - b.critic) }));
}

/** Hat der Prüfer bestanden? Ohne Punkte (Fehler) nie; sonst Punkte ≥ Schwelle, kein wichtiger Befund, kein „Mensch nötig“. */
export function entryPassed(entry: PlanReviewEntry, threshold: number): boolean {
  return entry.score !== undefined && entry.score >= threshold && !entry.requiresHuman && !entry.findings.some((f) => f.severity === "important");
}

// ---- Mehrere Planer als Varianten (Entscheidung 0036, Baustein C)

/** Hat die Aufgabe mehrere Varianten (mehrere Planer)? */
export const hasVariants = (view: PlanReviewView | undefined): view is PlanReviewView & { variants: PlanVariant[] } => (view?.variants?.length ?? 0) > 0;

/** Varianten nach Rang (ohne Rang nach Nummer des Planers) */
export function rankedVariants(view: PlanReviewView): PlanVariant[] {
  return [...(view.variants ?? [])].sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER) || a.number - b.number);
}

/** Bewertungen der Prüfer für eine Variante (je Prüfer die jüngste Runde, nach Prüfer sortiert) */
export function entriesOfVariant(view: PlanReviewView, variant: number): PlanReviewEntry[] {
  return view.reviews.filter((r) => (r.variant ?? 0) === variant).sort((a, b) => a.critic - b.critic || a.round - b.round);
}

/** Darf eine andere Variante freigegeben werden? Nur solange der offene Plan unentschieden ist und die Aufgabe auf die Freigabe wartet. */
export const canChooseVariant = (status: string, planDecided: boolean): boolean => status === "awaiting-approval" && !planDecided;
