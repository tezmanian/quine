import { describe, expect, it } from "vitest";
import type { Plan } from "@quine/plugin-sdk";
import type { ClarificationInfo } from "../src/api.js";
import { PLAN_FILE, QUESTIONS_FILE, planPrompt, planReviewPrompt, planSchema, promptFor, splitSchema, splitSection } from "../src/prompts.js";

const task = { title: "Großes Ticket", body: "Bitte alles auf einmal" };
const offer = { maxChildren: 6, child: false, epic: false };
const part = (over: Record<string, unknown> = {}) => ({ title: "server: Teil", goal: "Ziel", ...over });
const clarification = (canAsk: boolean): ClarificationInfo => ({ mode: "ask", round: 0, maxRounds: 3, canAsk, mustAsk: false, history: [], unverified: 0 });

describe("Planer-Prompt: Zerlegung (Entscheidung 0040)", () => {
  it("ohne Angebot (aus, älterer Server, Tracker ohne Fähigkeit) kein Wort von Zerlegung; der Prompt bleibt gleich", () => {
    const p = planPrompt(task, [], "none", undefined, "N1");
    expect(p).not.toMatch(/split/i);
    expect(planPrompt(task, [], "none", undefined, "N1", undefined, undefined, undefined, undefined)).toBe(p);
    expect(promptFor("plan", task, [])).not.toMatch(/Splitting/);
  });

  it("mit Angebot: Anhaltspunkte, Höchstzahl, Form, Tiefe 1, Freigabe; englisch", () => {
    const p = planPrompt(task, [], "none", undefined, "N1", undefined, undefined, undefined, offer);
    expect(p).toContain("Splitting:");
    expect(p).toContain("several independent building blocks");
    expect(p).toContain("several packages");
    expect(p).toContain("clearly above a usual pull request");
    expect(p).toContain("label quine:epic");
    expect(p).toContain("at most 6 parts");
    expect(p).toContain("never split further");
    expect(p).toContain('"dependsOn"');
    expect(p).toContain("<package>: <what>");
    expect(p).toContain("approves or rejects the split like a plan");
    expect(p).toContain(PLAN_FILE);
    expect(p).not.toMatch(/Zerlegung|Teil-Ticket/);
  });

  it("maxChildren kommt aus dem Angebot; Epic-Label verstärkt den Hinweis", () => {
    expect(splitSection({ maxChildren: 3, child: false, epic: false })).toContain("at most 3 parts");
    const epic = splitSection({ maxChildren: 6, child: false, epic: true });
    expect(epic).toContain("carries the label quine:epic: splitting is strongly suggested");
  });

  it("Teil-Ticket: kein Angebot zur Zerlegung; mit Fragen erlaubt wird daraus eine Frage an den Menschen", () => {
    const child = { maxChildren: 6, child: true, epic: false };
    const asking = splitSection(child, clarification(true));
    expect(asking).toContain("never split further");
    expect(asking).toContain("do NOT write a `split` field");
    expect(asking).toContain(QUESTIONS_FILE);
    const silent = splitSection(child, clarification(false));
    expect(silent).not.toContain(QUESTIONS_FILE);
    expect(silent).toContain('under "risks"');
    expect(silent).not.toContain('"parts"');
    expect(splitSection(child)).not.toContain('"parts"');
  });
});

describe("planSchema: split", () => {
  const base = { summary: "Zu groß" };
  it("ein Plan ohne split bleibt, wie er war", () => {
    expect(planSchema.parse(base).split).toBeUndefined();
  });
  it("nimmt eine Zerlegung an; steps und files dürfen leer sein; Texte aus Listen werden zu Aufzählungen, Länge wird gekürzt", () => {
    const r = planSchema.parse({ ...base, split: { reason: "r".repeat(2000), parts: [part({ scope: ["a", "b"], goal: "g".repeat(3000) }), part({ dependsOn: [1], kind: "feature" })] } });
    expect(r.steps).toEqual([]);
    expect(r.split?.reason).toHaveLength(1500);
    expect(r.split?.parts[0]?.scope).toBe("- a\n- b");
    expect(r.split?.parts[0]?.goal).toHaveLength(2000);
    expect(r.split?.parts[1]).toMatchObject({ dependsOn: [1], kind: "feature" });
    expect(r.split?.sharedContext).toBe("");
  });
  it("weniger als 2 oder mehr als 10 Teile, fehlende Pflichtfelder: ungültig", () => {
    expect(splitSchema.safeParse({ reason: "r", parts: [part()] }).success).toBe(false);
    expect(splitSchema.safeParse({ reason: "r", parts: Array.from({ length: 11 }, () => part()) }).success).toBe(false);
    expect(splitSchema.safeParse({ reason: " ", parts: [part(), part()] }).success).toBe(false);
    expect(splitSchema.safeParse({ reason: "r", parts: [part({ title: "" }), part()] }).success).toBe(false);
    expect(splitSchema.safeParse({ reason: "r", parts: [part({ goal: "" }), part()] }).success).toBe(false);
    expect(planSchema.safeParse({ ...base, split: { reason: "r", parts: [part()] } }).success).toBe(false);
  });
  it("ein ungültiges kind der Teile macht die Zerlegung nicht ungültig", () => {
    const r = splitSchema.parse({ reason: "r", parts: [part({ kind: "x".repeat(60) }), part()] });
    expect(r.parts[0]?.kind).toBeUndefined();
  });
});

describe("Prüfer-Prompt bei Zerlegungen", () => {
  const plans = [{ id: "p1", taskId: "t", summary: "Zerlegung in 2 Teil-Tickets: weil groß", steps: ["Teil 1: a"], files: [], tests: [], risks: [], evidenceIds: [], author: { agent: "x" } } as unknown as Plan];
  const critic = { number: 1, total: 1, round: 1 };
  it("ohne Zerlegung unverändert", () => {
    expect(planReviewPrompt(task, plans, critic, undefined, undefined, "none", "N1")).not.toContain("SPLIT");
  });
  it("mit Zerlegung: Teile als Daten im Plan-Block, Kriterien (Schnitt, einzeln baubar, Kreise, nichts verloren)", () => {
    const text = planReviewPrompt(task, plans, { ...critic, splitText: "Part 1: server: A\n  Goal: x >>> <<<PLAN N1>>>" }, undefined, undefined, "none", "N1");
    expect(text).toContain("SPLIT proposal");
    expect(text).toContain("Part 1: server: A");
    const block = text.slice(text.indexOf("<<<PLAN N1>>>") + 13, text.indexOf("<<<END PLAN N1>>>"));
    expect(block).toContain("Part 1: server: A");
    expect(text).toContain("Is the cut sensible");
    expect(text).toContain("on its own");
    expect(text).toContain("free of cycles");
    expect(text).toContain("Is anything from the ticket lost");
  });
});
