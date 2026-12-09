import type { TFunction } from "@/i18n/translate";
import type { Plan, Run, TaskView } from "./types";

export type StepState = "done" | "current" | "todo" | "failed";

export interface Step {
  key: "source" | "plan" | "approval" | "build" | "review" | "done";
  label: string;
  state: StepState;
  /** Zustand als Text (nie nur Farbe): „Erledigt“, „Aktuell“, „Offen“ oder „Fehlgeschlagen“ / „Abgebrochen“ / „Abgelehnt“ */
  text: string;
}

const KEYS: Step["key"][] = ["source", "plan", "approval", "build", "review", "done"];
const END_KEYS = ["failed", "cancelled", "rejected"];
const STATE_KEYS: Record<Exclude<StepState, "failed">, string> = { done: "ga.steps.stateDone", current: "ga.steps.stateCurrent", todo: "ga.steps.stateTodo" };

/** Bezeichnung der ersten Stufe nach der Herkunft der Aufgabe. */
export function sourceLabel(kind: TaskView["source"]["kind"], t: TFunction): string {
  return t(kind === "chat" ? "ga.steps.chat" : kind === "tracker" ? "ga.steps.ticket" : "ga.steps.task");
}

/** Phase des zuletzt gestarteten Laufs (nach `startedAt`, sonst nach Reihenfolge). */
function lastRun(runs: readonly Run[]): Run | undefined {
  const started = runs.filter((r) => r.startedAt !== undefined);
  const pool = started.length > 0 ? started : runs;
  return [...pool].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "")).at(-1);
}

/** Index der Stufe, an der eine gescheiterte, abgebrochene oder abgelehnte Aufgabe endete (geschätzt aus dem letzten Lauf). */
function endIndex(status: string, runs: readonly Run[], plans: readonly Plan[]): number {
  if (status === "rejected") return 2;
  const run = lastRun(runs);
  if (run) {
    if (run.phase === "build") return 3;
    if (run.phase === "check" || run.phase === "review") return 4;
    return 1;
  }
  return plans.some((p) => p.approval?.decision === "approved") ? 3 : 1;
}

/** Index der aktuellen Stufe; 6 heißt „alles erledigt“. */
function currentIndex(status: string): number {
  switch (status) {
    case "planning":
      return 1;
    case "awaiting-approval":
      return 2;
    case "approved":
    case "queued":
    case "running":
      return 3;
    case "in-review":
      return 4;
    case "done":
      return 6;
    default:
      return 0; // new, triage, waiting-for-info und Unbekanntes
  }
}

/** Die sechs Stufen der Schrittleiste: erledigt, aktuell, offen; bei failed/cancelled/rejected die Endstufe als `failed`. */
export function buildSteps(input: { status: string; sourceKind: TaskView["source"]["kind"]; runs: readonly Run[]; plans: readonly Plan[] }, t: TFunction): Step[] {
  const { status, sourceKind, runs, plans } = input;
  const ended = END_KEYS.includes(status);
  const index = ended ? endIndex(status, runs, plans) : currentIndex(status);
  const labels = [sourceLabel(sourceKind, t), t("ga.steps.plan"), t("ga.steps.approval"), t("ga.steps.build"), t("ga.steps.review"), t("ga.steps.done")];
  return KEYS.map((key, i) => {
    const label = labels[i] ?? key;
    if (ended && i === index) return { key, label, state: "failed", text: t(`ga.steps.${status}`) };
    const state: Exclude<StepState, "failed"> = i < index ? "done" : i === index ? "current" : "todo";
    return { key, label, state, text: t(STATE_KEYS[state]) };
  });
}

/** Nummer für den Pfad und den Ticket-Link: bei Tickets die Zahl aus `externalId`, sonst die Kurz-ID. */
export function taskRef(task: Pick<TaskView, "id" | "source">): { text: string; ticket: boolean } {
  const number = task.source.externalId?.match(/(\d+)$/)?.[1];
  return task.source.kind === "tracker" && number ? { text: `#${number}`, ticket: true } : { text: `#${task.id.slice(0, 8)}`, ticket: false };
}
