import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { pushResult, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const green = (id: number): CheckRun => ({ id: String(id), name: `job-${id}`, status: "completed", conclusion: "success" });
const poll = (h: Harness) => h.quine.pullRequests.pollOnce();
const set = async (h: Harness, projectId: string, values: Record<string, unknown>) => {
  expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, values)).status).toBe(200);
};

/** Aufgabe in `in-review` mit PR; `merge.auto` aus (Nachziehen läuft auch ohne). */
async function ready(over: Record<string, unknown> = {}, opts: { staleness?: boolean } = { staleness: true }) {
  const clock = { at: Date.parse("2026-12-12T22:00:00Z") };
  const h = await setup({ scmWithMerge: true, now: () => new Date(clock.at), ...(opts.staleness === false ? {} : { scmWithStaleness: true }) });
  const p = await h.project({ automation: "autopilot" });
  await set(h, p.id, { "review.agent": "advise", "conflicts.autoResolve": false, ...over });
  const t = await h.task(p.id, { title: "Login bauen" });
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  const r = await h.worker<{ pullRequest: { number: number } }>(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(t.id, { summary: "fertig" }) });
  const pr = r.json.pullRequest.number;
  h.scm.checks![pr] = { headSha: SHA1, runs: [green(pr)] };
  h.scm.mergeable ??= {};
  h.scm.mergeable[pr] = true;
  h.scm.files![pr] = ["src/a.ts"];
  return { h, p, t, pr, clock };
}

/** Nachgezogen: der Lauf ist durch, neuer Kopf SHA2, main ist drin */
async function pulled(c: Awaited<ReturnType<typeof ready>>) {
  c.h.scm.behind![c.pr] = 1;
  c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
  await poll(c.h);
  const claim = await c.h.claim({ kinds: ["build"] });
  await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(c.t.id, { push: { branch: `quine/${c.t.id}`, commit: SHA2 } }) });
  c.h.scm.behind![c.pr] = 0;
}
const notes = (h: Harness) => h.scm.calls.filter((x) => x["method"] === "comment" && String(x["body"]).includes("Keine Checks für Commit"));

