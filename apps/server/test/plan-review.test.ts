import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Plan } from "@quine/plugin-sdk";
import {
  alwaysHumanHits,
  autoApproveDecision,
  isAccepted,
  reviewsSection,
  wantsRevision,
  type PlanReviewEntry,
  type PlanReviewResult,
  type PlanReviewView,
} from "../src/plan-review.js";
import { DEFAULT_ALWAYS_HUMAN } from "../src/settings.js";
import { planComment } from "../src/ticket-comment.js";
import { ofType, setup, transitions, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const OK: PlanReviewResult = { score: 90 };
const important = { severity: "important" as const, file: "src/a.ts", line: 3, reason: "Test fehlt" };
const minor = { severity: "minor" as const, file: "src/b.ts", reason: "Name unklar" };

interface Opts {
  settings?: Record<string, unknown>;
  automation?: "suggest" | "semi-auto" | "autopilot";
}

/** Projekt mit Prüfern anlegen (`planning.critics` und weitere Einstellungen per PATCH). */
async function project(h: Harness, o: Opts = {}) {
  const p = await h.project({ automation: o.automation ?? "semi-auto" });
  const r = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "planning.critics": 2, "planning.maxRounds": 1, ...o.settings });
  if (r.status !== 200) throw new Error(`Einstellung: ${r.status} ${JSON.stringify(r.json)}`);
  return p;
}

/** Plan-Job abholen und mit einem Plan abschließen (der Plan bleibt mit Prüfern in `planning`). */
async function plan(h: Harness, taskId: string, files: string[] = ["src/a.ts"]) {
  const claim = await h.claim({ kinds: ["plan"] });
  if (!claim || claim.task.id !== taskId) throw new Error(`kein Plan-Job für ${taskId}`);
  const r = await h.worker<{ planId: string }>(`/jobs/${claim.job.id}/complete`, {
    lockToken: claim.job.lockToken,
    result: { plan: { summary: "Plan", steps: ["a"], files, tests: ["test/a.test.ts"], risks: ["x"] } },
  });
  if (r.status !== 200) throw new Error(`complete: ${r.status} ${JSON.stringify(r.json)}`);
  return { claim, planId: r.json.planId };
}

/** Den nächsten Prüfer-Job abholen und abschließen. */
async function critic(h: Harness, result: unknown) {
  const claim = await h.claim({ kinds: ["plan-review"] });
  if (!claim) throw new Error("kein plan-review-Job");
  const r = await h.worker<Record<string, unknown>>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { summary: "geprüft", planReview: result } });
  return { claim, reply: r };
}

async function round(h: Harness, results: unknown[]) {
  const claims = [];
  for (const result of results) {
    const { claim, reply } = await critic(h, result);
    expect(reply.status).toBe(200);
    claims.push(claim);
  }
  return claims;
}

const stateFile = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "plan-review.json"), "utf8")) as { tasks: Record<string, { status: string; round: number; reviews: unknown[]; outcome?: string }> };
const view = async (h: Harness, planId: string) => (await h.api<{ review?: PlanReviewView }>("GET", `/api/plans/${planId}/reviews`)).json.review;

describe("Planprüfung: critics = 0 (Standard) wie heute", () => {
  it("kein plan-review-Job, kein Zustand, Plan geht direkt zur Freigabe", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    const t = await h.task(p.id);
    await h.planned(t.id);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(await h.claim({ kinds: ["plan-review"] })).toBeUndefined();
    expect(existsSync(join(h.dataDir, "plan-review.json"))).toBe(false);
  });

  it("Autopilot ohne Prüfer: Plan geht wie heute nach queued", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    const { plan: created } = await h.planned(t.id);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(created?.approval?.by).toBe("autopilot");
  });

  it("Standardwerte der Einstellungen", async () => {
    const h = await setup();
    const p = await h.project();
    const r = await h.api<{ settings: { key: string; value: unknown }[] }>("GET", `/api/projects/${p.id}/settings`);
    const get = (k: string) => r.json.settings.find((s) => s.key === k)?.value;
    expect([get("planning.critics"), get("planning.threshold"), get("planning.maxRounds"), get("planning.autoApprove.autopilot"), get("planning.autoApprove.semiAuto")]).toEqual([0, 85, 1, false, false]);
    expect(get("planning.alwaysHuman")).toBe(DEFAULT_ALWAYS_HUMAN);
  });
});

