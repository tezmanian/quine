import { GROUP_COLOR } from "./status";
import { PHASE_LABELS } from "./status";
import { reviewHeadline } from "./review";
import { displayUser } from "./user-names";
import type { Plan, Run, RunReview, TaskView, UserName } from "./types";

export interface TimelineEntry {
  at: string;
  color: string;
  text: string;
}

const phase = (run: Run): string => PHASE_LABELS[run.phase] ?? run.phase;
const byTime = (a: Run, b: Run): number => (a.startedAt ?? a.finishedAt ?? "").localeCompare(b.startedAt ?? b.finishedAt ?? "");

/** Pläne haben kein Datum: Der n-te Plan gehört zum n-ten erfolgreich beendeten plan-Lauf. Fehlt der Lauf, fehlt die Zeit. */
export function planTimes(plans: readonly Plan[], runs: readonly Run[]): Map<string, string> {
  const finished = runs
    .filter((r) => r.phase === "plan" && r.status === "succeeded" && r.finishedAt !== undefined)
    .sort(byTime)
    .map((r) => r.finishedAt as string);
  const times = new Map<string, string>();
  plans.forEach((p, i) => {
    const at = finished[i];
    if (at !== undefined) times.set(p.id, at);
  });
  return times;
}

const RUN_END: Record<string, { word: string; color: string }> = {
  succeeded: { word: "beendet", color: GROUP_COLOR.done },
  failed: { word: "fehlgeschlagen", color: GROUP_COLOR.error },
  cancelled: { word: "abgebrochen", color: GROUP_COLOR.plan },
};

/** Verlauf der Aufgabe aus den vorhandenen Daten, nach Zeit sortiert (bei gleicher Zeit bleibt die Reihenfolge der Entstehung). */
export function buildTimeline(task: Pick<TaskView, "createdAt" | "createdBy" | "createdByName">, runs: readonly Run[], plans: readonly Plan[], reviews: readonly RunReview[], names: readonly UserName[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const creator = task.createdByName ?? displayUser(task.createdBy, names);
  entries.push({ at: task.createdAt, color: GROUP_COLOR.plan, text: creator ? `Aufgabe angelegt von ${creator}` : "Aufgabe angelegt" });

  for (const run of runs) {
    if (run.startedAt) entries.push({ at: run.startedAt, color: GROUP_COLOR.run, text: `Lauf ${phase(run)} gestartet` });
    const end = RUN_END[run.status];
    if (run.finishedAt && end) entries.push({ at: run.finishedAt, color: end.color, text: `Lauf ${phase(run)} ${end.word}` });
    if (run.pullRequest) entries.push({ at: run.finishedAt ?? run.startedAt ?? task.createdAt, color: GROUP_COLOR.review, text: `Pull Request #${run.pullRequest.number} geöffnet` });
  }

  const times = planTimes(plans, runs);
  plans.forEach((plan, i) => {
    const at = times.get(plan.id);
    if (at) entries.push({ at, color: GROUP_COLOR.wait, text: `Plan ${i + 1} geschrieben` });
    const a = plan.approval;
    if (a) {
      const who = displayUser(a.by, names);
      const verb = a.decision === "approved" ? "freigegeben" : "abgelehnt";
      entries.push({ at: a.at, color: a.decision === "approved" ? GROUP_COLOR.done : GROUP_COLOR.error, text: `Plan ${i + 1} ${verb}${who ? ` von ${who}` : ""}${a.comment ? `: ${a.comment}` : ""}` });
    }
  });

  for (const review of reviews) entries.push({ at: review.at, color: GROUP_COLOR.review, text: `Review-Agent: ${reviewHeadline(review)}` });

  return entries.map((e, i) => ({ e, i })).sort((x, y) => x.e.at.localeCompare(y.e.at) || x.i - y.i).map((x) => x.e);
}
