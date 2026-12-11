import { describe, expect, it } from "vitest";
import type { AutomationLevel, TaskStatus, WorkflowEvent } from "@quine/plugin-sdk";
import {
  AUTOMATION_LEVELS,
  InvalidTransitionError,
  MissingWorkflowContextError,
  TASK_STATUSES,
  WORKFLOW_EVENTS,
  allowedEvents,
  isTerminal,
  next,
  tryNext,
} from "../src/index.js";

type Cond = "always" | "not-autopilot" | "autopilot" | "suggest" | "semi-auto" | "approved-plan" | "no-approved-plan";

/**
 * Tabelle „Zustandsübergänge (verbindlich)“ aus docs/decisions/0001-runde-1.md,
 * Zeile für Zeile abgeschrieben. Alles, was hier nicht steht, ist verboten.
 */
const NOT_FINAL = TASK_STATUSES.filter((s) => s !== "done" && s !== "cancelled");
const TABLE: [from: TaskStatus | TaskStatus[], event: WorkflowEvent, to: TaskStatus, cond: Cond][] = [
  ["new", "triage", "triage", "always"],
  ["triage", "need-info", "waiting-for-info", "always"],
  ["waiting-for-info", "info-received", "triage", "always"],
  ["planning", "need-info", "waiting-for-info", "always"],
  ["triage", "triaged", "planning", "always"],
  ["planning", "plan-ready", "awaiting-approval", "not-autopilot"],
  ["planning", "plan-ready", "queued", "autopilot"],
  ["awaiting-approval", "plan-approved", "approved", "suggest"],
  ["awaiting-approval", "plan-approved", "queued", "semi-auto"],
  ["awaiting-approval", "plan-approved", "queued", "autopilot"],
  ["approved", "start-requested", "queued", "always"],
  ["awaiting-approval", "plan-rejected", "rejected", "always"],
  ["rejected", "replan", "planning", "always"],
  [["awaiting-approval", "approved", "queued"], "replan", "planning", "always"],
  ["queued", "run-started", "running", "always"],
  ["running", "run-paused", "queued", "always"],
  ["running", "run-succeeded", "in-review", "always"],
  ["running", "run-failed", "failed", "always"],
  [["triage", "planning"], "step-failed", "failed", "always"],
  ["failed", "merged", "done", "always"],
  ["failed", "retry", "queued", "approved-plan"],
  ["failed", "retry", "planning", "no-approved-plan"],
  ["in-review", "changes-requested", "planning", "not-autopilot"],
  ["in-review", "changes-requested", "queued", "autopilot"],
  ["in-review", "checks-failed", "queued", "always"],
  ["in-review", "fix-requested", "queued", "always"],
  ["planning", "merged", "done", "always"],
  ["planning", "pr-closed", "cancelled", "always"],
  ["awaiting-approval", "merged", "done", "always"],
  ["awaiting-approval", "pr-closed", "cancelled", "always"],
  ["approved", "merged", "done", "always"],
  ["approved", "pr-closed", "cancelled", "always"],
  ["queued", "merged", "done", "always"],
  ["queued", "pr-closed", "cancelled", "always"],
  ["running", "merged", "done", "always"],
  ["running", "pr-closed", "cancelled", "always"],
  ["in-review", "merged", "done", "always"],
  ["in-review", "pr-closed", "cancelled", "always"],
  ["cancelled", "retry", "planning", "always"],
  [NOT_FINAL, "cancel", "cancelled", "always"],
];

interface Case {
  status: TaskStatus;
  event: WorkflowEvent;
  automation: AutomationLevel;
  hasApprovedPlan: boolean;
}

function matches(cond: Cond, c: Case): boolean {
  switch (cond) {
    case "always":
      return true;
    case "not-autopilot":
      return c.automation !== "autopilot";
    case "autopilot":
    case "suggest":
    case "semi-auto":
      return c.automation === cond;
    case "approved-plan":
      return c.hasApprovedPlan;
    case "no-approved-plan":
      return !c.hasApprovedPlan;
  }
}

function expected(c: Case): TaskStatus | undefined {
  for (const [from, event, to, cond] of TABLE) {
    const froms = Array.isArray(from) ? from : [from];
    if (froms.includes(c.status) && event === c.event && matches(cond, c)) return to;
  }
  return undefined;
}

