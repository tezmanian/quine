import { GROUP_COLOR } from "./status";
import type { TFunction } from "@/i18n/translate";
import { phaseLabel } from "./status";
import { reviewHeadline } from "./review";
import { displayUser } from "./user-names";
import { formatTokens, runUsageSummary } from "./usage";
import type { Plan, Run, RunReview, RunView, TaskView, UserName } from "./types";

export interface TimelineEntry {
  at: string;
  color: string;
  text: string;
  /** gesetzt bei Einträgen zu einem Lauf (für die Download-Links) */
  runId?: string;
  /** Zeile unter dem Eintrag „Lauf beendet“: Modell, Tokens, API-Preis (Schätzung) */
  detail?: string;
}

/** Modell(e), Tokens und „API-Preis (Schätzung)“ eines Laufs; ohne Angaben des Agenten `undefined` */
export function usageDetail(t: TFunction, run: Pick<RunView, "usage">, locale: string): string | undefined {
  const u = runUsageSummary(run.usage, locale);
  if (!u || (u.tokens === 0 && u.cost === undefined && u.models.length === 0)) return undefined;
  const parts: string[] = [];
  if (u.models.length > 0) parts.push(u.models.join(", "));
  if (u.tokens > 0) parts.push(t("timeline.usageTokens", { tokens: formatTokens(u.tokens, locale) }));
  if (u.cost !== undefined) parts.push(t("timeline.usageCost", { cost: u.cost }));
  return parts.join(" · ");
}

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

const RUN_END: Record<string, { key: string; color: string }> = {
  succeeded: { key: "timeline.runSucceeded", color: GROUP_COLOR.done },
  failed: { key: "timeline.runFailed", color: GROUP_COLOR.error },
  cancelled: { key: "timeline.runCancelled", color: GROUP_COLOR.plan },
};

/** Verlauf der Aufgabe aus den vorhandenen Daten, nach Zeit sortiert (bei gleicher Zeit bleibt die Reihenfolge der Entstehung). */
export function buildTimeline(
  t: TFunction,
  task: Pick<TaskView, "createdAt" | "createdBy" | "createdByName" | "ignoredLog" | "notices">,
  runs: readonly (Run & Pick<RunView, "usage">)[],
  plans: readonly Plan[],
  reviews: readonly RunReview[],
  names: readonly UserName[],
  /** Bezeichnung einer Abhängigkeit (`#117`); ohne Angabe die gekürzte ID */
  refOf: (dependencyId: string) => string = (id) => id.slice(0, 8),
  locale = "de",
): TimelineEntry[] {
  const phase = (run: Run): string => phaseLabel(run.phase, t);
  const entries: TimelineEntry[] = [];
  const creator = task.createdByName ?? displayUser(task.createdBy, names);
  entries.push({ at: task.createdAt, color: GROUP_COLOR.plan, text: creator ? t("timeline.createdBy", { name: creator }) : t("timeline.created") });

  for (const run of runs) {
    if (run.startedAt) entries.push({ at: run.startedAt, color: GROUP_COLOR.run, text: t("timeline.runStarted", { phase: phase(run) }), runId: run.id });
    const end = RUN_END[run.status];
    if (run.finishedAt && end) {
      const detail = usageDetail(t, run, locale);
      entries.push({ at: run.finishedAt, color: end.color, text: t(end.key, { phase: phase(run) }), runId: run.id, ...(detail === undefined ? {} : { detail }) });
    }
    if (run.pullRequest) entries.push({ at: run.finishedAt ?? run.startedAt ?? task.createdAt, color: GROUP_COLOR.review, text: t("timeline.pullRequest", { number: run.pullRequest.number }) });
  }

  const times = planTimes(plans, runs);
  plans.forEach((plan, i) => {
    const at = times.get(plan.id);
    if (at) entries.push({ at, color: GROUP_COLOR.wait, text: t("timeline.planWritten", { number: i + 1 }) });
    const a = plan.approval;
    if (a) {
      const who = displayUser(a.by, names);
      const verb = t(a.decision === "approved" ? "timeline.planApproved" : "timeline.planRejected", { number: i + 1 });
      entries.push({ at: a.at, color: a.decision === "approved" ? GROUP_COLOR.done : GROUP_COLOR.error, text: `${verb}${who ? t("timeline.by", { name: who }) : ""}${a.comment ? `: ${a.comment}` : ""}` });
    }
  });

  for (const e of task.ignoredLog ?? []) {
    const who = displayUser(e.by, names);
    entries.push({ at: e.at, color: GROUP_COLOR.wait, text: `${t("timeline.dependencyIgnored", { ref: refOf(e.dependencyId) })}${who ? t("timeline.by", { name: who }) : ""}` });
  }

  for (const n of task.notices ?? []) entries.push({ at: n.at, color: GROUP_COLOR.error, text: t("timeline.labelNotice", { text: n.text }) });

  for (const review of reviews) {
    entries.push({ at: review.at, color: GROUP_COLOR.review, text: t("timeline.reviewAgent", { headline: reviewHeadline(t, review) }) });
    if (review.fix) entries.push({ at: review.at, color: GROUP_COLOR.review, text: t("timeline.reviewFix", { round: review.fix.round, of: review.fix.of }) });
  }

  return entries.map((e, i) => ({ e, i })).sort((x, y) => x.e.at.localeCompare(y.e.at) || x.i - y.i).map((x) => x.e);
}
