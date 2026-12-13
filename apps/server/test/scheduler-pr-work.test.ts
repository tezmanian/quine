import { describe, expect, it, vi } from "vitest";
import { effectiveReserve, compareOrder } from "../src/scheduler.js";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

/** Legt eine Aufgabe mit Status und Priorität an (Priorität steuert die Reihenfolge, nicht die Art). */
async function mk(h: Harness, projectId: string, title: string, status: "planning" | "queued", priority: number): Promise<string> {
  const t = await h.task(projectId, { title, priority });
  await h.quine.storage.tasks.update(t.id, { status });
  return t.id;
}

const KINDS = ["plan", "build", "review", "plan-review", "answerer"] as const;

describe("Scheduler: Nacharbeit vor Planung", () => {
  it("Build mit anstehendem Fix geht vor Planung und neuem Build, auch bei schlechterer Priorität", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 5 });
    await mk(h, p.id, "plan-prio0", "planning", 0);
    await mk(h, p.id, "build-neu-prio0", "queued", 0);
    const fixLow = await mk(h, p.id, "fix-prio3", "queued", 3);
    const fixMid = await mk(h, p.id, "fix-prio1", "queued", 1);
    h.quine.scheduler.setPrWork((id) => id === fixLow || id === fixMid);
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = await h.quine.scheduler.pickNext(h.quine.storage, KINDS);
      if (!c) break;
      order.push(c.task.title);
      await h.quine.storage.runs.insert({ id: `r${i}`, taskId: c.task.id, phase: c.kind === "plan" ? "plan" : "build", agent: "a", status: "running" });
    }
    // innerhalb der Nacharbeit zählt die Priorität, danach Planung/Build nach Priorität
    expect(order).toEqual(["fix-prio1", "fix-prio3", "plan-prio0", "build-neu-prio0"]);
  });

  it("bei gleicher Priorität: Alter entscheidet innerhalb der Nacharbeit", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 5 });
    const old = await mk(h, p.id, "alt", "queued", 2);
    await mk(h, p.id, "plan", "planning", 2);
    const young = await mk(h, p.id, "jung", "queued", 2);
    h.quine.scheduler.setPrWork((id) => id === old || id === young);
    expect((await h.quine.scheduler.pickNext(h.quine.storage, KINDS))?.task.title).toBe("alt");
  });

  it("Pausen, maxParallelRuns und Worker-Zuordnung gelten weiter", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 1 });
    const fix = await mk(h, p.id, "fix", "queued", 3);
    await mk(h, p.id, "plan", "planning", 0);
    h.quine.scheduler.setPrWork((id) => id === fix);
    h.quine.scheduler.setIsTaskPaused((id) => id === fix);
    expect((await h.quine.scheduler.pickNext(h.quine.storage, KINDS))?.task.title).toBe("plan");
    h.quine.scheduler.setIsTaskPaused(undefined);
    h.quine.scheduler.setAllowedWorkers(() => ["w-other"]);
    expect(await h.quine.scheduler.pickNext(h.quine.storage, KINDS, { id: "w1" })).toBeUndefined();
  });
});