const all: Case[] = TASK_STATUSES.flatMap((status) =>
  WORKFLOW_EVENTS.flatMap((event) =>
    AUTOMATION_LEVELS.flatMap((automation) =>
      [false, true].map((hasApprovedPlan) => ({ status, event, automation, hasApprovedPlan })),
    ),
  ),
);
const allowed = all.filter((c) => expected(c) !== undefined);
const forbidden = all.filter((c) => expected(c) === undefined);

/** Jede Tabellenzeile einzeln, mit allen Stufen/Planlagen, für die ihre Bedingung gilt. */
const rows = TABLE.flatMap(([from, event, to, cond]) =>
  (Array.isArray(from) ? from : [from]).map((status) => ({ status, event, to, cond })),
);

describe("Workflow-Engine next() nach Entscheidung 0001", () => {
  it("die Tabelle ist eindeutig: keine Kombination trifft zwei Zeilen", () => {
    for (const c of all) {
      const hits = TABLE.filter(
        ([from, event, , cond]) =>
          (Array.isArray(from) ? from : [from]).includes(c.status) && event === c.event && matches(cond, c),
      );
      expect(hits.length).toBeLessThanOrEqual(1);
    }
  });

  it.each(rows)("Zeile: $status --$event--> $to [$cond]", ({ status, event, to, cond }) => {
    const cases = all.filter((c) => c.status === status && c.event === event && matches(cond, c));
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      expect(next({ status }, event, c.automation, { hasApprovedPlan: c.hasApprovedPlan })).toBe(to);
    }
  });

  it.each(allowed)(
    "erlaubt: $status --$event--> ($automation, Plan freigegeben: $hasApprovedPlan)",
    ({ status, event, automation, hasApprovedPlan }) => {
      const want = expected({ status, event, automation, hasApprovedPlan });
      expect(next({ status }, event, automation, { hasApprovedPlan })).toBe(want);
      expect(tryNext({ status }, event, automation, { hasApprovedPlan })).toBe(want);
    },
  );

  it.each(forbidden)(
    "verbietet: $status --$event-- ($automation, Plan freigegeben: $hasApprovedPlan)",
    ({ status, event, automation, hasApprovedPlan }) => {
      expect(() => next({ status }, event, automation, { hasApprovedPlan })).toThrow(InvalidTransitionError);
      expect(tryNext({ status }, event, automation, { hasApprovedPlan })).toBeUndefined();
    },
  );

  it("replan ersetzt einen noch nicht gebauten Plan; ab running gibt es kein replan", () => {
    for (const status of ["awaiting-approval", "approved", "queued"] as const) expect(next({ status }, "replan", "semi-auto")).toBe("planning");
    for (const status of ["running", "in-review", "done", "failed", "cancelled"] as const) expect(tryNext({ status }, "replan", "autopilot")).toBeUndefined();
  });

  it("Rückfrage (Entscheidung 0034): planning → waiting-for-info → planning, wenn die Aufgabe aus der Planung kam", () => {
    expect(next({ status: "planning" }, "need-info", "semi-auto")).toBe("waiting-for-info");
    expect(next({ status: "waiting-for-info" }, "info-received", "semi-auto", { resumeFrom: "planning" })).toBe("planning");
  });

  it("Weg aus der Triage bleibt; fehlender oder triage-Merker führt nach triage", () => {
    expect(next({ status: "waiting-for-info" }, "info-received", "suggest", { resumeFrom: "triage" })).toBe("triage");
    expect(next({ status: "waiting-for-info" }, "info-received", "suggest", {})).toBe("triage");
    expect(next({ status: "waiting-for-info" }, "info-received", "suggest")).toBe("triage");
  });

  it("in waiting-for-info: cancel erlaubt, replan nicht, kein Start- oder Laufereignis", () => {
    expect(next({ status: "waiting-for-info" }, "cancel", "autopilot")).toBe("cancelled");
    for (const event of ["replan", "run-started", "start-requested", "plan-ready", "plan-approved"] as const) {
      expect(tryNext({ status: "waiting-for-info" }, event, "autopilot")).toBeUndefined();
    }
    expect(allowedEvents("waiting-for-info", "autopilot").sort()).toEqual(["cancel", "info-received"]);
  });

  it("Freigabe nach Umstellung auf autopilot läuft wie semi-auto weiter (Entscheidung 0002)", () => {
    expect(next({ status: "awaiting-approval" }, "plan-approved", "autopilot")).toBe("queued");
  });

  it("retry braucht die Angabe, ob ein freigegebener Plan existiert", () => {
    expect(() => next({ status: "failed" }, "retry", "suggest")).toThrow(MissingWorkflowContextError);
    expect(() => next({ status: "failed" }, "retry", "suggest", {})).toThrow(/hasApprovedPlan/);
    // Andere Ereignisse brauchen sie nicht.
    expect(next({ status: "new" }, "triage", "suggest")).toBe("triage");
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
    expect(() => next({ status: "limbo" as TaskStatus }, "cancel", "suggest")).toThrow(InvalidTransitionError);
    expect(() => next({ status: "new" }, "teleport" as WorkflowEvent, "suggest")).toThrow(InvalidTransitionError);
  });

  it("ist eine reine Funktion: die Aufgabe bleibt unverändert", () => {
    const task = Object.freeze({ status: "planning" as TaskStatus });
    expect(next(task, "plan-ready", "autopilot")).toBe("queued");
    expect(task.status).toBe("planning");
  });

  it("Ablauf suggest mit Rückfrage, Ablehnung, manuellem Start, Limit-Pause und Review-Schleife", () => {
    const path: [WorkflowEvent, TaskStatus][] = [
      ["triage", "triage"],
      ["need-info", "waiting-for-info"],
      ["info-received", "triage"],
      ["triaged", "planning"],
      ["plan-ready", "awaiting-approval"],
      ["plan-rejected", "rejected"],
      ["replan", "planning"],
      ["plan-ready", "awaiting-approval"],
      ["plan-approved", "approved"],
      ["start-requested", "queued"],
      ["run-started", "running"],
      ["run-paused", "queued"],
      ["run-started", "running"],
      ["run-succeeded", "in-review"],
      ["changes-requested", "planning"],
      ["plan-ready", "awaiting-approval"],
      ["plan-approved", "approved"],
      ["start-requested", "queued"],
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

  it("autopilot überspringt Freigabe und Neuplanung nach Review", () => {
    let status: TaskStatus = "new";
    for (const event of ["triage", "triaged", "plan-ready"] as const) status = next({ status }, event, "autopilot");
    expect(status).toBe("queued");
    expect(next({ status: "in-review" }, "changes-requested", "autopilot")).toBe("queued");
  });

  it("failed und cancelled sind kein Endzustand, done schon", () => {
    expect(isTerminal("failed")).toBe(false);
    expect(isTerminal("rejected")).toBe(false);
    expect(isTerminal("done")).toBe(true);
    expect(isTerminal("cancelled")).toBe(false);
    for (const automation of AUTOMATION_LEVELS) {
      expect(allowedEvents("done", automation)).toEqual([]);
      expect(allowedEvents("cancelled", automation)).toEqual(["retry"]);
      expect(allowedEvents("failed", automation)).toEqual(["retry", "merged", "cancel"]);
    }
  });

  it("failed + pr-closed bleibt verboten (nur merged führt aus failed zu done)", () => {
    for (const automation of AUTOMATION_LEVELS) expect(tryNext({ status: "failed" }, "pr-closed", automation)).toBeUndefined();
  });

  it("retry aus cancelled geht immer nach planning, mit und ohne freigegebenen Plan", () => {
    for (const automation of AUTOMATION_LEVELS) {
      expect(next({ status: "cancelled" }, "retry", automation, { hasApprovedPlan: true })).toBe("planning");
      expect(next({ status: "cancelled" }, "retry", automation, { hasApprovedPlan: false })).toBe("planning");
      expect(next({ status: "cancelled" }, "retry", automation)).toBe("planning");
      expect(tryNext({ status: "cancelled" }, "cancel", automation)).toBeUndefined();
    }
  });

  it("allowedEvents passt zur Tabelle", () => {
    for (const status of TASK_STATUSES) {
      for (const automation of AUTOMATION_LEVELS) {
        const want = WORKFLOW_EVENTS.filter(
          (event) => expected({ status, event, automation, hasApprovedPlan: false }) !== undefined,
        );
        expect(allowedEvents(status, automation)).toEqual(want);
      }
    }
  });
});
