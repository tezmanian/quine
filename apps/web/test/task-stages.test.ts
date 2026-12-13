import { describe, expect, it } from "vitest";
import type { Plan, Run } from "@quine/plugin-sdk";
import type { PlanReviewView } from "@/lib/types";
import { TASK_STATUSES } from "@/lib/status";
import { tDe } from "./helpers/i18n";
import { buildStageGraph, type StageInput } from "@/lib/task-stages";

const run = (id: string, phase: Run["phase"], status: Run["status"] = "succeeded", agent = "a"): Run => ({ id, taskId: "t", phase, agent, status, startedAt: `2026-12-11T10:00:${id.padStart(2, "0")}Z` });
const graph = (o: Partial<StageInput>) => buildStageGraph({ taskId: "t", status: "new", sourceKind: "tracker", runs: [], plans: [], ...o }, tDe);
const states = (o: Partial<StageInput>) => graph(o).map((s) => s.state);
const review = (o: Partial<PlanReviewView>): PlanReviewView => ({ planId: "p", status: "done", round: 1, maxRounds: 3, critics: 2, threshold: 7, humanReasons: [], reviews: [], ...o });

describe("Stufen-Diagramm", () => {
  it("hat für alle Zustände neun Stufen mit Text", () => {
    for (const status of TASK_STATUSES) {
      const g = graph({ status });
      expect(g.map((s) => s.label)).toEqual(["Annahme", "Rückfrage", "Plan", "Prüfer", "Freigabe", "Bau", "CI", "Review", "Merge"]);
      expect(g.every((s) => s.text !== "")).toBe(true);
    }
  });

  it("leitet Zustände aus dem Status ab, Stufen ohne Bezug sind übersprungen", () => {
    expect(states({ status: "new" })).toEqual(["running", "skipped", "open", "skipped", "open", "open", "open", "open", "open"]);
    expect(states({ status: "waiting-for-info", clarification: { open: true, history: [], maxRounds: 3, unverified: 0, canAnswer: true } })[1]).toBe("waiting-human");
    expect(states({ status: "planning", sourceKind: "chat" }).slice(0, 3)).toEqual(["skipped", "skipped", "running"]);
    expect(states({ status: "awaiting-approval", planReview: review({}) })).toEqual(["ok", "skipped", "ok", "ok", "waiting-human", "open", "open", "open", "open"]);
    expect(states({ status: "running" })[5]).toBe("running");
    expect(states({ status: "in-review", pullRequest: { number: 1, url: "u", ci: "passed" } }).slice(5)).toEqual(["ok", "ok", "ok", "waiting-human"]);
    expect(states({ status: "done" })).toEqual(["ok", "skipped", "ok", "skipped", "ok", "ok", "ok", "skipped", "ok"]);
  });

  it("markiert die Endstufe bei failed/cancelled/rejected als Fehler", () => {
    expect(states({ status: "rejected" })[4]).toBe("failed");
    expect(states({ status: "failed", runs: [run("1", "build", "failed")] })[5]).toBe("failed");
    expect(states({ status: "cancelled", runs: [run("1", "check", "cancelled")] })[6]).toBe("failed");
    expect(graph({ status: "failed" }).filter((s) => s.current).map((s) => s.key)).toEqual(["plan"]);
  });

  it("zeigt parallele Prüfer der aktuellen Runde und den Zähler der Überarbeitungen", () => {
    const e = (round: number, critic: number, score?: number) => ({ round, critic, score, findings: [], requiresHuman: false, at: "x" });
    const g = graph({ status: "planning", planReview: review({ status: "revising", round: 2, reviews: [e(1, 1, 3), e(2, 1, 9), e(2, 2, 4)] }) });
    const critics = g.find((s) => s.key === "critics");
    expect(critics?.loops).toEqual({ count: 1, text: "1×" });
    expect(critics?.children?.map((c) => [c.label, c.state])).toEqual([["Prüfer 1", "ok"], ["Prüfer 2", "failed"]]);
  });

  it("zählt CI-Reparaturen und Review-Nachbesserungen und bildet parallele Reviewer", () => {
    const runs = [run("1", "check"), run("2", "check"), run("3", "check"), run("4", "review", "succeeded", "x"), run("5", "review", "running", "y")];
    const g = graph({ status: "in-review", runs, pullRequest: { number: 4, url: "u", ci: "running" } });
    expect(g.find((s) => s.key === "ci")?.loops?.count).toBe(2);
    expect(g.find((s) => s.key === "review")?.loops).toBeUndefined();
    expect(g.find((s) => s.key === "review")?.children?.map((c) => [c.state, c.href])).toEqual([["ok", "/tasks/t#run-4"], ["running", "/tasks/t#run-5"]]);
    expect(g.find((s) => s.key === "ci")?.href).toBe("/tasks/t#run-3");
  });

  it("zeigt den Pull Request als Unterknoten der Stufe Merge, ohne PR keinen", () => {
    const merge = graph({ status: "in-review", pullRequest: { number: 7, url: "https://x/7", ci: "passed" } }).at(-1);
    expect(merge?.children).toEqual([{ key: "pr", label: "Pull Request #7", state: "ok", text: "OK", href: "https://x/7" }]);
    expect(graph({ status: "running" }).at(-1)?.children).toBeUndefined();
  });

  it("zeigt die PR-Gruppe als Unterknoten je Repo und bevorzugt sie vor dem Einzel-PR", () => {
    const merge = graph({
      status: "in-review",
      pullRequest: { number: 7, url: "https://x/7", ci: "passed" },
      prGroup: [
        { repo: "api", number: 7, url: "https://x/7", ci: "passed" },
        { repo: "web", number: 3, url: "https://y/3", ci: "failed" },
        { repo: "docs", number: 9, url: "https://z/9", merged: true },
      ],
    }).at(-1);
    expect(merge?.children?.map((c) => [c.key, c.state, c.href])).toEqual([
      ["pr-1", "ok", "https://x/7"],
      ["pr-2", "failed", "https://y/3"],
      ["pr-3", "ok", "https://z/9"],
    ]);
    expect(merge?.children?.[1]?.label).toContain("web");
  });

  it("Unterknoten je Repo in der Reihenfolge des Merges mit Status aus CI, Review und Merge (unbekannt bleibt offen)", () => {
    const merge = graph({
      status: "in-review",
      prGroup: [
        { repo: "api", number: 7, url: "https://x/7", mergeOrder: 1, ci: "passed", review: "pending" },
        { repo: "web", number: 3, url: "https://y/3", mergeOrder: 0, main: true, ci: "passed", review: "done" },
        { repo: "docs", number: 9, url: "https://z/9", mergeOrder: 2 },
      ],
    }).at(-1);
    expect(merge?.children?.map((c) => [c.label.split(":")[0], c.state])).toEqual([["web", "ok"], ["api", "open"], ["docs", "open"]]);
    expect(merge?.children?.[0]?.text).toContain("CI: Grün");
    expect(merge?.children?.[0]?.text).toContain("Review: Geprüft");
    expect(merge?.children?.[2]?.text).toContain("CI: Unbekannt");
  });
});