describe("Planprüfung: Ablauf", () => {
  it("Annahme: alle über der Schwelle, keine wichtigen Befunde → awaiting-approval, plan-ready erst danach", async () => {
    const h = await setup();
    const p = await project(h);
    const t = await h.task(p.id);
    const { planId } = await plan(h, t.id);
    expect((await h.getTask(t.id)).status).toBe("planning");
    expect(ofType(h.events, "plan.ready")).toHaveLength(0);
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined(); // der Planer wartet auf die Prüfer

    const [c1, c2] = await round(h, [{ score: 90, findings: [minor] }, { score: 85 }]);
    expect(c1?.planReview).toMatchObject({ planId, critic: 1, critics: 2, round: 1 });
    expect(c2?.planReview).toMatchObject({ planId, critic: 2, critics: 2, round: 1 });
    expect(c1?.run.phase).toBe("plan-review");
    expect(c1?.plans.at(-1)?.id).toBe(planId);

    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(ofType(h.events, "plan.ready")).toHaveLength(1);
    expect(transitions(h.events, t.id)).toContain("plan-ready→awaiting-approval");
    const v = await view(h, planId);
    expect(v).toMatchObject({ planId, status: "done", outcome: "accepted", critics: 2, threshold: 85, maxRounds: 2 });
    expect(v?.reviews.map((r) => [r.round, r.critic, r.score])).toEqual([[1, 1, 90], [1, 2, 85]]);
    expect((await h.quine.storage.plans.get(planId))?.approval).toBeUndefined();
  });

  it("ein Prüfer unter der Schwelle lehnt ab, auch wenn die anderen hoch bewerten (maxRounds 0)", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.maxRounds": 0 } });
    const t = await h.task(p.id);
    const { planId } = await plan(h, t.id);
    await round(h, [{ score: 100 }, { score: 84 }]);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    expect(await h.claim({ kinds: ["plan-review"] })).toBeUndefined();
    expect((await view(h, planId))?.outcome).toBe("human");
  });

  it("wichtiger Befund bei Punkten über der Schwelle verhindert die Annahme", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.maxRounds": 0, "planning.autoApprove.semiAuto": true } });
    const t = await h.task(p.id);
    await plan(h, t.id);
    await round(h, [{ score: 99, findings: [important] }, { score: 99 }]);
    // nicht automatisch freigegeben, obwohl der Schalter an ist
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
  });

  it("Runden: Überarbeitung mit den Befunden, zweite Prüfrunde, danach Mensch (maxRounds 1)", async () => {
    const h = await setup();
    const p = await project(h);
    const t = await h.task(p.id);
    const first = await plan(h, t.id);
    await round(h, [{ score: 60, findings: [important] }, { score: 90 }]);
    expect((await h.getTask(t.id)).status).toBe("planning");
    expect(await h.claim({ kinds: ["plan-review"] })).toBeUndefined();

    // Überarbeitung: Plan-Job mit den Befunden als Daten
    const rev = await h.claim({ kinds: ["plan"] });
    expect(rev?.revision).toMatchObject({ round: 1 });
    expect(rev?.revision?.reviews.map((r) => [r.critic, r.score])).toEqual([[1, 60], [2, 90]]);
    expect(rev?.revision?.reviews[0]?.findings[0]?.reason).toBe("Test fehlt");
    const done = await h.worker<{ planId: string }>(`/jobs/${rev?.job.id}/complete`, { lockToken: rev?.job.lockToken, result: { plan: { summary: "Plan 2", steps: ["a"], files: ["src/a.ts"] } } });
    expect(done.status).toBe(200);
    const second = done.json.planId;
    expect(second).not.toBe(first.planId);
    expect((await h.quine.storage.plans.get(first.planId))?.approval).toMatchObject({ by: "system", decision: "rejected" });
    expect(ofType(h.events, "plan.ready")).toHaveLength(0);

    // zweite Runde
    const claims = await round(h, [{ score: 70 }, { score: 95 }]);
    expect(claims[0]?.planReview).toMatchObject({ planId: second, critic: 1, round: 2 });
    // Runden aufgebraucht: kein weiterer Planer-Lauf, die Aufgabe wartet auf den Menschen
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(await h.claim()).toBeUndefined();
    expect(ofType(h.events, "plan.ready")).toHaveLength(1);
    const v = await view(h, second);
    expect(v?.reviews).toHaveLength(4);
    expect(v?.reviews.map((r) => r.round)).toEqual([1, 1, 2, 2]);
    expect(v?.outcome).toBe("human");
  });

  it("Überarbeitung, dann Annahme in Runde 2", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.critics": 1 } });
    const t = await h.task(p.id);
    await plan(h, t.id);
    await round(h, [{ score: 50, findings: [important] }]);
    await plan(h, t.id);
    await round(h, [{ score: 92 }]);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(Object.values(stateFile(h).tasks)[0]).toMatchObject({ status: "done", round: 2, outcome: "accepted" });
  });

  it("requiresHuman: keine Überarbeitung, auch wenn Runden übrig sind, und nie automatisch", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.autoApprove.semiAuto": true } });
    const t = await h.task(p.id);
    const { planId } = await plan(h, t.id);
    await round(h, [{ score: 40, requiresHuman: true, reason: "Betrifft Zahlungen" }, { score: 99 }]);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    const v = await view(h, planId);
    expect(v?.outcome).toBe("human");
    expect(v?.humanReasons.join(" ")).toContain("Betrifft Zahlungen");
  });

  it("requiresHuman bei hohen Punkten verhindert die automatische Freigabe", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.autoApprove.semiAuto": true } });
    const t = await h.task(p.id);
    await plan(h, t.id);
    await round(h, [{ score: 99, requiresHuman: true, reason: "bitte ansehen" }, { score: 99 }]);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
  });

  it("ungültiges Ergebnis (Score über 100, unbekanntes Feld): 400, Job bleibt gesperrt", async () => {
    const h = await setup();
    const p = await project(h);
    const t = await h.task(p.id);
    await plan(h, t.id);
    const claim = await h.claim({ kinds: ["plan-review"] });
    for (const bad of [{ score: 101 }, { score: 5.5 }, { score: 50, extra: 1 }, { findings: [{ severity: "x", file: "a", reason: "b" }] }]) {
      const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { planReview: bad } });
      expect(r.status).toBe(400);
    }
    expect((await h.getTask(t.id)).status).toBe("planning");
  });

  it("ohne Ergebnis oder ohne Punkte: nicht bestanden, keine Annahme", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.maxRounds": 0, "planning.critics": 1, "planning.autoApprove.semiAuto": true } });
    const t = await h.task(p.id);
    await plan(h, t.id);
    const claim = await h.claim({ kinds: ["plan-review"] });
    const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { summary: "x" } });
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
  });

  it("gescheiterter Prüfer-Lauf: nicht bestanden mit Hinweis, Mensch entscheidet, keine weitere Runde allein deswegen", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.autoApprove.semiAuto": true } });
    const t = await h.task(p.id);
    const { planId } = await plan(h, t.id);
    const claim = await h.claim({ kinds: ["plan-review"] });
    const f = await h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "Agent abgestürzt", retry: false });
    expect(f.status).toBe(200);
    expect((await h.getRun(claim?.run.id ?? "")).status).toBe("failed");
    expect((await h.getTask(t.id)).status).toBe("planning"); // der zweite Prüfer ist noch dran
    await critic(h, { score: 99 });
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(await h.claim()).toBeUndefined();
    const v = await view(h, planId);
    expect(v?.outcome).toBe("human");
    expect(v?.reviews[0]).toMatchObject({ critic: 1, notice: expect.stringContaining("Agent abgestürzt") });
    expect(v?.reviews[0]?.score).toBeUndefined();
  });

  it("Abbruch der Aufgabe während der Prüfung: Läufe abgebrochen, Zustand weg, keine weiteren Jobs", async () => {
    const h = await setup();
    const p = await project(h);
    const t = await h.task(p.id);
    await plan(h, t.id);
    const claim = await h.claim({ kinds: ["plan-review"] });
    expect((await h.api("POST", `/api/tasks/${t.id}/cancel`, {})).status).toBe(200);
    expect((await h.getRun(claim?.run.id ?? "")).status).toBe("cancelled");
    expect(await h.claim()).toBeUndefined();
    const late = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { planReview: { score: 99 } } });
    expect(late.status).toBe(409);
    expect((await h.getTask(t.id)).status).toBe("cancelled");
    await new Promise((r) => setTimeout(r, 20));
    expect(stateFile(h).tasks[t.id]).toBeUndefined();
  });

  it("pausiertes Projekt: kein Prüfer-Job; fortgesetzt geht es weiter", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "project.paused": true } });
    const t = await h.task(p.id);
    expect(await h.claim()).toBeUndefined();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "project.paused": false });
    await plan(h, t.id);
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "project.paused": true });
    expect(await h.claim({ kinds: ["plan-review"] })).toBeUndefined();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "project.paused": false });
    expect((await h.claim({ kinds: ["plan-review"] }))?.planReview?.critic).toBe(1);
  });

  it("maxParallelRuns: ein laufender Prüfer belegt den Platz", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.critics": 1 } });
    await h.api("PATCH", `/api/projects/${p.id}`, { maxParallelRuns: 1 });
    const t = await h.task(p.id);
    await plan(h, t.id);
    const t2 = await h.task(p.id, { title: "Zweite" });
    const claim = await h.claim({ kinds: ["plan-review"] });
    expect(claim?.task.id).toBe(t.id);
    // maxParallelRuns = 1: Für die zweite Aufgabe gibt es keinen Plan-Job, solange der Prüfer läuft
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    expect((await h.getTask(t2.id)).status).toBe("planning");
  });

  it("doppelte Meldung zählt nicht doppelt (Server-Dienst direkt)", async () => {
    const h = await setup();
    const p = await project(h, { settings: { "planning.critics": 1 } });
    const t = await h.task(p.id);
    const { planId } = await plan(h, t.id);
    const claim = await h.claim({ kinds: ["plan-review"] });
    const input = { taskId: t.id, planId, round: 1, critic: 1, runId: claim?.run.id ?? "", result: { score: 99 } };
    await h.quine.planReviews.complete(input);
    await h.quine.planReviews.complete(input);
    await h.quine.planReviews.recover();
    expect((await view(h, planId))?.reviews).toHaveLength(1);
    expect(ofType(h.events, "plan.ready")).toHaveLength(1);
    expect(transitions(h.events, t.id).filter((x) => x.startsWith("plan-ready"))).toHaveLength(1);
  });

  it("Neustart mitten in der Runde: ein Prüfer fehlt noch, der Zustand bleibt gültig", async () => {
    const h = await setup();
    const p = await project(h);
    const t = await h.task(p.id);
    const { planId } = await plan(h, t.id);
    await critic(h, OK); // Prüfer 1 fertig
    await h.quine.planReviews.recover(); // Neustart: nichts zu entscheiden, Runde unvollständig
    expect((await h.getTask(t.id)).status).toBe("planning");
    const next = await h.claim({ kinds: ["plan-review"] });
    expect(next?.planReview).toMatchObject({ planId, critic: 2, round: 1 });
  });
});

