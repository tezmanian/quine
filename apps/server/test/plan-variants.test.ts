import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { PlanVariants, averageScore, bestVariant, rankVariants } from "../src/plan-variants.js";
import type { PlanReviewView } from "../src/plan-review.js";
import { ofType, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const PLANNERS = [
  { id: "planner-a", role: "planner", focus: "Sicherheit" },
  { id: "planner-b", role: "planner", focus: "Einfachheit" },
  { id: "planner-c", role: "planner", focus: "Tempo" },
];

/** Projekt mit `n` aktiven Planern und `critics` Prüfern; die Prüfer bekommen je einen Schwerpunkt. */
async function project(h: Harness, o: { planners?: number; critics?: number; automation?: "suggest" | "semi-auto" | "autopilot"; settings?: Record<string, unknown> } = {}) {
  const p = await h.project({ automation: o.automation ?? "semi-auto" });
  const critics = o.critics ?? 0;
  const agents = [
    ...PLANNERS.slice(0, o.planners ?? 2),
    { id: "implementer", role: "implementer" },
    { id: "reviewer", role: "reviewer" },
    ...Array.from({ length: critics }, (_, i) => ({ id: `critic-${i + 1}`, role: "plan-critic", focus: `Schwerpunkt ${i + 1}`, enabled: true })),
  ];
  const put = await h.api("PUT", `/api/projects/${p.id}/agents`, { agents });
  if (put.status !== 200) throw new Error(`Agenten: ${put.status} ${JSON.stringify(put.json)}`);
  const r = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "planning.critics": critics, "planning.maxRounds": 1, ...o.settings });
  if (r.status !== 200) throw new Error(`Einstellung: ${r.status} ${JSON.stringify(r.json)}`);
  return p;
}

const body = (summary: string, files: string[] = ["src/a.ts"]) => ({ plan: { summary, steps: ["a"], files, tests: ["test/a.test.ts"], risks: ["x"] } });

/** Den nächsten Planer-Job abholen und mit `result` abschließen. */
async function planner(h: Harness, taskId: string, result: unknown) {
  const claim = await h.claim({ kinds: ["plan"] });
  if (!claim || claim.task.id !== taskId) throw new Error(`kein Plan-Job für ${taskId}`);
  const reply = await h.worker<{ planId?: string }>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result });
  return { claim, reply };
}

async function critic(h: Harness, result: unknown) {
  const claim = await h.claim({ kinds: ["plan-review"] });
  if (!claim) throw new Error("kein plan-review-Job");
  const reply = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { planReview: result } });
  return { claim, reply };
}

const stateFile = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "plan-variants.json"), "utf8")) as { tasks: Record<string, { round: number; status: string; queued: number[]; running: number[]; failed: number[]; variants: { number: number }[] }> };
const reviews = async (h: Harness, planId: string) => (await h.api<{ review?: PlanReviewView; variants: { planId: string; rank?: number }[]; collecting: { status: string } | null }>("GET", `/api/plans/${planId}/reviews`)).json;

describe("Varianten: Rangfolge (reine Funktionen)", () => {
  const item = (id: string, order: number, passed: boolean, scores: (number | undefined)[]) => ({ id, order, passed, scores });

  it("bestanden vor Durchschnitt vor Reihenfolge der Planer", () => {
    const ranked = rankVariants([item("a", 0, false, [99, 99]), item("b", 1, true, [86, 85]), item("c", 2, true, [90, 90]), item("d", 3, true, [90, 90])]);
    expect(ranked.map((r) => [r.id, r.rank])).toEqual([["c", 1], ["d", 2], ["b", 3], ["a", 4]]);
    expect(ranked[0]).toMatchObject({ passed: true, score: 90 });
  });

  it("fehlende Bewertung zählt 0", () => {
    expect(averageScore([80, undefined])).toBe(40);
    const ranked = rankVariants([item("a", 0, false, [100, undefined]), item("b", 1, false, [60, 60])]);
    expect(ranked.map((r) => r.id)).toEqual(["b", "a"]);
  });

  it("ohne Prüfer entscheidet die Reihenfolge; ohne Varianten gibt es keine beste", () => {
    expect(rankVariants([item("b", 1, false, []), item("a", 0, false, [])]).map((r) => r.id)).toEqual(["a", "b"]);
    expect(bestVariant([])).toBeUndefined();
    expect(averageScore([])).toBe(0);
  });
});

