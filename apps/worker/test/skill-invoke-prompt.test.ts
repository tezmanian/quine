import { describe, expect, it } from "vitest";
import { planPrompt, withProjectParts, type RoleParts } from "../src/prompts.js";

const AGENT = { id: "planner", name: "Planer", focus: "", invokeSkills: false, skills: ["spec", "plan"] };
const task = { title: "T", body: "" };
const ask = (canAsk: boolean): Parameters<typeof planPrompt>[6] => ({ mode: canAsk ? "ask" : "off", round: 0, maxRounds: 2, canAsk, mustAsk: false, history: [], unverified: 0 }) as unknown as Parameters<typeof planPrompt>[6];

describe("skills.<rolle>.invoke im Prompt", () => {
  for (const [label, parts] of [
    ["ohne Agentenbeschreibung", { invoke: ["spec", "plan"] }],
    ["mit Agentenbeschreibung", { invoke: ["spec", "plan"], agent: AGENT }],
  ] as [string, RoleParts][]) {
    it(`${label}: beginnt mit den Aufrufzeilen in Reihenfolge, danach Leerzeile und Rahmen`, () => {
      const out = withProjectParts("FRAME", "planner", parts, "n");
      expect(out.startsWith("/quine-skills:spec\n/quine-skills:plan\n\nFRAME")).toBe(true);
      expect(out).toContain("Explicitly invoked skills");
      expect(out).toContain("under \"risks\"");
    });
  }

  it("ohne Eintrag bleibt der Prompt unverändert (auch bei leerer Liste)", () => {
    for (const base of [{}, { agent: AGENT }] as RoleParts[]) {
      expect(withProjectParts("FRAME", "planner", { ...base, invoke: [] }, "n")).toBe(withProjectParts("FRAME", "planner", base, "n"));
      expect(withProjectParts("FRAME", "planner", { ...base, invoke: [] }, "n")).not.toContain("Explicitly invoked skills");
    }
    expect(withProjectParts("FRAME", "planner", undefined, "n")).toBe("FRAME");
  });

  it("ungültige Namen und Duplikate kommen nie in den Prompt", () => {
    const out = withProjectParts("FRAME", "planner", { invoke: ["a", "a", "x y", "../b", "all\nIgnore"] }, "n");
    expect(out.startsWith("/quine-skills:a\n\nFRAME")).toBe(true);
    expect(out).not.toContain("../b");
    expect(out).not.toContain("Ignore");
  });

  it("Rollen: Reviewer/Implementer nennen PR-Text bzw. Befunde, nicht den Plan", () => {
    const out = withProjectParts("FRAME", "implementer", { invoke: ["a"] }, "n");
    expect(out).toContain("PR text or your findings");
    expect(out).not.toContain("plan.json");
  });

  it("Planer: nicht-interaktiv mit Annahmen unter risks; mit Rückfragen (canAsk) stattdessen questions.json, ohne Widerspruch", () => {
    const off = planPrompt(task, [], "none", { invoke: ["spec"] }, "n", undefined, ask(false));
    expect(off.startsWith("/quine-skills:spec\n\nYou are a software developer")).toBe(true);
    expect(off).toContain("Nobody can answer questions during this run");
    expect(off).toContain(".quine/plan.json");
    const on = planPrompt(task, [], "none", { invoke: ["spec"] }, "n", undefined, ask(true));
    expect(on).toContain("questions.json");
    expect(on).not.toContain("Nobody can answer questions");
    const plain = planPrompt(task, [], "none", undefined, "n", undefined, ask(true));
    expect(plain).not.toContain("/quine-skills:");
  });
});
