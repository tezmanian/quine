import { describe, expect, it } from "vitest";
import { buildPrompt, checksFixPrompt, conflictPrompt, feedbackPrompt, fixPrompt, guardsOrder, planPrompt, reviewAgentFixPrompt, reviewPrompt } from "../src/prompts.js";

const SHA = "a".repeat(40);
const task = { title: "T", body: "B" };
const MARK = "pnpm test:guards";
const ci = { kind: "ci" as const, attempt: 1, headSha: SHA, failures: [] };
const conflict = { kind: "conflict" as const, attempt: 1, headSha: SHA, base: "main" };
const feedback = { kind: "feedback" as const, attempt: 1, headSha: SHA, text: "bitte", refs: [] };
const agent = { kind: "review-agent" as const, attempt: 1, headSha: SHA, text: "Befund", round: 1, rounds: 1 };

describe("Wächter-Tests im Prompt", () => {
  it("build, fix, feedback, review-agent-fix und checks-fix verlangen den Lauf vor dem Commit, nur falls das Skript existiert", () => {
    const texts = [
      buildPrompt(task, [], false, undefined, "2026-01-01", "agent", "ok"),
      fixPrompt(task, [], ci, false, "n", "agent", "ok"),
      feedbackPrompt(task, [], feedback, false, "n", "agent", "ok"),
      reviewAgentFixPrompt(task, [], agent, false, "n", "agent", "ok"),
      checksFixPrompt(task, [], "out", 1, 2, "n", undefined, "ok"),
    ];
    for (const t of texts) {
      expect(t).toContain(MARK);
      expect(t).toContain("defines the script `test:guards`");
      expect(t).toContain("in the foreground");
      expect(t).toContain("final summary");
      expect(t).not.toContain("typecheck` for each affected package");
    }
  });

  it("Konfliktlauf: Lauf vor Abschluss plus Typecheck der betroffenen Pakete", () => {
    const t = conflictPrompt(task, [], conflict, ["a.ts"], "n", "agent", "ok");
    expect(t).toContain(MARK);
    expect(t).toContain("pnpm --filter <package> typecheck");
  });

  it("entfällt bei checks.mode off, ohne Vorbereitung und bei fehlgeschlagener Vorbereitung", () => {
    for (const [mode, setup] of [["off", "ok"], ["agent", "none"], ["agent", { failed: "x" }]] as const) {
      expect(guardsOrder(mode, setup)).toBe("");
      expect(fixPrompt(task, [], ci, false, "n", mode, setup)).not.toContain(MARK);
      expect(feedbackPrompt(task, [], feedback, false, "n", mode, setup)).not.toContain(MARK);
      expect(conflictPrompt(task, [], conflict, ["a.ts"], "n", mode, setup)).not.toContain(MARK);
    }
    expect(checksFixPrompt(task, [], "out", 1, 2, "n")).not.toContain(MARK);
  });

  it("Plan- und Review-Prompts enthalten ihn nie", () => {
    expect(planPrompt(task, [], "ok")).not.toContain(MARK);
    expect(reviewPrompt(task, [], { base: "main", headSha: SHA }, "ok", "n")).not.toContain(MARK);
  });
});