describe("StaleBranch", () => {
  it("veraltet (Überschneidung): genau ein Nachzieh-Job, auch bei mehreren Runden, auch ohne merge.auto", async () => {
    const c = await ready();
    c.h.scm.behind![c.pr] = 2;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).status).toBe("queued");
    const claim = await c.h.claim({ kinds: ["build"] });
    expect(claim?.fix).toEqual({ kind: "conflict", attempt: 1, headSha: SHA1, base: "main" });
    await poll(c.h);
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await c.h.getTask(c.t.id)).stale).toEqual({ state: "updating" });
  });

  it("nach dem Push: wartet auf die CI des neuen Kopfs, dann grün", async () => {
    const c = await ready();
    c.h.scm.behind![c.pr] = 1;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
    await poll(c.h);
    const claim = await c.h.claim({ kinds: ["build"] });
    await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(c.t.id, { push: { branch: `quine/${c.t.id}`, commit: SHA2 } }) });
    c.h.scm.behind![c.pr] = 0;
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [{ id: "9", name: "ci", status: "in_progress" }] };
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toEqual({ state: "waiting-ci" });
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [green(9)] };
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toBeUndefined();
  });

  it("nachgezogen, danach Konflikt (dirty) ohne Checks: kein waiting-ci, Konflikt-Job wird vergeben", async () => {
    const c = await ready({ "conflicts.autoResolve": true });
    await pulled(c);
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [] };
    c.h.scm.mergeable![c.pr] = false;
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).not.toEqual({ state: "waiting-ci" });
    expect((await c.h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "conflict", headSha: SHA2, attempt: 2 });
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
  });

  it("veraltet und Konflikt zugleich: nur ein Job (Conflicts), kein zweiter vom Stale-Pfad", async () => {
    const c = await ready({ "conflicts.autoResolve": true });
    c.h.scm.behind![c.pr] = 1;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
    c.h.scm.mergeable![c.pr] = false;
    await poll(c.h);
    expect((await c.h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "conflict", attempt: 1 });
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
  });

  it("nachgezogen, keine Checks: vor der Frist waiting-ci, danach einmaliger Hinweis statt Warten", async () => {
    const c = await ready();
    await pulled(c);
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [] };
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toEqual({ state: "waiting-ci" });
    c.clock.at += 29 * 60_000;
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toEqual({ state: "waiting-ci" });
    expect(notes(c.h)).toHaveLength(0);
    c.clock.at += 2 * 60_000;
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toBeUndefined();
    expect(notes(c.h)).toHaveLength(1);
    await poll(c.h);
    await poll(c.h);
    expect(notes(c.h)).toHaveLength(1);
  });

  it("bestehende stale-branch.json ohne `phase` bleibt lesbar", async () => {
    const c = await ready();
    const file = join(c.h.dataDir, "stale-branch.json");
    writeFileSync(file, JSON.stringify({ tasks: { [c.t.id]: { heads: [SHA1], from: SHA1 } } }));
    c.h.scm.behind![c.pr] = 0;
    expect((await c.h.getTask(c.t.id)).stale).toBeUndefined();
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toBeUndefined();
  });

  it("gescheitert: Lauf ohne Push, grüne CI am alten Kopf → update-failed statt waiting-ci", async () => {
    const c = await ready();
    c.h.scm.behind![c.pr] = 1;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
    await poll(c.h);
    const claim = await c.h.claim({ kinds: ["build"] });
    await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(c.t.id, { summary: "nichts gepusht" }) });
    // Kopf bleibt SHA1, CI grün; der PR ist weiter veraltet
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toEqual({ state: "update-failed" });
    // Auch wenn der PR nicht mehr als veraltet gilt, bleibt es bei update-failed
    c.h.scm.behind![c.pr] = 0;
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toEqual({ state: "update-failed" });
  });

  it("CI fertig, rot: stale entfällt", async () => {
    const c = await ready();
    await pulled(c);
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [{ id: "9", name: "ci", status: "in_progress" }] };
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toEqual({ state: "waiting-ci" });
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [{ id: "9", name: "ci", status: "completed", conclusion: "failure" }] };
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).stale).toBeUndefined();
  });

  it("ohne Überschneidung (overlap) kein Job; always zieht trotzdem nach", async () => {
    const c = await ready();
    c.h.scm.behind![c.pr] = 3;
    c.h.scm.mainFiles![c.pr] = ["src/other.ts", "README.md"];
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
    await set(c.h, c.p.id, { "merge.updateBranch": "always" });
    await poll(c.h);
    expect((await c.h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "conflict" });
  });

  it("off stellt nichts ein und fragt den Hoster nicht", async () => {
    const c = await ready({ "merge.updateBranch": "off" });
    c.h.scm.behind![c.pr] = 3;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(c.h.scm.calls.some((x) => x["method"] === "staleness")).toBe(false);
  });

  it("abgeschnittene Liste: konservativ veraltet", async () => {
    const c = await ready();
    c.h.scm.behind![c.pr] = 1;
    c.h.scm.mainFiles![c.pr] = [];
    c.h.scm.stalenessTruncated = true;
    await poll(c.h);
    expect((await c.h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "conflict" });
  });

  it("fix.maxRuns begrenzt", async () => {
    const c = await ready({ "fix.maxRuns": 0 });
    c.h.scm.behind![c.pr] = 1;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
  });

  it("SCM ohne staleness: main ist weiter = veraltet", async () => {
    const c = await ready({}, { staleness: false });
    c.h.scm.behind![c.pr] = 1;
    await poll(c.h);
    expect((await c.h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "conflict" });
  });

  it("merge.auto wartet, solange nachgezogen wird", async () => {
    const c = await ready({ "merge.auto": true });
    await c.h.quine.reviewAgent.complete({ runId: "r1", taskId: c.t.id, commit: SHA1, result: { findings: [] } });
    c.h.scm.behind![c.pr] = 1;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
    await poll(c.h);
    await poll(c.h);
    expect(c.h.scm.calls.filter((x) => x["method"] === "mergePullRequest")).toHaveLength(0);
  });
});

