import type { TFunction } from "@/i18n/translate";
import type { SplitProgress, SplitView, TaskView } from "./types";

/** Gruppe eines Teil-Tickets in der Anzeige */
export type PartGroup = "done" | "active" | "open" | "problem";

const ACTIVE: ReadonlySet<string> = new Set(["planning", "awaiting-approval", "approved", "queued", "running", "in-review"]);
const PROBLEM: ReadonlySet<string> = new Set(["cancelled", "rejected", "failed"]);

/**
 * Status des Teils → Gruppe. Kein Status (Ticket noch nicht angelegt oder noch nicht als Aufgabe übernommen) ist „offen“;
 * abgebrochen, abgelehnt und fehlgeschlagen sind „Problem“ und werden nie als erledigt gezeigt.
 */
export function partGroup(status: string | undefined): PartGroup {
  if (status === "done") return "done";
  if (status !== undefined && PROBLEM.has(status)) return "problem";
  if (status !== undefined && ACTIVE.has(status)) return "active";
  return "open";
}

/** „Zerlegt“ wird aus `split` abgeleitet (es gibt keinen SDK-Status). */
export const isSplitParent = (task: Pick<TaskView, "split">): boolean => task.split !== undefined;

/** Chip der Board-Karte: „2/5 Teile“; ohne Zerlegung nichts */
export function splitChipText(t: TFunction, split: Pick<SplitView, "progress"> | undefined): string | undefined {
  if (split === undefined || split.progress.total <= 0) return undefined;
  return t("split.chip", { done: split.progress.done, total: split.progress.total });
}

/** Titel des Chips mit der Aufschlüsselung: „2 erledigt, 1 in Arbeit, 2 offen“ (Probleme in Klammern) */
export function splitProgressText(t: TFunction, progress: SplitProgress): string {
  const base = t("split.progress.summary", { done: progress.done, active: progress.active, open: progress.open });
  return progress.problem > 0 ? `${base} ${t("split.progress.problems", { count: progress.problem })}` : base;
}

/** Anteil erledigter Teile in Prozent (0 bis 100) für den Balken */
export function splitPercent(progress: Pick<SplitProgress, "done" | "total">): number {
  return progress.total <= 0 ? 0 : Math.round((Math.min(progress.done, progress.total) / progress.total) * 100);
}

/** Abhängigkeiten eines Teils: „nach Teil 1, 3“; ohne Abhängigkeit nichts */
export function partDependencyLabel(t: TFunction, dependsOn: readonly number[]): string | undefined {
  return dependsOn.length === 0 ? undefined : t("split.dependsOn", { parts: [...dependsOn].sort((a, b) => a - b).join(", ") });
}
export const partDependencyLabels = (t: TFunction, parts: readonly { dependsOn: readonly number[] }[]): (string | undefined)[] => parts.map((p) => partDependencyLabel(t, p.dependsOn));
