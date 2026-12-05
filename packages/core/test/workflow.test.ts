import { describe, expect, it } from "vitest";
import type { AutomationLevel, TaskStatus } from "@factory/plugin-sdk";
import {
  AUTOMATION_LEVELS,
  InvalidTransitionError,
  TASK_STATUSES,
  WORKFLOW_EVENTS,
  allowedEvents,
  isTerminal,
  next,
  tryNext,
  type WorkflowEventType,
} from "../src/index.js";

/**
 * Erwartete Übergänge, unabhängig vom Code aus SPEC.md abgeschrieben.
 * Alles, was hier fehlt, muss verboten sein.
 */
const EXPECTED: Record<string, TaskStatus | Record<AutomationLevel, TaskStatus>> = {
  "new|triage": "triage",
  "triage|triaged": "planning",
  "triage|need-info": "waiting-for-info",
  "waiting-for-info|info-received": "planning",
  "planning|plan-ready": { suggest: "awaiting-approval", "semi-auto": "awaiting-approval", autopilot: "queued" },
  "awaiting-approval|plan-approved": "queued",
  "awaiting-approval|plan-rejected": "rejected",
  "rejected|replan": "planning",
  "queued|run-started": "running",
  "running|run-succeeded": "in-review",
  "running|run-failed": "failed",
  "in-review|merged": "done",
};

function expected(status: TaskStatus, event: WorkflowEventType, automation: AutomationLevel): TaskStatus | undefined {
  const e = EXPECTED[`${status}|${event}`];
  if (e === undefined) return undefined;
  return typeof e === "string" ? e : e[automation];
}

const allCombinations = TASK_STATUSES.flatMap((status) =>
  WORKFLOW_EVENTS.flatMap((event) => AUTOMATION_LEVELS.map((automation) => ({ status, event, automation }))),
);
const allowed = allCombinations.filter((c) => expected(c.status, c.event, c.automation) !== undefined);
const forbidden = allCombinations.filter((c) => expected(c.status, c.event, c.automation) === undefined);

describe("Workflow-Engine next()", () => {
  it("deckt alle Kombinationen ab", () => {
    expect(allowed.length + forbidden.length).toBe(TASK_STATUSES.length * WORKFLOW_EVENTS.length * 3);
    expect(allowed.length).toBe(Object.keys(EXPECTED).length * 3);
  });

  it.each(allowed)("erlaubt: $status --$event--> ($automation)", ({ status, event, automation }) => {
    const want = expected(status, event, automation);
    expect(next({ status }, { type: event }, automation)).toBe(want);
    expect(next({ status }, event, automation)).toBe(want);
    expect(tryNext({ status }, event, automation)).toBe(want);
  });

  it.each(forbidden)("verbietet: $status --$event-- ($automation)", ({ status, event, automation }) => {
    expect(() => next({ status }, { type: event }, automation)).toThrow(InvalidTransitionError);
    expect(tryNext({ status }, event, automation)).toBeUndefined();
  });

  it("Fehler nennt Zustand und Ereignis", () => {
    try {
      next({ status: "new" }, "merged", "suggest");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidTransitionError);
      expect(e).toMatchObject({ code: "invalid_transition", from: "new", event: "merged" });
    }
  });

  it("unbekannte Zustände und Ereignisse sind verboten", () => {
    expect(() => next({ status: "limbo" as TaskStatus }, "triage", "suggest")).toThrow(InvalidTransitionError);
    expect(() => next({ status: "new" }, "teleport" as WorkflowEventType, "suggest")).toThrow(InvalidTransitionError);
  });

  it("ist eine reine Funktion: die Aufgabe bleibt unverändert", () => {
    const task = Object.freeze({ status: "planning" as TaskStatus });
    expect(next(task, "plan-ready", "autopilot")).toBe("queued");
    expect(task.status).toBe("planning");
  });

  it("Hauptpfad mit Freigabe (suggest)", () => {
    const path: [WorkflowEventType, TaskStatus][] = [
      ["triage", "triage"],
      ["need-info", "waiting-for-info"],
      ["info-received", "planning"],
      ["plan-ready", "awaiting-approval"],
      ["plan-rejected", "rejected"],
      ["replan", "planning"],
      ["plan-ready", "awaiting-approval"],
      ["plan-approved", "queued"],
      ["run-started", "running"],
      ["run-succeeded", "in-review"],
      ["merged", "done"],
    ];
    let status: TaskStatus = "new";
    for (const [event, want] of path) {
      status = next({ status }, event, "suggest");
      expect(status).toBe(want);
    }
    expect(isTerminal(status)).toBe(true);
  });

  it("Autopilot überspringt awaiting-approval", () => {
    let status: TaskStatus = "new";
    for (const event of ["triage", "triaged", "plan-ready"] as const) status = next({ status }, event, "autopilot");
    expect(status).toBe("queued");
  });

  it("allowedEvents passt zur Tabelle; Endzustände erlauben nichts", () => {
    for (const status of TASK_STATUSES) {
      const want = WORKFLOW_EVENTS.filter((e) => expected(status, e, "suggest") !== undefined);
      expect(allowedEvents(status)).toEqual(want);
    }
    expect(allowedEvents("done")).toEqual([]);
    expect(allowedEvents("failed")).toEqual([]);
    expect(isTerminal("rejected")).toBe(false);
  });
});