describe("Planprüfung: automatische Freigabe", () => {
  const accepted = [OK, OK];

  async function run(o: Opts, files?: string[]) {
    const h = await setup();
    const p = await project(h, o);
    const t = await h.task(p.id);
    const { planId } = await plan(h, t.id, files);
    await round(h, accepted);
    return { h, t, planId, task: await h.getTask(t.id), plan: (await h.quine.storage.plans.get(planId)) as Plan };
  }

  it("Halbautomatisch, Schalter an: freigegeben durch system, Aufgabe queued, Verlauf", async () => {
    const { task, plan: p, h, t } = await run({ automation: "semi-auto", settings: { "planning.autoApprove.semiAuto": true } });
    expect(task.status).toBe("queued");
    expect(p.approval).toMatchObject({ by: "system", decision: "approved", comment: "freigegeben durch Prüfer, Punkte 90/90" });
    expect(transitions(h.events, t.id)).toEqual(expect.arrayContaining(["plan-ready→awaiting-approval", "plan-approved→queued"]));
  });

  it("Halbautomatisch, Schalter aus: awaiting-approval, auch wenn der Autopilot-Schalter an ist", async () => {
    const { task, plan: p } = await run({ automation: "semi-auto", settings: { "planning.autoApprove.autopilot": true } });
    expect(task.status).toBe("awaiting-approval");
    expect(p.approval).toBeUndefined();
  });

  it("Autopilot, Schalter an: queued, freigegeben durch system", async () => {
    const { task, plan: p } = await run({ automation: "autopilot", settings: { "planning.autoApprove.autopilot": true } });
    expect(task.status).toBe("queued");
    expect(p.approval?.by).toBe("system");
  });

  it("Autopilot mit Prüfern, Schalter aus: awaiting-approval (nicht queued)", async () => {
    const { task, plan: p } = await run({ automation: "autopilot", settings: { "planning.autoApprove.semiAuto": true } });
    expect(task.status).toBe("awaiting-approval");
    expect(p.approval).toBeUndefined();
  });

  it("Vorschlag: nie automatisch, auch nicht mit beiden Schaltern", async () => {
    const { task } = await run({ automation: "suggest", settings: { "planning.autoApprove.autopilot": true, "planning.autoApprove.semiAuto": true } });
    expect(task.status).toBe("awaiting-approval");
  });

  it("alwaysHuman: Plan mit einer passenden Datei wird nie automatisch freigegeben", async () => {
    const { task, h, planId } = await run({ settings: { "planning.autoApprove.semiAuto": true } }, ["src/a.ts", "packages/plugin-sdk/src/index.ts"]);
    expect(task.status).toBe("awaiting-approval");
    const v = await view(h, planId);
    expect(v?.outcome).toBe("human");
    expect(v?.humanReasons.join(" ")).toContain("packages/plugin-sdk/src/index.ts");
  });

  it("alwaysHuman: Datei außerhalb der Muster → automatisch", async () => {
    const { task } = await run({ settings: { "planning.autoApprove.semiAuto": true } }, ["src/a.ts", "packages/plugin-sdk-extra/x.ts"]);
    expect(task.status).toBe("queued");
  });

  it("eigene alwaysHuman-Liste aus den Einstellungen gilt", async () => {
    const { task } = await run({ settings: { "planning.autoApprove.semiAuto": true, "planning.alwaysHuman": "src/**" } });
    expect(task.status).toBe("awaiting-approval");
  });

  it("Plan ohne Dateiliste: nie automatisch", async () => {
    const { task, h, planId } = await run({ settings: { "planning.autoApprove.semiAuto": true } }, []);
    expect(task.status).toBe("awaiting-approval");
    expect((await view(h, planId))?.humanReasons.join(" ")).toContain("keine Dateien");
  });
});

