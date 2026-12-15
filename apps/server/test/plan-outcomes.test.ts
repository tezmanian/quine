import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { silentLogger } from "../src/log.js";
import { PlanOutcomes } from "../src/plan-outcomes.js";
import { PlanVariants } from "../src/plan-variants.js";
import { planResultSchema, withoutKind } from "../src/worker-service.js";

const dirs: string[] = [];
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "quine-outcomes-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("planResultSchema: outcome", () => {
  it("altes Plan-JSON ohne das Feld bleibt lesbar", () => {
    const r = planResultSchema.safeParse({ summary: "Plan", steps: ["a"] });
    expect(r.success).toBe(true);
    expect(withoutKind(r.success ? r.data : (undefined as never)).outcome).toBeUndefined();
  });

  it("check wird übernommen und gehört nicht zum gespeicherten Plan; ungültige Werte fallen weg", () => {
    const ok = planResultSchema.parse({ summary: "Plan", outcome: "check" });
    const split = withoutKind(ok);
    expect(split.outcome).toBe("check");
    expect(split.plan).not.toHaveProperty("outcome");
    for (const bad of ["other", 1, true, null, {}]) {
      const r = planResultSchema.safeParse({ summary: "Plan", outcome: bad });
      expect(r.success).toBe(true);
      expect(r.success && r.data.outcome).toBeUndefined();
    }
  });
});

describe("PlanOutcomes", () => {
  it("gilt je Plan-ID und überlebt einen Neustart", async () => {
    const dataDir = dir();
    const a = new PlanOutcomes({ dataDir, log: silentLogger });
    await a.record("t1", "plan-1", "check");
    await a.record("t1", "plan-2", undefined);
    expect(await a.isCheck("t1", "plan-1")).toBe(true);
    expect(await a.isCheck("t1", "plan-2")).toBe(false);
    expect(await a.isCheck("andere-aufgabe", "plan-1")).toBe(false);
    const b = new PlanOutcomes({ dataDir, log: silentLogger });
    expect(await b.isCheck("t1", "plan-1")).toBe(true);
  });

  it("jüngste 10 je Aufgabe; unlesbare Datei gilt als leer (fail closed)", async () => {
    const dataDir = dir();
    const a = new PlanOutcomes({ dataDir, log: silentLogger });
    for (let i = 0; i < 12; i++) await a.record("t1", `p${i}`, "check");
    expect(await a.isCheck("t1", "p0")).toBe(false);
    expect(await a.isCheck("t1", "p11")).toBe(true);
    const broken = dir();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(broken, "plan-outcomes.json"), "{kaputt");
    expect(await new PlanOutcomes({ dataDir: broken, log: silentLogger }).isCheck("t1", "p1")).toBe(false);
  });
});

describe("Variantenmodus", () => {
  it("die Kennzeichnung wird unter der künftigen Plan-ID der Variante aufgezeichnet", async () => {
    const recorded: [string, string, string][] = [];
    const variants = new PlanVariants({
      uow: {} as never,
      workflow: {} as never,
      reviews: {} as never,
      planners: () => [{ id: "a", name: "A", focus: "f" }, { id: "b", name: "B", focus: "g" }],
      recordPlanOutcome: async (taskId, planId, outcome) => void recorded.push([taskId, planId, outcome]),
      dataDir: dir(),
      now: () => new Date("2026-12-15T10:00:00Z"),
      log: silentLogger,
    });
    // Zustand der Runde ohne Datenbank aufbauen
    await (variants as unknown as { mutate: (fn: (s: unknown) => boolean) => Promise<boolean> }).mutate((s) => {
      (s as { tasks: Record<string, unknown> }).tasks["t1"] = { round: 1, status: "collecting", planners: [{ number: 1, agent: "a", name: "A", focus: "f" }, { number: 2, agent: "b", name: "B", focus: "g" }], queued: [], running: [1, 2], failed: [], variants: [] };
      return true;
    });
    const plan = { summary: "P", steps: [], files: [], tests: [], risks: [], evidenceIds: [] };
    await variants.complete({ taskId: "t1", round: 1, number: 1, runId: "r1", plan, outcome: "check" });
    await variants.complete({ taskId: "t1", round: 1, number: 2, runId: "r2", plan });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.[0]).toBe("t1");
    // zweiter Aufruf derselben Variante (Wiederholung): nichts doppelt
    await variants.complete({ taskId: "t1", round: 1, number: 1, runId: "r1", plan, outcome: "check" });
    expect(recorded).toHaveLength(1);
  });
});
