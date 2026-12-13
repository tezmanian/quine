import type { TFunction } from "@/i18n/translate";
import type { ClarificationView, Plan, PlanReviewView, Run, TaskView } from "./types";

export type StageState = "open" | "running" | "ok" | "failed" | "skipped" | "waiting-human";
export type StageKey = "intake" | "clarify" | "plan" | "critics" | "approval" | "build" | "ci" | "review" | "merge";

export interface StageChild {
  key: string;
  label: string;
  state: StageState;
  /** Zustand als Text (nie nur Farbe) */
  text: string;
  /** Anker auf den Lauf im Verlauf bzw. Link auf den PR */
  href?: string;
}

export interface StageNode extends StageChild {
  key: StageKey;
  /** Aktuelle Stufe (bei Ende: die Endstufe) */
  current: boolean;
  /** Schleife: Anzahl der Wiederholungen (Planüberarbeitung, CI-Reparatur, Review-Nachbesserung); fehlt ohne Wiederholung */
  loops?: { count: number; text: string };
  /** Parallele Prüfer/Reviewer bzw. der Pull Request */
  children?: StageChild[];
}

export interface StageInput {
  taskId: string;
  status: string;
  sourceKind: TaskView["source"]["kind"];
  runs: readonly Run[];
  plans: readonly Plan[];
  planReview?: PlanReviewView | null;
  clarification?: ClarificationView | null;
  pullRequest?: TaskView["pullRequest"];
  /** PR-Gruppe (0039): je Repo ein Unterknoten; fehlt bei älteren Servern, dann gilt `pullRequest` */
  prGroup?: TaskView["prGroup"];
}

const KEYS: StageKey[] = ["intake", "clarify", "plan", "critics", "approval", "build", "ci", "review", "merge"];
const IDX = Object.fromEntries(KEYS.map((k, i) => [k, i])) as Record<StageKey, number>;
const END = ["failed", "cancelled", "rejected"];
const STATE_KEYS: Record<StageState, string> = {
  open: "ga.stages.state.open",
  running: "ga.stages.state.running",
  ok: "ga.stages.state.ok",
  failed: "ga.stages.state.failed",
  skipped: "ga.stages.state.skipped",
  "waiting-human": "ga.stages.state.waitingHuman",
};

const byStart = (a: Run, b: Run): number => (a.startedAt ?? "").localeCompare(b.startedAt ?? "");
const ofPhase = (runs: readonly Run[], phase: Run["phase"]): Run[] => runs.filter((r) => r.phase === phase).sort(byStart);
const runHref = (taskId: string, run: Run | undefined): string | undefined => (run ? `/tasks/${taskId}#run-${run.id}` : undefined);

function endKey(status: string, runs: readonly Run[], plans: readonly Plan[]): StageKey {
  if (status === "rejected") return "approval";
  const last = [...runs.filter((r) => r.startedAt !== undefined)].sort(byStart).at(-1) ?? runs.at(-1);
  if (last) {
    switch (last.phase) {
      case "build":
        return "build";
      case "check":
        return "ci";
      case "review":
        return "review";
      case "plan-review":
        return "critics";
      default:
        return "plan";
    }
  }
  return plans.some((p) => p.approval?.decision === "approved") ? "build" : "plan";
}

/** Aktuelle Stufe und ihr Zustand aus dem Aufgabenstatus (nicht beendet); `null` heißt „alles erledigt“. */
function currentOf(i: StageInput): { key: StageKey; state: StageState } | null {
  const { runs, planReview, pullRequest } = i;
  const reviews = ofPhase(runs, "review");
  switch (i.status) {
    case "waiting-for-info":
      return { key: "clarify", state: "waiting-human" };
    case "planning":
      return planReview && planReview.status !== "done" ? { key: "critics", state: "running" } : { key: "plan", state: "running" };
    case "awaiting-approval":
      return { key: "approval", state: "waiting-human" };
    case "approved":
    case "queued":
      return { key: "build", state: "running" };
    case "running":
      return runs.some((r) => r.phase === "check" && r.status === "running") ? { key: "ci", state: "running" } : { key: "build", state: "running" };
    case "in-review":
      if (reviews.some((r) => r.status === "running" || r.status === "queued")) return { key: "review", state: "running" };
      if (pullRequest?.ci === undefined || pullRequest.ci === "running") return { key: "ci", state: "running" };
      if (pullRequest.ci === "failed") return { key: "ci", state: "failed" };
      return { key: "merge", state: "waiting-human" };
    case "done":
      return null;
    default:
      return { key: "intake", state: "running" }; // new, triage und Unbekanntes
  }
}

function criticChildren(i: StageInput, t: TFunction): StageChild[] | undefined {
  const pr = i.planReview;
  if (!pr || pr.critics < 2) return undefined;
  const out: StageChild[] = [];
  for (let n = 1; n <= pr.critics; n++) {
    const entry = pr.reviews.find((r) => r.round === pr.round && r.critic === n);
    const state: StageState = entry ? (entry.requiresHuman ? "waiting-human" : entry.score !== undefined && entry.score >= pr.threshold ? "ok" : "failed") : pr.status === "done" ? "skipped" : "running";
    out.push({ key: `critic-${n}`, label: t("ga.stages.critic", { n }), state, text: t(STATE_KEYS[state]) });
  }
  return out;
}

