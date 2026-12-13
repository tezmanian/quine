/** Zeilen-Diff für Pläne (Vergleich mit dem Vorgängerplan, Varianten nebeneinander). Rein, ohne React und ohne Abhängigkeit. */

export type DiffKind = "same" | "added" | "removed";
export interface DiffLine {
  kind: DiffKind;
  text: string;
}

/** Gemeinsame Form von `Plan` und `PlanVariant["plan"]` */
export interface PlanContent {
  summary: string;
  steps: string[];
  files: string[];
  tests: string[];
  risks: string[];
}

export const PLAN_SECTIONS = ["summary", "steps", "files", "tests", "risks"] as const;
export type PlanSection = (typeof PLAN_SECTIONS)[number];

export interface SectionDiff {
  section: PlanSection;
  lines: DiffLine[];
  changed: boolean;
  added: number;
  removed: number;
}

/** Obergrenze je Seite; darüber gilt „alles entfernt, alles neu“, damit die LCS-Matrix nicht ausufert */
export const MAX_DIFF_LINES = 2000;

/** Zeilen-Diff per LCS; Reihenfolge der Ausgabe: gemeinsame Zeilen in Reihenfolge, Entferntes vor Neuem an derselben Stelle. */
export function diffLines(a: string[], b: string[]): DiffLine[] {
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    return [...a.map((text): DiffLine => ({ kind: "removed", text })), ...b.map((text): DiffLine => ({ kind: "added", text }))];
  }
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  // lcs[i * width + j] = Länge der LCS von a[i..] und b[j..]
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      out.push({ kind: "removed", text: a[i]! });
      i++;
    } else {
      out.push({ kind: "added", text: b[j]! });
      j++;
    }
  }
  while (i < n) out.push({ kind: "removed", text: a[i++]! });
  while (j < m) out.push({ kind: "added", text: b[j++]! });
  return out;
}

const summaryLines = (summary: string): string[] => (summary.trim() === "" ? [] : summary.split(/\r?\n/));

const linesOf = (plan: PlanContent, section: PlanSection): string[] => (section === "summary" ? summaryLines(plan.summary) : (plan[section] ?? []));

/** Diff je Abschnitt (Zusammenfassung, Schritte, Dateien, Tests, Risiken) von `before` nach `after` */
export function diffPlans(before: PlanContent, after: PlanContent): SectionDiff[] {
  return PLAN_SECTIONS.map((section) => {
    const lines = diffLines(linesOf(before, section), linesOf(after, section));
    const added = lines.filter((l) => l.kind === "added").length;
    const removed = lines.filter((l) => l.kind === "removed").length;
    return { section, lines, changed: added + removed > 0, added, removed };
  });
}

/** Der Plan davor in der Reihenfolge von `plans`; der erste hat keinen Vorgänger */
export function previousPlan<T>(plans: readonly T[], index: number): T | undefined {
  return index > 0 && index < plans.length ? plans[index - 1] : undefined;
}

/** Welche Varianten sich vergleichen lassen: ab zwei */
export const comparableVariants = <T>(variants: readonly T[]): boolean => variants.length >= 2;

/** Basisvariante: die gewählte Nummer, sonst Platz 1 (die erste der nach Rang sortierten Liste) */
export function baseVariant<T extends { variant: number }>(ranked: readonly T[], variant?: number): T | undefined {
  return ranked.find((v) => v.variant === variant) ?? ranked[0];
}

/** Paare (Basis, andere) für den Vergleich; die Basis selbst bekommt kein Paar */
export function variantPairs<T extends { variant: number }>(ranked: readonly T[], baseNumber?: number): { base: T; other: T }[] {
  const base = baseVariant(ranked, baseNumber);
  return base ? ranked.filter((v) => v !== base).map((other) => ({ base, other })) : [];
}
