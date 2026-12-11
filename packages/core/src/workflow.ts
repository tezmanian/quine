import type { AutomationLevel, Task, TaskStatus, WorkflowEvent } from "@quine/plugin-sdk";
import { FactoryError, InvalidTransitionError } from "./errors.js";

/**
 * Workflow-Engine nach docs/decisions/0001-runde-1.md, Tabelle
 * „Zustandsübergänge (verbindlich)“. Ereignisse (`WorkflowEvent`) und
 * Zustände (`TaskStatus`) kommen aus dem SDK.
 */

/** Alle Ereignisse des SDK als Laufzeitliste (z. B. für `allowedEvents`). */
export const WORKFLOW_EVENTS = [
  "triage",
  "triaged",
  "need-info",
  "info-received",
  "plan-ready",
  "plan-approved",
  "plan-rejected",
  "replan",
  "start-requested",
  "run-started",
  "run-paused",
  "run-succeeded",
  "run-failed",
  "step-failed",
  "retry",
  "changes-requested",
  "checks-failed",
  "fix-requested",
  "merged",
  "pr-closed",
  "cancel",
] as const satisfies readonly WorkflowEvent[];

type MissingEvent = Exclude<WorkflowEvent, (typeof WORKFLOW_EVENTS)[number]>;
const allEventsListed: MissingEvent extends never ? true : false = true;
void allEventsListed;

export const TASK_STATUSES = [
  "new",
  "triage",
  "waiting-for-info",
  "planning",
  "awaiting-approval",
  "approved",
  "queued",
  "running",
  "in-review",
  "done",
  "rejected",
  "failed",
  "cancelled",
] as const satisfies readonly TaskStatus[];

type MissingStatus = Exclude<TaskStatus, (typeof TASK_STATUSES)[number]>;
const allStatusesListed: MissingStatus extends never ? true : false = true;
void allStatusesListed;

export const AUTOMATION_LEVELS = ["suggest", "semi-auto", "autopilot"] as const satisfies readonly AutomationLevel[];

/**
 * Endzustände: kein Ereignis führt hinaus. `failed` und `cancelled` sind über
 * `retry` verlassbar (Entscheidung 0025). `failed` ist zusätzlich über `merged` verlassbar: Wurde der PR trotz Fehlschlag
 * gemergt (z. B. von Hand fertiggestellt), ist die Aufgabe erledigt.
 */
export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["done"]);

/** Zusatzwissen, das manche Übergänge brauchen. */
export interface WorkflowContext {
  /** Gibt es für die Aufgabe einen freigegebenen Plan? Pflicht für `retry`. */
  hasApprovedPlan?: boolean;
  /**
   * Woher die Aufgabe nach `waiting-for-info` kam (Entscheidung 0034). Der Server merkt sich das;
   * fehlt die Angabe, gilt der alte, sichere Weg zurück nach `triage`.
   */
  resumeFrom?: "triage" | "planning";
}

/** `retry` ohne Angabe `hasApprovedPlan` aufgerufen. */
export class MissingWorkflowContextError extends FactoryError {
  constructor(event: WorkflowEvent, field: keyof WorkflowContext) {
    super("workflow_context_missing", `Ereignis "${event}" braucht die Angabe "${field}"`);
  }
}

interface Input {
  automation: AutomationLevel;
  context: WorkflowContext;
  event: WorkflowEvent;
}
type Target = TaskStatus | ((input: Input) => TaskStatus | undefined);

const NOT_AUTOPILOT_ELSE_QUEUED =
  (other: TaskStatus) =>
  ({ automation }: Input): TaskStatus =>
    automation === "autopilot" ? "queued" : other;

/**
 * PR gemergt oder ohne Merge geschlossen: gilt in jedem Zustand, in dem die Aufgabe schon einen PR haben kann, nicht nur in
 * `in-review` (z. B. nach einem Änderungswunsch bei offenem PR). Aus `done` gibt es keinen Weg zurück.
 */
const PR_ENDED = { merged: "done", "pr-closed": "cancelled" } as const satisfies Partial<Record<WorkflowEvent, Target>>;

