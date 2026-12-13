import { describe, expect, it } from "vitest";
import { PLAN_FILE, TICKET_KIND_NOTE, planPrompt, planSchema } from "../src/prompts.js";

describe("Ticket-Typ im Planer-Prompt", () => {
  const task = { title: "T", body: "B" };
  it("nennt kind, die Standardtypen und die Regel, nichts zu überschreiben (auf Englisch)", () => {
    const p = planPrompt(task, [], "none", undefined, "N1");
    expect(p).toContain(TICKET_KIND_NOTE);
    expect(p).toContain('"kind"');
    expect(p).toContain(PLAN_FILE);
    expect(TICKET_KIND_NOTE).toMatch(/"bug".*"feature".*"task"/);
    expect(TICKET_KIND_NOTE).toMatch(/never overwrites/);
  });
});

describe("planSchema: kind", () => {
  const base = { summary: "s" };
  it("reicht kind und kindReason durch, kürzt die Begründung", () => {
    const r = planSchema.parse({ ...base, kind: " bug ", kindReason: "x".repeat(400) });
    expect(r.kind).toBe("bug");
    expect(r.kindReason).toHaveLength(300);
  });
  it("ein ungültiges kind macht den Plan nie ungültig", () => {
    const r = planSchema.parse({ ...base, kind: "x".repeat(60), kindReason: 5 });
    expect(r.kind).toBeUndefined();
    expect(r.kindReason).toBeUndefined();
    expect(planSchema.parse(base).kind).toBeUndefined();
  });
});