describe("Planprüfung: reine Funktionen", () => {
  const e = (over: Partial<PlanReviewEntry> & { critic: number }): PlanReviewEntry => ({ round: 1, planId: "p", findings: [], requiresHuman: false, at: "2026-12-10T00:00:00Z", score: 90, ...over });

  it("isAccepted: jeder Prüfer, kein Durchschnitt, fehlender Eintrag oder Score = nicht angenommen", () => {
    expect(isAccepted([e({ critic: 1 }), e({ critic: 2, score: 85 })], 1, 2, 85)).toBe(true);
    expect(isAccepted([e({ critic: 1, score: 100 }), e({ critic: 2, score: 84 })], 1, 2, 85)).toBe(false);
    expect(isAccepted([e({ critic: 1 })], 1, 2, 85)).toBe(false);
    const noScore: PlanReviewEntry = { ...e({ critic: 1 }) };
    delete noScore.score;
    expect(isAccepted([noScore], 1, 1, 0)).toBe(false);
    expect(isAccepted([e({ critic: 1, findings: [{ severity: "minor", file: "a", reason: "b" }] })], 1, 1, 85)).toBe(true);
    expect(isAccepted([e({ critic: 1, findings: [{ severity: "important", file: "a", reason: "b" }] })], 1, 1, 85)).toBe(false);
    expect(isAccepted([], 1, 0, 85)).toBe(false);
  });

  it("wantsRevision: nur bei gültiger Kritik, nie bei requiresHuman oder nur gescheiterten Läufen", () => {
    expect(wantsRevision([e({ critic: 1, score: 50 })], 1, 1, 85)).toBe(true);
    expect(wantsRevision([e({ critic: 1, score: 99, findings: [{ severity: "important", file: "a", reason: "b" }] })], 1, 1, 85)).toBe(true);
    expect(wantsRevision([e({ critic: 1, score: 50, requiresHuman: true })], 1, 1, 85)).toBe(false);
    const failed: PlanReviewEntry = { ...e({ critic: 1, notice: "gescheitert" }) };
    delete failed.score;
    expect(wantsRevision([failed], 1, 1, 85)).toBe(false);
  });

  it("alwaysHumanHits: Glob-Grenzen, Normalisierung, Groß-/Kleinschreibung, .., absolute Pfade", () => {
    const hits = (files: string[], globs = DEFAULT_ALWAYS_HUMAN) => alwaysHumanHits(files, globs);
    expect(hits(["packages/plugin-sdk/src/index.ts"])).toHaveLength(1);
    expect(hits(["packages/plugin-sdk-extra/x.ts", "packages/plugin-sdk"])).toEqual([]);
    expect(hits(["./.github/workflows/ci.yml"])).toHaveLength(1);
    expect(hits(["/AGENTS.md"])).toHaveLength(1);
    expect(hits(["agents.md"])).toHaveLength(1);
    expect(hits([".quine\\prompts\\planner.md"])).toHaveLength(1);
    expect(hits(["src//../AGENTS.md"])).toHaveLength(1); // `..` passt immer (im Zweifel Mensch)
    expect(hits(["src/a.ts", "docs/readme.md"])).toEqual([]);
    expect(hits(["src/a.ts"], "")).toEqual([]);
    expect(hits(["src/a/b.ts"], "src/*.ts")).toEqual([]);
    expect(hits(["src/a/b.ts"], "src/**/*.ts")).toHaveLength(1);
  });

  const base = { level: "semi-auto" as const, tracker: false, autopilotOn: false, semiAutoOn: true, accepted: true, files: ["src/a.ts"], alwaysHuman: DEFAULT_ALWAYS_HUMAN, requiresHuman: [] as string[] };

  it("autoApproveDecision je Stufe, Schalter und Tracker-Ausnahme", () => {
    expect(autoApproveDecision(base).approve).toBe(true);
    expect(autoApproveDecision({ ...base, semiAutoOn: false }).approve).toBe(false);
    expect(autoApproveDecision({ ...base, level: "autopilot", autopilotOn: true, semiAutoOn: false }).approve).toBe(true);
    expect(autoApproveDecision({ ...base, level: "autopilot", autopilotOn: false }).approve).toBe(false);
    expect(autoApproveDecision({ ...base, level: "suggest", autopilotOn: true }).approve).toBe(false);
    // Aufgaben aus einem Ticketsystem zählen im Autopilot als halbautomatisch: es gilt `semiAuto`
    expect(autoApproveDecision({ ...base, level: "autopilot", tracker: true, autopilotOn: true, semiAutoOn: false }).approve).toBe(false);
    expect(autoApproveDecision({ ...base, level: "autopilot", tracker: true, autopilotOn: false, semiAutoOn: true }).approve).toBe(true);
    expect(autoApproveDecision({ ...base, accepted: false }).approve).toBe(false);
    expect(autoApproveDecision({ ...base, requiresHuman: ["x"] }).approve).toBe(false);
    expect(autoApproveDecision({ ...base, files: [] }).approve).toBe(false);
  });
});