const TRANSITIONS: Readonly<Record<TaskStatus, Partial<Record<WorkflowEvent, Target>>>> = {
  new: { triage: "triage" },
  triage: { "need-info": "waiting-for-info", triaged: "planning", "step-failed": "failed" },
  // Kein Job in waiting-for-info; cancel ist erlaubt (generische Regel), replan gibt es dort nicht.
  "waiting-for-info": { "info-received": ({ context }) => (context.resumeFrom === "planning" ? "planning" : "triage") },
  planning: { "need-info": "waiting-for-info", "plan-ready": NOT_AUTOPILOT_ELSE_QUEUED("awaiting-approval"), "step-failed": "failed", ...PR_ENDED },
  "awaiting-approval": {
    // Autopilot erreicht awaiting-approval nur, wenn die Stufe nach plan-ready
    // umgestellt wurde; die Freigabe läuft dann wie semi-auto weiter (Entscheidung 0002).
    "plan-approved": ({ automation }) => (automation === "suggest" ? "approved" : "queued"),
    "plan-rejected": "rejected",
    // Plan veraltet: eine Abhängigkeit wurde erst nach dem Plan erledigt (Entscheidung 0020, Nachtrag)
    replan: "planning",
    ...PR_ENDED,
  },
  approved: { "start-requested": "queued", replan: "planning", ...PR_ENDED },
  rejected: { replan: "planning" },
  // replan nur, solange der Build nicht läuft; ab running gibt es es nicht mehr
  queued: { "run-started": "running", replan: "planning", ...PR_ENDED },
  running: { "run-paused": "queued", "run-succeeded": "in-review", "run-failed": "failed", ...PR_ENDED },
  failed: {
    // Nur `merged`, nicht `pr-closed`: Ein ohne Merge geschlossener PR ändert an einer fehlgeschlagenen Aufgabe nichts.
    merged: "done",
    retry: ({ context, event }) => {
      if (context.hasApprovedPlan === undefined) throw new MissingWorkflowContextError(event, "hasApprovedPlan");
      return context.hasApprovedPlan ? "queued" : "planning";
    },
  },
  "in-review": {
    "changes-requested": NOT_AUTOPILOT_ELSE_QUEUED("planning"),
    // CI rot: Reparatur auf dem freigegebenen Plan, immer direkt nach queued (Entscheidung 0022).
    "checks-failed": "queued",
    // Nachbesserung auf dem PR-Branch (Entscheidung 0027): ebenfalls direkt nach queued, der Plan bleibt freigegeben.
    "fix-requested": "queued",
    ...PR_ENDED,
  },
  done: {},
  // Aus cancelled immer über einen neuen Plan, auch mit freigegebenem Plan (Entscheidung 0025).
  cancelled: { retry: "planning" },
};

function resolve(status: TaskStatus, input: Input): TaskStatus | undefined {
  const row = TRANSITIONS[status] as Partial<Record<WorkflowEvent, Target>> | undefined;
  if (row === undefined) return undefined; // unbekannter Zustand
  // `cancel` ist aus jedem Nicht-Endzustand erlaubt, außer aus cancelled selbst.
  if (input.event === "cancel") return TERMINAL_STATUSES.has(status) || status === "cancelled" ? undefined : "cancelled";
  const target = row[input.event];
  if (target === undefined) return undefined;
  return typeof target === "function" ? target(input) : target;
}

/**
 * Reine Zustandsfunktion: nächster Status einer Aufgabe nach einem Ereignis.
 * Wirft `InvalidTransitionError`, wenn das Ereignis im aktuellen Zustand (und
 * in dieser Automatisierungsstufe) nicht erlaubt ist, und
 * `MissingWorkflowContextError` bei `retry` ohne `hasApprovedPlan`.
 */
export function next(
  task: Pick<Task, "status">,
  event: WorkflowEvent,
  automation: AutomationLevel,
  context: WorkflowContext = {},
): TaskStatus {
  const target = resolve(task.status, { automation, context, event });
  if (target === undefined) throw new InvalidTransitionError(task.status, event);
  return target;
}

/** Wie `next`, aber `undefined` statt `InvalidTransitionError`. */
export function tryNext(
  task: Pick<Task, "status">,
  event: WorkflowEvent,
  automation: AutomationLevel,
  context: WorkflowContext = {},
): TaskStatus | undefined {
  return resolve(task.status, { automation, context, event });
}

/** Ereignisse, die im Zustand `status` bei Stufe `automation` erlaubt sind. */
export function allowedEvents(status: TaskStatus, automation: AutomationLevel): WorkflowEvent[] {
  return WORKFLOW_EVENTS.filter(
    // Für retry ist das Ergebnis vom Plan abhängig, erlaubt ist es in beiden Fällen.
    (event) => resolve(status, { automation, context: { hasApprovedPlan: false }, event }) !== undefined,
  );
}

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}
