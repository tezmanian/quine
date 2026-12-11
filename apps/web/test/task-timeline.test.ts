import { describe, expect, it } from "vitest";
import type { Plan, Run } from "@quine/plugin-sdk";
import { tDe, tEn } from "./helpers/i18n";
import { buildTimeline, planTimes } from "@/lib/task-timeline";
import type { RunReview } from "@/lib/types";

const task = { createdAt: "2026-01-01T09:00:00Z", createdBy: "system" };
const run = (id: string, phase: Run["phase"], extra: Partial<Run> = {}): Run => ({ id, taskId: "t", phase, agent: "a", status: "succeeded", ...extra });
const plan = (id: string, approval?: Plan["approval"]): Plan => ({ id, taskId: "t", summary: "s", steps: [], files: [], tests: [], risks: [], evidenceIds: [], author: { agent: "a" }, ...(approval ? { approval } : {}) });

describe("Verlauf", () => {
  it("beginnt mit der Aufgabe und sortiert nach Zeit", () => {
    const runs = [run("r2", "build", { startedAt: "2026-01-01T11:00:00Z", finishedAt: "2026-01-01T12:00:00Z", pullRequest: { number: 3, url: "u" } }), run("r1", "plan", { startedAt: "2026-01-01T09:10:00Z", finishedAt: "2026-01-01T09:20:00Z" })];
    const plans = [plan("p1", { by: "alice", at: "2026-01-01T10:00:00Z", decision: "approved", comment: "los" })];
    const texts = buildTimeline(tDe, task, runs, plans, [], [{ id: "alice", displayName: "Alice" }]).map((e) => e.text);
    expect(texts).toEqual([
      "Aufgabe angelegt von system",
      "Lauf Planung gestartet",
      "Lauf Planung beendet",
      "Plan 1 geschrieben",
      "Plan 1 freigegeben von Alice: los",
      "Lauf Umsetzung gestartet",
      "Lauf Umsetzung beendet",
      "Pull Request #3 geöffnet",
    ]);
  });

  it("hängt Modell, Tokens und API-Preis (Schätzung) an den Eintrag „beendet“", () => {
    const r = { ...run("r", "build", { startedAt: "2026-01-01T11:00:00Z", finishedAt: "2026-01-01T12:00:00Z" }), usage: { stage: "build", at: "x", tokens: 12345, costUsd: 0.42, models: [{ model: "claude-x" }] } };
    const end = buildTimeline(tDe, task, [r], [], [], []).find((e) => e.text === "Lauf Umsetzung beendet");
    expect(end?.detail).toBe("claude-x · 12.345 Tokens · API-Preis (Schätzung) ≈ 0,42\u00a0$");
    const en = buildTimeline(tEn, task, [{ ...r, usage: { ...r.usage, costUsd: 0.001 } }], [], [], [], undefined, "en").find((e) => e.detail !== undefined);
    expect(en?.detail).toBe("claude-x · 12,345 tokens · API price (estimate) ≈ < $0.01");
    expect(buildTimeline(tDe, task, [run("r", "build", { finishedAt: "2026-01-01T12:00:00Z" })], [], [], []).every((e) => e.detail === undefined)).toBe(true);
  });

  it("zeigt Ablehnung rot und Fehlschlag", () => {
    const entries = buildTimeline(tDe, task, [run("r", "build", { status: "failed", finishedAt: "2026-01-01T10:00:00Z" })], [plan("p", { by: "x", at: "2026-01-01T09:30:00Z", decision: "rejected", comment: "nein" })], [], []);
    expect(entries.find((e) => e.text.startsWith("Plan 1 abgelehnt"))?.color).toBe("#B91C1C");
    expect(entries.some((e) => e.text === "Lauf Umsetzung fehlgeschlagen")).toBe(true);
  });

  it("nimmt das Review-Ergebnis auf", () => {
    const review: RunReview = { runId: "r", taskId: "t", commit: "c", at: "2026-01-01T13:00:00Z", findings: [], notice: null };
    expect(buildTimeline(tDe, task, [], [], [review], []).at(-1)?.text).toBe("Review-Agent: Keine Befunde.");
  });

  it("zeigt die Nachbesserung nach dem Review-Agent mit Runde (Entscheidung 0027, C)", () => {
    const review: RunReview = { runId: "r", taskId: "t", commit: "c", at: "2026-01-01T13:00:00Z", findings: [], notice: null, fix: { round: 1, of: 2 } };
    const texts = buildTimeline(tDe, task, [], [], [review], []).map((e) => e.text);
    expect(texts.at(-1)).toBe("Nachbesserung nach Review-Agent (Runde 1 von 2)");
    expect(texts.at(-2)).toBe("Review-Agent: Keine Befunde.");
  });

  it("Plan ohne plan-Lauf hat keine Zeit und keinen Eintrag", () => {
    expect(planTimes([plan("p")], []).size).toBe(0);
    expect(buildTimeline(tDe, task, [], [plan("p")], [], [])).toHaveLength(1);
  });

  it("ordnet Pläne den plan-Läufen in Reihenfolge zu", () => {
    const runs = [run("a", "plan", { startedAt: "2026-01-01T01:00:00Z", finishedAt: "2026-01-01T01:05:00Z" }), run("b", "plan", { startedAt: "2026-01-01T02:00:00Z", finishedAt: "2026-01-01T02:05:00Z" })];
    const times = planTimes([plan("p1"), plan("p2")], runs);
    expect(times.get("p1")).toBe("2026-01-01T01:05:00Z");
    expect(times.get("p2")).toBe("2026-01-01T02:05:00Z");
  });

  it("zeigt Hinweise zu nicht angewendeten Labels zwischen den übrigen Einträgen", () => {
    const runs = [run("r1", "plan", { startedAt: "2026-01-01T09:10:00Z", finishedAt: "2026-01-01T09:20:00Z" }), run("r2", "build", { startedAt: "2026-01-01T12:00:00Z" })];
    const texts = buildTimeline(tDe, { ...task, notices: [{ at: "2026-01-01T10:00:00Z", text: "alice ist nicht berechtigt" }] }, runs, [], [], []).map((e) => e.text);
    expect(texts).toEqual(["Aufgabe angelegt von system", "Lauf Planung gestartet", "Lauf Planung beendet", "Label im Ticket ohne Wirkung: alice ist nicht berechtigt", "Lauf Umsetzung gestartet"]);
  });
});
