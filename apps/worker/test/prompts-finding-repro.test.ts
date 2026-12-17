import { describe, expect, it } from "vitest";
import { FINDING_REPRO_SUMMARY, FIX_COMMIT_MARK, buildPrompt, checksFixPrompt, conflictPrompt, feedbackPrompt, findingRepro, fixPrompt, planPrompt, reviewAgentFixPrompt, reviewPrompt } from "../src/prompts.js";

const SHA = "a".repeat(40);
const task = { title: "T", body: "B" };
const MARK = "is RED before the fix";
const ci = { kind: "ci" as const, attempt: 1, headSha: SHA, failures: [] };
const conflict = { kind: "conflict" as const, attempt: 1, headSha: SHA, base: "main" };
const feedback = { kind: "feedback" as const, attempt: 1, headSha: SHA, text: "bitte", refs: [] };
const agent = { kind: "review-agent" as const, attempt: 1, headSha: SHA, text: "Befund", round: 1, rounds: 2 };

describe("Baustein „Befund erst per Test nachstellen“", () => {
  it("steckt in reviewAgentFixPrompt mit den vier Schritten, Commit-Nachricht und Zusammenfassung", () => {
    const t = reviewAgentFixPrompt(task, [], agent, false, "n");
    expect(t).toContain(MARK);
    expect(t).toContain("1. Write down the scenario");
    expect(t).toContain("related cases");
    expect(t).toContain("commit message");
    expect(t).toContain("pure documentation finding");
    expect(t.match(new RegExp(FINDING_REPRO_SUMMARY.replace(/[()]/g, "\\$&"), "g"))?.length).toBe(2);
  });

  it("steckt in fixPrompt nur mit reviewFindings", () => {
    const withFindings = fixPrompt(task, [], { ...ci, reviewFindings: "Befund X" }, false, "n");
    expect(withFindings).toContain(MARK);
    expect(withFindings.indexOf(MARK)).toBeGreaterThan(withFindings.indexOf("<<<END FINDINGS n>>>"));
    expect(fixPrompt(task, [], ci, false, "n")).not.toContain(MARK);
    expect(fixPrompt(task, [], { ...ci, reviewFindings: "  " }, false, "n")).not.toContain(MARK);
  });

  it("fehlt in den anderen Prompts", () => {
    expect(feedbackPrompt(task, [], feedback, false, "n")).not.toContain(MARK);
    expect(conflictPrompt(task, [], conflict, ["a.ts"], "n")).not.toContain(MARK);
    expect(checksFixPrompt(task, [], "out", 1, 2, "n")).not.toContain(MARK);
    expect(buildPrompt(task, [], false, undefined, "2026-01-01")).not.toContain(MARK);
    expect(planPrompt(task, [], "none")).not.toContain(MARK);
  });

  it("ist englisch und eine Liste aus vier nummerierten Schritten", () => {
    const lines = findingRepro("x");
    expect(lines).toHaveLength(5);
    expect(lines.slice(1).map((l) => l[0])).toEqual(["1", "2", "3", "4"]);
  });

  it("widerspricht bei checks.mode=off nicht dem Testverbot", () => {
    const off = reviewAgentFixPrompt(task, [], agent, false, "n", "off");
    expect(off).toContain("Run NO tests");
    expect(off).toContain("do NOT run it");
    expect(off).not.toContain(MARK);
    expect(off).not.toContain("Run it and note the red run");
    const fixOff = fixPrompt(task, [], { ...ci, reviewFindings: "Befund X" }, false, "n", "off");
    expect(fixOff).toContain("do NOT run it");
    expect(fixOff).not.toContain(MARK);
    expect(reviewAgentFixPrompt(task, [], agent, false, "n", "agent")).toContain(MARK);
  });

  it("verlangt, dass der Fix-Agent selbst committet, und der Review wertet fehlende Test-Angaben als Befund", () => {
    expect(findingRepro("x").join("\n")).toContain("Commit the fix and the tests yourself");
    const t = reviewPrompt(task, [], { base: "main", headSha: SHA }, undefined, "n");
    expect(t).toContain("names no test and no reason");
  });

  it("reviewPrompt prüft in der Folgerunde die genannten Tests", () => {
    const t = reviewPrompt(task, [], { base: "main", headSha: SHA }, undefined, "n");
    expect(t).toContain("Follow-up round");
    expect(t).toContain("git log origin/main..HEAD");
    expect(t).toContain("really cover the earlier finding");
    expect(t).toContain('is an "important" finding');
  });
});

describe("Kennzeichen der Fix-Commits", () => {
  it("findingRepro und reviewPrompt nutzen dieselbe Konstante", () => {
    expect(findingRepro("x").join("\n")).toContain(`\`${FIX_COMMIT_MARK}\``);
    const t = reviewPrompt(task, [], { base: "main", headSha: SHA }, undefined, "n");
    expect(t).toContain(`message starts with \`${FIX_COMMIT_MARK}\``);
    expect(t).toContain("Commits without this marker");
    expect(t).toContain("never a missing-evidence finding");
    expect(t).not.toContain("after the first implementation commit");
  });

  it("steht nicht in Build- und Plan-Prompts", () => {
    expect(buildPrompt(task, [], false, undefined, "2026-01-01")).not.toContain(FIX_COMMIT_MARK);
    expect(planPrompt(task, [], "none")).not.toContain(FIX_COMMIT_MARK);
  });
});
