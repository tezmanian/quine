import { describe, expect, it } from "vitest";
import type { Plan, Run, TaskStatus } from "@quine/plugin-sdk";
import { TASK_STATUSES } from "@/lib/status";
import { tDe, tEn } from "./helpers/i18n";
import { buildSteps, taskRef } from "@/lib/task-steps";

const ALL = [...TASK_STATUSES];
const run = (phase: Run["phase"], startedAt: string): Run => ({ id: phase + startedAt, taskId: "t", phase, agent: "a", status: "failed", startedAt });
const states = (status: string, runs: Run[] = [], plans: Plan[] = []) => buildSteps({ status, sourceKind: "chat", runs, plans }, tDe).map((s) => s.state);

describe("Schrittleiste", () => {
  it("hat für alle 13 Zustände sechs Stufen mit Text", () => {
    expect(ALL).toHaveLength(13);
    for (const status of ALL) {
      const steps = buildSteps({ status, sourceKind: "tracker", runs: [], plans: [] }, tDe);
      expect(steps.map((s) => s.label)).toEqual(["Ticket", "Planung", "Freigabe", "Bau", "Prüfung", "Erledigt"]);
      expect(steps.every((s) => s.text !== "")).toBe(true);
    }
  });

  it("markiert erledigt, aktuell, offen", () => {
    expect(states("new")).toEqual(["current", "todo", "todo", "todo", "todo", "todo"]);
    expect(states("planning")).toEqual(["done", "current", "todo", "todo", "todo", "todo"]);
    expect(states("awaiting-approval")).toEqual(["done", "done", "current", "todo", "todo", "todo"]);
    expect(states("running")).toEqual(["done", "done", "done", "current", "todo", "todo"]);
    expect(states("approved")).toEqual(["done", "done", "done", "current", "todo", "todo"]);
    expect(states("in-review")).toEqual(["done", "done", "done", "done", "current", "todo"]);
    expect(states("done")).toEqual(["done", "done", "done", "done", "done", "done"]);
  });

  it("nur die aktuelle Stufe trägt den Zustand current", () => {
    for (const status of ALL) expect(states(status).filter((s) => s === "current").length).toBeLessThanOrEqual(1);
  });

  it("rejected endet bei der Freigabe", () => {
    const steps = buildSteps({ status: "rejected", sourceKind: "chat", runs: [], plans: [] }, tDe);
    expect(steps[2]).toMatchObject({ state: "failed", text: "Abgelehnt" });
    expect(steps.map((s) => s.state)).toEqual(["done", "done", "failed", "todo", "todo", "todo"]);
  });

  it("failed und cancelled enden an der Phase des letzten Laufs", () => {
    expect(buildSteps({ status: "failed", sourceKind: "chat", runs: [run("plan", "2026-01-01T10:00:00Z"), run("build", "2026-01-01T11:00:00Z")], plans: [] }, tDe)[3]).toMatchObject({ state: "failed", text: "Fehlgeschlagen" });
    expect(buildSteps({ status: "cancelled", sourceKind: "chat", runs: [run("check", "2026-01-01T10:00:00Z")], plans: [] }, tDe)[4]).toMatchObject({ state: "failed", text: "Abgebrochen" });
    expect(states("failed", [run("plan", "2026-01-01T10:00:00Z")])[1]).toBe("failed");
  });

  it("ohne Lauf endet failed bei der Planung", () => {
    expect(states("failed")).toEqual(["done", "failed", "todo", "todo", "todo", "todo"]);
  });

  it("nennt die erste Stufe nach der Herkunft", () => {
    expect(buildSteps({ status: "new", sourceKind: "chat", runs: [], plans: [] }, tDe)[0]?.label).toBe("Chat");
    expect(buildSteps({ status: "new", sourceKind: "tracker", runs: [], plans: [] }, tDe)[0]?.label).toBe("Ticket");
  });

  it("englische Texte", () => {
    expect(buildSteps({ status: "rejected", sourceKind: "tracker", runs: [], plans: [] }, tEn).map((x) => x.label + ":" + x.text)).toEqual(["Ticket:Done", "Planning:Done", "Approval:Rejected", "Build:Open", "Review:Open", "Done:Open"]);
  });

  it("Nummer: Ticketzahl oder Kurz-ID", () => {
    expect(taskRef({ id: "abcdef12-0000", source: { kind: "tracker", externalId: "acme/x#80" } })).toEqual({ text: "#80", ticket: true });
    expect(taskRef({ id: "abcdef12-0000", source: { kind: "chat" } })).toEqual({ text: "#abcdef12", ticket: false });
  });
});