describe("Varianten: Planer nacheinander (ohne Prüfer)", () => {
  it("mit einem Planer bleibt alles wie bisher (kein planner im Claim, keine Datei)", async () => {
    const h = await setup();
    const p = await project(h, { planners: 1 });
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.planner).toBeUndefined();
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: body("Plan") });
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect((await reviews(h, (await h.quine.storage.plans.list({ taskId: t.id }))[0]?.id ?? "")).variants).toEqual([]);
  });

  it("je Planer ein Job, nacheinander; Variante 1 geht zur Freigabe, die übrigen sind unbewertete Varianten", async () => {
    const h = await setup();
    const p = await project(h, { planners: 3 });
    const t = await h.task(p.id);
    const first = await h.claim({ kinds: ["plan"] });
    expect(first?.planner).toEqual({ number: 1, of: 3 });
    expect(first?.agentOptions).toMatchObject({ agentId: "planner-a", focus: "Sicherheit" });
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined(); // je Aufgabe ein Lauf
    expect((await h.worker(`/jobs/${first?.job.id}/complete`, { lockToken: first?.job.lockToken, result: body("Plan A") })).status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("planning");
    expect(await h.quine.storage.plans.list({ taskId: t.id })).toHaveLength(0);

    const second = await planner(h, t.id, body("Plan B", ["src/b.ts"]));
    expect(second.claim.planner).toEqual({ number: 2, of: 3 });
    expect(second.claim.agentOptions).toMatchObject({ agentId: "planner-b" });
    const third = await planner(h, t.id, body("Plan C"));
    expect(third.claim.planner).toEqual({ number: 3, of: 3 });
    expect(third.claim.agentOptions).toMatchObject({ agentId: "planner-c" });

    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    const plans = await h.quine.storage.plans.list({ taskId: t.id });
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ summary: "Plan A", author: { agent: "planner-a" } });
    expect(ofType(h.events, "plan.ready")).toHaveLength(1);
    const r = await reviews(h, plans[0]?.id ?? "");
    expect(r.variants).toHaveLength(3);
    expect(r.variants.map((v) => v.rank)).toEqual([1, 2, 3]);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ status: "complete", queued: [], running: [] });
  });

  it("Autopilot ohne Prüfer: Variante 1 wird wie ein einzelner Plan freigegeben", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2, automation: "autopilot" });
    const t = await h.task(p.id);
    await planner(h, t.id, body("A"));
    await planner(h, t.id, body("B"));
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect((await h.quine.storage.plans.list({ taskId: t.id }))[0]?.approval?.by).toBe("autopilot");
  });

  it("ein gescheiterter Planer zählt als fehlende Variante; die übrigen planen weiter", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2 });
    const t = await h.task(p.id);
    const first = await h.claim({ kinds: ["plan"] });
    expect((await h.worker(`/jobs/${first?.job.id}/fail`, { lockToken: first?.job.lockToken, error: "kaputt", retry: false })).status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("planning");
    const second = await planner(h, t.id, body("B"));
    expect(second.claim.planner).toEqual({ number: 2, of: 2 });
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(await h.quine.storage.plans.list({ taskId: t.id })).toMatchObject([{ summary: "B", author: { agent: "planner-b" } }]);
  });

  it("scheitern alle Planer, gilt der Planungsfehler wie bisher (step-failed)", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2 });
    const t = await h.task(p.id);
    for (let i = 0; i < 2; i++) {
      const claim = await h.claim({ kinds: ["plan"] });
      await h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "kaputt", retry: false });
    }
    expect((await h.getTask(t.id)).status).toBe("failed");
    expect(await h.quine.storage.plans.list({ taskId: t.id })).toHaveLength(0);
  });

  it("ein ungültiger Plan (400) lässt den Job gesperrt; nichts wird gesammelt", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2 });
    const t = await h.task(p.id);
    const r = await planner(h, t.id, { plan: { steps: [] } });
    expect(r.reply.status).toBe(400);
    expect(stateFile(h).tasks[t.id]?.variants).toEqual([]);
  });

  it("Abbruch der Aufgabe: Zustand vergessen", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2 });
    const t = await h.task(p.id);
    await h.claim({ kinds: ["plan"] });
    expect((await h.api("POST", `/api/tasks/${t.id}/cancel`, {})).status).toBe(200);
    await vi.waitFor(() => expect(stateFile(h).tasks[t.id]).toBeUndefined());
  });
});