describe("Scheduler: reservierter Platz", () => {
  async function prepare(capacity: number, busy: number, reserve: (projectId: string) => number) {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 5 });
    const plan = await mk(h, p.id, "plan", "planning", 0);
    const fix = await mk(h, p.id, "fix", "queued", 3);
    h.quine.scheduler.setPrWork((id) => id === fix);
    h.quine.scheduler.setReserve(() => ({ capacity, busy }), reserve);
    return { h, plan, fix, p };
  }

  it("Kapazität 2, ein Platz belegt: nur Nacharbeit", async () => {
    const { h } = await prepare(2, 1, () => 1);
    expect((await h.quine.scheduler.pickNext(h.quine.storage, KINDS, { id: "w1" }))?.task.title).toBe("fix");
  });

  it("Kapazität 2, ein Platz belegt, keine Nacharbeit: Planung wartet", async () => {
    const { h, fix } = await prepare(2, 1, () => 1);
    h.quine.scheduler.setPrWork(() => false);
    void fix;
    expect(await h.quine.scheduler.pickNext(h.quine.storage, KINDS, { id: "w1" })).toBeUndefined();
  });

  it("bei zwei freien Plätzen darf die Planung", async () => {
    const { h } = await prepare(2, 0, () => 1);
    h.quine.scheduler.setPrWork(() => false);
    expect((await h.quine.scheduler.pickNext(h.quine.storage, KINDS, { id: "w1" }))?.task.title).toBe("plan");
  });

  it("Kapazität 1 und reserve 0 reservieren nichts", async () => {
    const one = await prepare(1, 0, () => 1);
    one.h.quine.scheduler.setPrWork(() => false);
    expect((await one.h.quine.scheduler.pickNext(one.h.quine.storage, KINDS, { id: "w1" }))?.task.title).toBe("plan");
    const off = await prepare(3, 2, () => 0);
    off.h.quine.scheduler.setPrWork(() => false);
    expect((await off.h.quine.scheduler.pickNext(off.h.quine.storage, KINDS, { id: "w1" }))?.task.title).toBe("plan");
  });

  it("der Wert des Projekts der Aufgabe zählt", async () => {
    const { h, p } = await prepare(3, 2, (id) => (id === p.id ? 0 : 1));
    h.quine.scheduler.setPrWork(() => false);
    expect((await h.quine.scheduler.pickNext(h.quine.storage, KINDS, { id: "w1" }))?.task.title).toBe("plan");
  });

  it("ohne Meldung des Workers keine Reservierung", async () => {
    const { h } = await prepare(2, 1, () => 1);
    h.quine.scheduler.setReserve(() => undefined, () => 1);
    h.quine.scheduler.setPrWork(() => false);
    expect((await h.quine.scheduler.pickNext(h.quine.storage, KINDS, { id: "w1" }))?.task.title).toBe("plan");
  });

  it("effectiveReserve: Kapazität 1 → 0, nie größer als Kapazität − 1, 0 = aus", () => {
    expect(effectiveReserve(1, 1)).toBe(0);
    expect(effectiveReserve(1, 2)).toBe(1);
    expect(effectiveReserve(5, 3)).toBe(2);
    expect(effectiveReserve(0, 4)).toBe(0);
  });

  it("compareOrder: Gruppe, dann Priorität, dann Alter", () => {
    const t = (tier: number, priority: number, createdAt: string) => ({ tier, priority, createdAt });
    const sorted = [t(1, 0, "a"), t(0, 3, "b"), t(0, 3, "a"), t(0, 1, "z")].sort(compareOrder);
    expect(sorted).toEqual([t(0, 1, "z"), t(0, 3, "a"), t(0, 3, "b"), t(1, 0, "a")]);
  });
});

describe("Scheduler: Reserve nur mit frischer Belegungsmeldung", () => {
  it("eine veraltete Meldung sperrt keinen Job, eine frische schon", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const h = await setup();
      const p = await h.project({ maxParallelRuns: 5 });
      await mk(h, p.id, "plan", "planning", 0);
      h.quine.scheduler.setPrWork(() => false);
      expect((await h.api("PATCH", "/api/settings", { "scheduler.reserveForPrWork": 1 })).status).toBe(200);
      const effective = { "worker.concurrency": { value: 2, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } };
      const job = { jobId: "j1", runId: "r1", taskId: "t-fremd", kind: "build", startedAt: new Date().toISOString() };
      await h.quine.settings.report({ workerId: "w1", effective: effective as never, jobs: [job] as never });
      // frisch: ein Platz belegt, einer reserviert → Planung wartet
      expect(await h.quine.scheduler.pickNext(h.quine.storage, KINDS, { id: "w1" })).toBeUndefined();
      // Meldung wird zu alt (Worker hat inzwischen Platz geschaffen): keine Reserve-Prüfung
      vi.setSystemTime(Date.now() + 30_000);
      expect((await h.quine.scheduler.pickNext(h.quine.storage, KINDS, { id: "w1" }))?.task.title).toBe("plan");
    } finally {
      vi.useRealTimers();
    }
  });
});