/** Parallele Reviewer: je Agent der jüngste review-Lauf, erst ab zwei verschiedenen Agents. */
function reviewerChildren(i: StageInput, t: TFunction): StageChild[] | undefined {
  const latest = new Map<string, Run>();
  for (const r of ofPhase(i.runs, "review")) latest.set(r.agent, r);
  if (latest.size < 2) return undefined;
  return [...latest.values()].map((r, n) => {
    const state: StageState = r.status === "succeeded" ? "ok" : r.status === "failed" ? "failed" : r.status === "cancelled" ? "skipped" : "running";
    return { key: `reviewer-${n + 1}`, label: t("ga.stages.reviewer", { n: n + 1 }), state, text: t(STATE_KEYS[state]), href: runHref(i.taskId, r) };
  });
}

function loopsOf(i: StageInput, key: StageKey): number {
  if (key === "critics") return Math.max(0, (i.planReview?.round ?? 1) - 1);
  if (key === "ci") return Math.max(0, ofPhase(i.runs, "check").length - 1);
  if (key === "review") {
    const per = new Map<string, number>();
    for (const r of ofPhase(i.runs, "review")) per.set(r.agent, (per.get(r.agent) ?? 0) + 1);
    return Math.max(0, ...[...per.values()].map((n) => n - 1));
  }
  return 0;
}

/** Läuft das Stufen-Diagramm eine Stufe, die für diese Aufgabe keinen Bezug hat? */
function irrelevant(i: StageInput, key: StageKey): boolean {
  switch (key) {
    case "intake":
      return i.sourceKind === "chat";
    case "clarify":
      return !i.clarification || (!i.clarification.open && i.clarification.history.length === 0);
    case "critics":
      return !i.planReview || i.planReview.critics === 0;
    case "review":
      return ofPhase(i.runs, "review").length === 0 && (i.status === "done" || END.includes(i.status));
    default:
      return false;
  }
}

/** Die neun Stufen von der Annahme bis zum Merge mit Zustand, Schleifenzähler, parallelen Prüfern und dem Pull Request als Unterknoten. */
export function buildStageGraph(input: StageInput, t: TFunction): StageNode[] {
  const ended = END.includes(input.status);
  const cur = ended ? { key: endKey(input.status, input.runs, input.plans), state: "failed" as StageState } : currentOf(input);
  const curIdx = cur ? IDX[cur.key] : KEYS.length;
  const runKey: Partial<Record<StageKey, Run["phase"]>> = { plan: "plan", critics: "plan-review", build: "build", ci: "check", review: "review" };

  return KEYS.map((key, idx) => {
    let state: StageState;
    if (cur && idx === curIdx) state = cur.state;
    else if (irrelevant(input, key) && idx !== curIdx) state = "skipped";
    else state = idx < curIdx ? "ok" : "open";
    const phase = runKey[key];
    const node: StageNode = { key, label: t(`ga.stages.${key}`), state, text: t(STATE_KEYS[state]), current: cur !== null && idx === curIdx };
    if (phase) node.href = runHref(input.taskId, ofPhase(input.runs, phase).at(-1));
    const n = loopsOf(input, key);
    if (n > 0) node.loops = { count: n, text: t("ga.stages.loop", { n }) };
    if (key === "critics") node.children = criticChildren(input, t);
    if (key === "review") node.children = reviewerChildren(input, t);
    if (key === "merge") {
      const prState = (ci: string | undefined, merged?: boolean): StageState =>
        input.status === "done" || merged ? "ok" : ci === "failed" ? "failed" : ci === "running" ? "running" : ci === "passed" ? "ok" : "open";
      if (input.prGroup && input.prGroup.length > 0) {
        // Unterknoten je Repo in der Reihenfolge des Merges; der Zustand kommt aus CI, Review und Merge des Mitglieds (unbekannt bleibt offen)
        const members = [...input.prGroup].sort((a, b) => (a.mergeOrder ?? 0) - (b.mergeOrder ?? 0) || Number(b.main === true) - Number(a.main === true));
        node.children = members.map((p, n) => {
          const s: StageState = input.status === "done" || p.merged ? "ok" : p.ci === "failed" ? "failed" : p.ci === "running" ? "running" : p.ci === "passed" && p.review !== "pending" ? "ok" : "open";
          const text = t("repos.stage.text", { ci: t(`repos.group.ci.${p.ci ?? "unknown"}`), review: t(`repos.group.review.${p.review ?? "unknown"}`), merge: t(p.merged ? "repos.group.merged.yes" : "repos.group.merged.no") });
          return { key: `pr-${n + 1}`, label: t("ga.stages.pullRequestRepo", { repo: p.repo, number: p.number }), state: s, text: `${t(STATE_KEYS[s])} · ${text}`, href: p.url };
        });
      } else if (input.pullRequest) {
        const s = prState(input.pullRequest.ci);
        node.children = [{ key: "pr", label: t("ga.stages.pullRequest", { number: input.pullRequest.number }), state: s, text: t(STATE_KEYS[s]), href: input.pullRequest.url }];
      }
    }
    if (!node.children) delete node.children;
    if (!node.href) delete node.href;
    return node;
  });
}