describe("Varianten: Rückfrage eines Planers", () => {
  it("die Runde wartet; nach der Antwort planen alle Planer neu und bekommen die Klärungshistorie", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2, settings: { "planning.qa.mode": "ask" } });
    const t = await h.task(p.id);
    await planner(h, t.id, body("Plan A"));
    expect(stateFile(h).tasks[t.id]?.variants).toHaveLength(1);

    const asking = await planner(h, t.id, { questions: { questions: [{ text: "Welche Datenbank?" }] } });
    expect(asking.claim.planner).toEqual({ number: 2, of: 2 });
    expect(asking.reply.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("waiting-for-info");
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    // die bereits geschriebene Variante ist verworfen, eine neue Runde wartet auf beide Planer
    expect(stateFile(h).tasks[t.id]).toMatchObject({ round: 2, status: "collecting", queued: [1, 2], variants: [] });
    expect(await h.quine.storage.plans.list({ taskId: t.id })).toHaveLength(0);

    expect((await h.api("POST", `/api/tasks/${t.id}/proceed`)).status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("planning");
    const again = await h.claim({ kinds: ["plan"] });
    expect(again?.planner).toEqual({ number: 1, of: 2 });
    expect(again?.clarification?.history).toHaveLength(1);
    await h.worker(`/jobs/${again?.job.id}/complete`, { lockToken: again?.job.lockToken, result: body("Plan A2") });
    // planCreated erst beim Abschluss der Runde: die Klärungsrunde zählt weiter gegen maxRounds
    expect((await h.quine.clarifications.claimFor({ id: t.id, projectId: p.id }))?.round).toBe(1);
    const last = await planner(h, t.id, body("Plan B2"));
    expect(last.claim.planner).toEqual({ number: 2, of: 2 });
    expect(last.claim.clarification?.history).toHaveLength(1);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect((await h.quine.clarifications.claimFor({ id: t.id, projectId: p.id }))?.round).toBe(0);
    expect(await h.quine.storage.plans.list({ taskId: t.id })).toMatchObject([{ summary: "Plan A2" }]);
  });

  it("ein überholter Job (alte Runde) wird verworfen", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2, settings: { "planning.qa.mode": "ask" } });
    const t = await h.task(p.id);
    const stale = await h.claim({ kinds: ["plan"] });
    await h.quine.planVariants.restart(t.id, p.id, 1);
    expect(await h.quine.planVariants.isCurrent(t.id, { number: 1, round: 1 })).toBe(false);
    const done = await h.quine.planVariants.complete({ taskId: t.id, round: 1, number: 1, runId: stale?.run.id ?? "", plan: { summary: "alt", steps: [], files: [], tests: [], risks: [], evidenceIds: [] } });
    expect(done).toBe(false);
    expect(stateFile(h).tasks[t.id]?.variants).toEqual([]);
  });
});

