import type { AutomationLevel, Task, TaskStatus } from "@factory/plugin-sdk";
import { InvalidTransitionError } from "./errors.js";

/**
 * Ereignisse, die den Zustand einer Aufgabe ändern.
 *
 * Zustandsdiagramm (SPEC.md):
 * new → triage → (waiting-for-info) → planning → awaiting-approval → queued → running → in-review → done
 */
export const WORKFLOW_EVENTS = [
  "triage", //            new → triage
  "need-info", //         triage → waiting-for-info
  "info-received", //     waiting-for-info → planning
  "triaged", //           triage → planning
  "plan-ready", //        planning → awaiting-approval (autopilot: → queued)
  "plan-approved", //     awaiting-approval → queued
  "plan-rejected", //     awaiting-approval → rejected
  "replan", //            rejected → planning
  "run-started", //       queued → running
  "run-succeeded", //     running → in-review
  "run-failed", //        running → failed
  "merged", //            in-review → done
] as const;

export type WorkflowEventType = (typeof WORKFLOW_EVENTS)[number];
export interface WorkflowEvent {
  type: WorkflowEventType;
}

export const TASK_STATUSES = [
  "new",
  "triage",
  "waiting-for-info",
  "planning",
  "awaiting-approval",
  "queued",
  "running",
  "in-review",
  "done",
  "rejected",
  "failed",
] as const satisfies readonly TaskStatus[];

type MissingStatus = Exclude<TaskStatus, (typeof TASK_STATUSES)[number]>;
const allStatusesListed: MissingStatus extends never ? true : false = true;
void allStatusesListed;

export const AUTOMATION_LEVELS = ["suggest", "semi-auto", "autopilot"] as const satisfies readonly AutomationLevel[];

/** Endzustände: kein Ereignis führt hinaus. */
export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["done", "failed"]);

type Target = TaskStatus | ((automation: AutomationLevel) => TaskStatus);

const TRANSITIONS: Readonly<Record<TaskStatus, Partial<Record<WorkflowEventType, Target>>>> = {
  new: { triage: "triage" },
  triage: { triaged: "planning", "need-info": "waiting-for-info" },
  "waiting-for-info": { "info-received": "planning" },
  planning: {
    "plan-ready": (automation) => (automation === "autopilot" ? "queued" : "awaiting-approval"),
  },
  "awaiting-approval": { "plan-approved": "queued", "plan-rejected": "rejected" },
  rejected: { replan: "planning" },
  queued: { "run-started": "running" },
  running: { "run-succeeded": "in-review", "run-failed": "failed" },
  "in-review": { merged: "done" },
  done: {},
  failed: {},
};

function eventType(event: WorkflowEvent | WorkflowEventType): WorkflowEventType {
  return typeof event === "string" ? event : event.type;
}

/**
 * Reine Zustandsfunktion: nächster Status einer Aufgabe nach einem Ereignis.
 * Wirft `InvalidTransitionError`, wenn das Ereignis im aktuellen Zustand nicht erlaubt ist.
 */
export function next(
  task: Pick<Task, "status">,
  event: WorkflowEvent | WorkflowEventType,
  automation: AutomationLevel,
): TaskStatus {
  const type = eventType(event);
  const target = TRANSITIONS[task.status]?.[type];
  if (target === undefined) {
    throw new InvalidTransitionError(task.status, type);
  }
  return typeof target === "function" ? target(automation) : target;
}

/** Wie `next`, aber ohne Ausnahme: `undefined`, wenn der Übergang verboten ist. */
export function tryNext(
  task: Pick<Task, "status">,
  event: WorkflowEvent | WorkflowEventType,
  automation: AutomationLevel,
): TaskStatus | undefined {
  const target = TRANSITIONS[task.status]?.[eventType(event)];
  if (target === undefined) return undefined;
  return typeof target === "function" ? target(automation) : target;
}

/** Ereignisse, die im Zustand `status` erlaubt sind. */
export function allowedEvents(status: TaskStatus): WorkflowEventType[] {
  return WORKFLOW_EVENTS.filter((e) => TRANSITIONS[status]?.[e] !== undefined);
}

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}