describe("StaleBranch: sauberer Aktualisierungslauf (fix.freeCleanMerges)", () => {
  const runCleanUpdate = async (c: Awaited<ReturnType<typeof ready>>, commit: string, clean: boolean) => {
    c.h.scm.behind![c.pr] = 1;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
    await poll(c.h);
    const claim = await c.h.claim({ kinds: ["build"] });
    expect(claim?.fix).toMatchObject({ kind: "conflict" });
    const r = await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { ...pushResult(c.t.id, { push: { branch: `quine/${c.t.id}`, commit } }), ...(clean ? { mergedClean: true } : {}) } });
    expect(r.status).toBe(200);
    c.h.scm.behind![c.pr] = 0;
  };

  it("an: der saubere Lauf wird erstattet, Zähler je Art zählt zurück", async () => {
    const c = await ready({ "fix.freeCleanMerges": true });
    await runCleanUpdate(c, SHA2, true);
    expect(await c.h.quine.ci.taskState(c.t.id)).toMatchObject({ fixRuns: 0, runsByKind: { conflict: 0 } });
  });

  it("aus (Standard): derselbe Lauf zählt wie bisher", async () => {
    const c = await ready();
    await runCleanUpdate(c, SHA2, true);
    expect(await c.h.quine.ci.taskState(c.t.id)).toMatchObject({ fixRuns: 1, runsByKind: { conflict: 1 } });
  });

  it("an, aber ohne mergedClean (echte Auflösung): zählt weiter", async () => {
    const c = await ready({ "fix.freeCleanMerges": true });
    await runCleanUpdate(c, SHA2, false);
    expect(await c.h.quine.ci.taskState(c.t.id)).toMatchObject({ fixRuns: 1 });
  });
});