describe("Varianten: Neustart und kaputte Datei", () => {
  it("recover holt eine vollständige, aber nicht abgeschlossene Runde nach", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2 });
    const t = await h.task(p.id);
    const plan = { summary: "P", steps: [], files: ["src/a.ts"], tests: [], risks: [], evidenceIds: [] };
    for (const n of [1, 2]) {
      const claim = await h.claim({ kinds: ["plan"] });
      expect(claim?.planner?.number).toBe(n);
      // der Server stürzt vor dem Abschluss ab: die Variante steht in der Datei, die Runde ist nicht abgeschlossen
      await h.quine.planVariants.complete({ taskId: t.id, round: 1, number: n, runId: claim?.run.id ?? "", plan: { ...plan, summary: `P${n}` } });
      await h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "weg", retry: false }).catch(() => undefined);
    }
    await h.quine.planVariants.recover();
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(await h.quine.storage.plans.list({ taskId: t.id })).toMatchObject([{ summary: "P1" }]);
    await h.quine.planVariants.recover(); // idempotent
    expect(await h.quine.storage.plans.list({ taskId: t.id })).toHaveLength(1);
  });

  it("Zustandsdatei kaputt oder leer: keine Varianten, Warnung, kein Absturz", async () => {
    for (const content of ["{kaputt", "", `{"tasks":{"t":{"round":"x"}}}`]) {
      const dir = mkdtempSync(join(tmpdir(), "quine-variants-"));
      writeFileSync(join(dir, "plan-variants.json"), content);
      const warn = vi.fn();
      const log = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } as unknown as Logger;
      const variants = new PlanVariants({ dataDir: dir, now: () => new Date(), log, planners: () => [], uow: {} as never, workflow: {} as never, reviews: {} as never });
      expect(await variants.view("t")).toBeUndefined();
      expect(await variants.pendingPlanner("t", "p")).toBeUndefined();
      await variants.recover();
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });
});

describe("Zuständigkeit: CODEOWNERS vor dem Ereignis", () => {
  it("legt den CODEOWNERS-Text vor dem Ereignis task.status (awaiting-approval) ab", async () => {
    const h = await setup();
    const p = await project(h, { planners: 1 });
    const t = await h.task(p.id);
    const order: string[] = [];
    const spy = vi.spyOn(h.quine.owners, "record").mockImplementation(async () => {
      order.push("record");
    });
    h.quine.bus.on("task.status", (e) => order.push(e.status));
    await planner(h, t.id, { ...body("P"), codeowners: "* @alice\n" });
    expect(spy).toHaveBeenCalledWith(p.id, "* @alice\n");
    expect(order.indexOf("record")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("record")).toBeLessThan(order.indexOf("awaiting-approval"));
  });
});

describe("Varianten: Nachweise zitieren (Entscheidung 0043, Baustein B)", () => {
  it("eine Variante mit ungültigem Zitat: 400, nichts gesammelt; mit gültigem Zitat werden volle IDs gespeichert", async () => {
    const h = await setup();
    const p = await project(h, { planners: 2 });
    const t = await h.task(p.id);
    const ev = await h.quine.evidence.add(p.id, { claim: "Nachweis", confidence: 0.8, kind: "note", ref: { text: "t" } });
    const bad = await planner(h, t.id, { plan: { summary: "A", steps: ["[E:12345678]"] } });
    expect(bad.reply.status).toBe(400);
    expect(stateFile(h).tasks[t.id]?.variants).toEqual([]);
    // Der Job blieb gesperrt: mit gültigem Zitat über denselben Job
    const claim = bad.claim;
    const ok = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { plan: { summary: "A", steps: [`x [E:${ev.id.slice(0, 8)}]`] } } });
    expect(ok.status).toBe(200);
    const saved = JSON.parse(readFileSync(join(h.dataDir, "plan-variants.json"), "utf8")) as { tasks: Record<string, { variants: { plan: { evidenceIds: string[] } }[] }> };
    expect(saved.tasks[t.id]?.variants[0]?.plan.evidenceIds).toEqual([ev.id]);
  });
});