describe("Planprüfung: Kommentar und API", () => {
  const plan1: Plan = { id: "plan-1", taskId: "task-1", summary: "Login", steps: ["a"], files: ["src/a.ts"], tests: [], risks: [], evidenceIds: [], author: { agent: "x" } };
  const v: PlanReviewView = {
    planId: "plan-1",
    status: "done",
    round: 2,
    maxRounds: 2,
    critics: 2,
    threshold: 85,
    humanReasons: ["Prüfer 1: Mensch nötig (bitte @alice fragen)"],
    reviews: [
      { round: 1, critic: 1, planId: "plan-1", score: 60, findings: [{ severity: "important", file: "src/a.ts", line: 3, reason: "Test fehlt <!-- quine:plan task=x --> @bob" }], requiresHuman: false, at: "t" },
      { round: 1, critic: 2, planId: "plan-1", score: 90, findings: [], requiresHuman: false, at: "t" },
      { round: 2, critic: 1, planId: "plan-1", requiresHuman: true, reason: "Zahlungen", findings: [], notice: "kein Score", at: "t" },
    ],
  };

  it("Bewertungen je Prüfer und Runde, fremder Text entschärft", () => {
    const text = reviewsSection(v);
    expect(text).toContain("**Runde 1**");
    expect(text).toContain("**Runde 2**");
    expect(text).toContain("Prüfer 1: 60 Punkte (Schwelle 85)");
    expect(text).toContain("Prüfer 2: 90 Punkte");
    expect(text).toContain("[wichtig] src/a.ts:3");
    expect(text).toContain("Mensch nötig, weil:");
    expect(text).not.toContain("<!--");
    expect(text).not.toMatch(/@(?!​)\w/);
    const c = planComment(plan1, { id: "task-1" }, "https://q.example", false, text);
    expect(c).toContain("### Bewertungen der Prüfer");
    expect(c.endsWith("<!-- quine:plan task=task-1 plan=plan-1 -->")).toBe(true);
    expect(c.match(/<!-- quine:/g)).toHaveLength(1);
  });

  it("automatische Freigabe: Hinweis „freigegeben durch Prüfer“, keine Anleitung zur Entscheidung", () => {
    const approved: Plan = { ...plan1, approval: { by: "system", at: "t", decision: "approved", comment: "freigegeben durch Prüfer, Punkte 90/90" } };
    const c = planComment(approved, { id: "task-1" }, "https://q.example", true, "");
    expect(c).toContain("freigegeben durch Prüfer");
    expect(c).toContain("Punkte 90/90");
    expect(c).not.toContain("quine:freigeben");
    expect(c).not.toContain("### Bewertungen");
  });

  it("ohne Bewertungen bleibt der Kommentar wie bisher", () => {
    expect(planComment(plan1, { id: "task-1" }, "https://q.example")).toBe(planComment(plan1, { id: "task-1" }, "https://q.example", false, ""));
    expect(planComment(plan1, { id: "task-1" }, "https://q.example")).toContain("## Plan zur Freigabe");
  });

  it("GET /api/plans/:id/reviews: ohne Prüfung leer, unbekannter Plan 404", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const { plan: created } = await h.planned(t.id);
    const r = await h.api<{ review?: unknown }>("GET", `/api/plans/${created?.id}/reviews`);
    expect(r.status).toBe(200);
    expect(r.json.review).toBeUndefined();
    expect((await h.api("GET", "/api/plans/gibt-es-nicht/reviews")).status).toBe(404);
  });
});