describe("StaleBranch: fix.reviewFirst (erst Befunde, dann main)", () => {
  const finding = { severity: "important" as const, file: "src/a.ts", line: 3, reason: "Test fehlt", scope: "plan" as const };
  const stale = (c: Awaited<ReturnType<typeof ready>>) => {
    c.h.scm.behind![c.pr] = 1;
    c.h.scm.mainFiles![c.pr] = ["src/a.ts"];
  };
  const withOpen = async (over: Record<string, unknown> = {}) => {
    const c = await ready({ "fix.reviewFirst": true, ...over });
    await c.h.quine.reviewAgent.complete({ runId: "r1", taskId: c.t.id, commit: SHA1, result: { findings: [finding] } });
    await set(c.h, c.p.id, { "review.agent": "fix" });
    return c;
  };
  const evaluate = async (c: Awaited<ReturnType<typeof ready>>, mergeable?: boolean, repoId?: string) => {
    const project = (await c.h.quine.uow.read.projects.get(c.p.id))!;
    const task = (await c.h.quine.uow.read.tasks.get(c.t.id))!;
    const scm = { staleness: async () => ({ headSha: SHA1, behindBy: 1, prFiles: ["src/a.ts"], mainFiles: ["src/a.ts"] }) };
    const entry = { name: "fake", scm, network: [], defaultBase: "main" } as never;
    return c.h.quine.staleBranch.evaluate(task, project, entry, { number: c.pr, url: "https://example.test/pr" }, mergeable, repoId);
  };

  it("an, veraltet, Befund offen: kein Lauf, Wartegrund", async () => {
    const c = await withOpen();
    stale(c);
    expect(await evaluate(c)).toMatchObject({ kind: "review-first", note: "" });
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await c.h.quine.ci.taskState(c.t.id))?.fixRuns ?? 0).toBe(0);
  });

  it("an, Befund danach erledigt (Review ohne Befunde): Aktualisierungs-Lauf", async () => {
    const c = await withOpen();
    stale(c);
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
    await c.h.quine.reviewAgent.complete({ runId: "r2", taskId: c.t.id, commit: SHA2, result: { findings: [] } });
    await poll(c.h);
    expect((await c.h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "conflict" });
  });

  it("an, pendingFix gesetzt: kein zusätzlicher Lauf", async () => {
    const c = await ready({ "fix.reviewFirst": true });
    stale(c);
    await c.h.quine.ci.updateTask(c.t.id, (t) => {
      t.pendingFix = { kind: "ci", attempt: 1, headSha: SHA1, failures: [] } as never;
    });
    expect(await evaluate(c)).toMatchObject({ kind: "review-first" });
    expect(await c.h.quine.ci.taskState(c.t.id)).toMatchObject({ fixRuns: 0 });
  });

  it("an, Gruppen-PR (Neben-Repo), Befund offen: kein Lauf, Wartegrund", async () => {
    const c = await withOpen();
    stale(c);
    expect(await evaluate(c, undefined, "api")).toMatchObject({ kind: "review-first" });
    expect((await c.h.quine.ci.taskState(c.t.id))?.fixRuns ?? 0).toBe(0);
  });

  it("aus: Lauf trotz offenem Befund wie bisher", async () => {
    const c = await withOpen({ "fix.reviewFirst": false });
    stale(c);
    await poll(c.h);
    expect((await c.h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "conflict" });
  });

  it("Konflikt (mergeable false) mit offenem Befund: StaleBranch stellt nichts ein", async () => {
    const c = await withOpen();
    stale(c);
    expect(await evaluate(c, false)).toMatchObject({ kind: "conflict" });
    expect((await c.h.quine.ci.taskState(c.t.id))?.fixRuns ?? 0).toBe(0);
  });

  it("Obergrenze erreicht und Befund offen: kein Nachziehen, Hinweis im Wartegrund", async () => {
    const c = await withOpen({ "fix.maxRuns": 0 });
    stale(c);
    const r = await evaluate(c);
    expect(r).toMatchObject({ kind: "review-first" });
    expect((r as { note: string }).note).toContain("keinem Lauf bearbeitet");
  });

  it("an, offener /quine-Auftrag ohne pendingFix: kein Lauf, nach Erledigung Lauf", async () => {
    const c = await ready({ "fix.reviewFirst": true });
    stale(c);
    await c.h.quine.reviewFeedback.importState({ [c.t.id]: { handled: {}, pending: [{ id: "issue:1", author: "anna", text: "bitte ändern", createdAt: "2026-12-12T22:00:00Z" }] } });
    expect(await c.h.quine.reviewFeedback.pendingOrders(c.t.id)).toBe(1);
    expect(await evaluate(c)).toMatchObject({ kind: "review-first", note: "" });
    expect((await c.h.quine.ci.taskState(c.t.id))?.fixRuns ?? 0).toBe(0);
    c.h.quine.staleBranch.setOrders({ pendingOrders: async () => 0 });
    expect(await evaluate(c)).toMatchObject({ kind: "updating" });
  });

  it("aus: offener /quine-Auftrag hält das Nachziehen nicht auf", async () => {
    const c = await ready();
    stale(c);
    await c.h.quine.reviewFeedback.importState({ [c.t.id]: { handled: {}, pending: [{ id: "issue:1", author: "anna", text: "x", createdAt: "2026-12-12T22:00:00Z" }] } });
    expect(await evaluate(c)).toMatchObject({ kind: "updating" });
  });

  it("an, Befund offen, aber review.agent = advise: kein dauerhaftes Blockieren", async () => {
    const c = await withOpen();
    await set(c.h, c.p.id, { "review.agent": "advise" });
    stale(c);
    expect(await evaluate(c)).toMatchObject({ kind: "updating" });
  });

  it("an, review.changes = auto: Befund außerhalb des Plans ⇒ Lauf, im Plan ⇒ Warten", async () => {
    const beyond = await withOpen({ "review.changes": "auto" });
    await beyond.h.quine.reviewAgent.complete({ runId: "r2", taskId: beyond.t.id, commit: SHA1, result: { findings: [{ ...finding, scope: "beyond" as const }] } });
    stale(beyond);
    expect(await evaluate(beyond)).toMatchObject({ kind: "updating" });
    const plan = await withOpen({ "review.changes": "auto" });
    stale(plan);
    expect(await evaluate(plan)).toMatchObject({ kind: "review-first" });
  });

  it("an, Nachbesserungsrunden verbraucht: Rückfall, Lauf wie bei Konflikten", async () => {
    const c = await withOpen();
    stale(c);
    expect(await evaluate(c)).toMatchObject({ kind: "review-first" });
    await set(c.h, c.p.id, { "review.fixRounds": 0 });
    expect(await evaluate(c)).toMatchObject({ kind: "updating" });
  });
});
