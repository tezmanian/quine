import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CiRepair } from "../src/ci-repair.js";
import { Conflicts } from "../src/conflicts.js";
import { TrackerRegistry } from "../src/intake.js";
import { silentLogger } from "../src/log.js";
import { pushResult, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);

const checks = (h: Harness, number: number, headSha: string): void => {
  (h.scm.checks ??= {})[number] = { headSha, runs: [] };
};
const mergeable = (h: Harness, number: number, value: boolean | undefined): void => {
  h.scm.mergeable ??= {};
  if (value === undefined) delete h.scm.mergeable[number];
  else h.scm.mergeable[number] = value;
};
const comments = (h: Harness) => h.scm.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"]));
const fixComments = (h: Harness) => comments(h).filter((b) => b.includes("quine:fix task="));
const poll = (h: Harness) => h.quine.pullRequests.pollOnce();
const ciJson = (h: Harness) => { try { return JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks as Record<string, Record<string, unknown>>; } catch { return {} as Record<string, Record<string, unknown>>; } };
const set = async (h: Harness, projectId: string, values: Record<string, unknown>) => {
  expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, values)).status).toBe(200);
};

/** Aufgabe bis `in-review` bringen (Autopilot), PR mit Kopf-Commit `SHA1`. */
async function inReview(h: Harness) {
  const p = await h.project({ automation: "autopilot" });
  const t = await h.task(p.id, { title: "Login bauen" });
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  const r = await h.worker<{ pullRequest: { number: number } }>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(t.id, { summary: "fertig" }) });
  if (r.status !== 200) throw new Error(`complete: ${r.status}`);
  const pr = r.json.pullRequest.number;
  checks(h, pr, SHA1);
  return { p, t, pr };
}

describe("Auslöser", () => {
  it("mergeable === false: einmal je Kopf-Commit ein Konflikt-Job (fix-requested, kind conflict), Plan bleibt", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    mergeable(h, pr, false);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.fix).toEqual({ kind: "conflict", attempt: 1, headSha: SHA1, base: "main" });
    expect((await h.quine.storage.jobs.get(claim?.job.id ?? ""))?.payload).toMatchObject({ fix: { kind: "conflict", base: "main" } });
    expect(ciJson(h)[t.id]).toMatchObject({ fixRuns: 1, conflictHeads: { [SHA1]: "requested" } });
    expect(ciJson(h)[t.id]?.["pendingFix"]).toBeUndefined();
  });

  it("derselbe Kopf nach dem Lauf weiter nicht mergebar: kein neuer Versuch, genau ein Kommentar „bitte ansehen“", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    mergeable(h, pr, false);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    const done = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { fixOutcome: { kind: "up-to-date" }, summary: "nichts zu tun" } });
    expect(done.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(fixComments(h)).toEqual([]); // up-to-date allein schreibt nichts
    await poll(h);
    await poll(h);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(fixComments(h)).toHaveLength(1);
    expect(fixComments(h)[0]).toContain("Bitte ansehen");
    expect(ciJson(h)[t.id]).toMatchObject({ fixRuns: 1, conflictHeads: { [SHA1]: "commented" } });
  });

  it("ein neuer Kopf darf einen neuen Versuch auslösen", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    mergeable(h, pr, false);
    await poll(h);
    const first = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${first?.job.id}/complete`, { lockToken: first?.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: SHA2 } }) });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(comments(h).some((b) => b.includes("Konflikt mit main gelöst (Merge-Commit 222222222222"))).toBe(true);
    checks(h, pr, SHA2);
    await poll(h);
    const second = await h.claim({ kinds: ["build"] });
    expect(second?.fix).toMatchObject({ kind: "conflict", attempt: 2, headSha: SHA2 });
  });

  it("conflicts.autoResolve aus: nichts", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t, pr } = await inReview(h);
    await set(h, p.id, { "conflicts.autoResolve": false });
    mergeable(h, pr, false);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(fixComments(h)).toEqual([]);
  });

  it("mergeable undefined oder true: nichts", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    await poll(h);
    mergeable(h, pr, true);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("ohne getChecks im SCM-Plugin löst nichts aus", async () => {
    const h = await setup();
    const { t, pr } = await inReview(h);
    mergeable(h, pr, false);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("Aufgabe nicht in-review: nichts", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    mergeable(h, pr, false);
    const task = (await h.quine.storage.tasks.get(t.id))!;
    const project = (await h.quine.storage.projects.get(task.projectId))!;
    await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t.id, "cancel", out));
    const entry = h.quine.pullRequests["deps"].scm.get(project.scmPlugin)!;
    await h.quine.conflicts.evaluate(task, project, entry, { number: pr, url: "x" }, false);
    expect(ciJson(h)[t.id]?.["pendingFix"]).toBeUndefined();
    expect(ciJson(h)[t.id]?.["conflictHeads"] ?? {}).toEqual({});
  });
});

describe("fix.maxRuns", () => {
  it("erreicht: Kommentar statt Job, einmal je Kopf", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t, pr } = await inReview(h);
    await set(h, p.id, { "fix.maxRuns": 1 });
    mergeable(h, pr, false);
    await poll(h);
    const first = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${first?.job.id}/complete`, { lockToken: first?.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: SHA2 } }) });
    checks(h, pr, SHA2);
    await poll(h);
    await poll(h);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(fixComments(h).filter((b) => b.includes("Obergrenze"))).toHaveLength(1);
  });

  it("0: kein Job, ein Kommentar", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t, pr } = await inReview(h);
    await set(h, p.id, { "fix.maxRuns": 0 });
    mergeable(h, pr, false);
    await poll(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(fixComments(h).filter((b) => b.includes("Obergrenze"))).toHaveLength(1);
  });

  it("die CI-Reparatur zählt mit, wird aber von fix.maxRuns nicht blockiert", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { p, t, pr } = await inReview(h);
    await set(h, p.id, { "fix.maxRuns": 0 });
    h.scm.checks![pr] = { headSha: SHA1, runs: [{ id: "1", name: "build", status: "completed", conclusion: "failure" }] };
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(ciJson(h)[t.id]).toMatchObject({ fixAttempts: 1, fixRuns: 1 });
  });
});

describe("Absturz zwischen Merker und Aktion", () => {
  it("pendingFix (conflict) wird nachgeholt", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    writeFileSync(
      join(h.dataDir, "ci.json"),
      JSON.stringify({ tasks: { [t.id]: { handledCommits: {}, fixAttempts: 0, fixRuns: 1, conflictHeads: { [SHA1]: "requested" }, pendingFix: { kind: "conflict", attempt: 1, headSha: SHA1, base: "main" } } } }),
    );
    const ci = new CiRepair({ uow: h.quine.uow, workflow: h.quine.workflow, settings: h.quine.settings, trackers: new TrackerRegistry(h.quine.host), dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    const conflicts = new Conflicts({ uow: h.quine.uow, ci, settings: h.quine.settings, scm: h.quine.pullRequests["deps"].scm, log: silentLogger });
    const task = (await h.quine.storage.tasks.get(t.id))!;
    const project = (await h.quine.storage.projects.get(task.projectId))!;
    await conflicts.evaluate(task, project, h.quine.pullRequests["deps"].scm.get(project.scmPlugin)!, { number: pr, url: "x" }, undefined);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(await ci.pendingFor(t.id)).toMatchObject({ kind: "conflict", attempt: 1, headSha: SHA1 });
  });
});

describe("Ergebnis ohne Push", () => {
  async function conflictJob(h: Harness) {
    const ctx = await inReview(h);
    mergeable(h, ctx.pr, false);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein Konflikt-Job");
    return { ...ctx, claim };
  }
  const complete = (h: Harness, claim: Awaited<ReturnType<typeof conflictJob>>["claim"], result: unknown) =>
    h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result });

  it("unresolved: Kommentar mit den Konfliktdateien, kein Push, Aufgabe in-review, kein zweiter Kommentar „bitte ansehen“", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, claim } = await conflictJob(h);
    const r = await complete(h, claim, { fixOutcome: { kind: "unresolved", files: ["src/a.ts", "src/`b`@x.ts"], reason: "Marker übrig" }, summary: "offen" });
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(1); // nur der erste Lauf
    const [text] = fixComments(h);
    expect(text).toContain("`src/a.ts`");
    expect(text).toContain("src/ b @");
    expect(text).toContain("nichts gepusht");
    await poll(h);
    await poll(h);
    expect(fixComments(h)).toHaveLength(1);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
  });

  it("up-to-date: Erfolg ohne Push, in-review, kein Kommentar", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, claim } = await conflictJob(h);
    const r = await complete(h, claim, { fixOutcome: { kind: "up-to-date" } });
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(fixComments(h)).toEqual([]);
    expect((await h.quine.storage.runs.get(claim.run.id))?.status).toBe("succeeded");
  });

  it("needs-plan: Kommentar, changes-requested → neuer Plan (Autopilot: queued), ohne Doppelereignis", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, claim } = await conflictJob(h);
    const events: string[] = [];
    h.quine.bus.onAny((e) => {
      if (e.type === "task.status" && e.taskId === t.id) events.push(`${e.via}:${e.status}`);
    });
    const r = await complete(h, claim, { fixOutcome: { kind: "needs-plan", text: "Braucht Änderungen im SDK @boss" } });
    expect(r.status).toBe(200);
    expect(events).toEqual(["run-succeeded:in-review", "changes-requested:queued"]);
    const note = comments(h).find((b) => b.includes("Änderungen angefordert"));
    expect(note).toContain("SDK @​boss");
    expect(note).toContain("quine:fix task=");
    expect((await h.getTask(t.id)).body).toContain("Änderungswunsch");
  });

  it("fixOutcome zusammen mit push oder ohne fix wird abgelehnt", async () => {
    const h = await setup({ scmWithChecks: true });
    const { claim } = await conflictJob(h);
    const both = await complete(h, claim, { ...pushResult(claim.task.id), fixOutcome: { kind: "up-to-date" } });
    expect(both.status).toBe(400);
  });

  it("branch-moved zusammen mit push wird abgelehnt (400), die Aufgabe bleibt running", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, claim } = await conflictJob(h);
    const r = await complete(h, claim, { ...pushResult(t.id), fixOutcome: { kind: "branch-moved" } });
    expect(r.status).toBe(400);
    expect((await h.getTask(t.id)).status).toBe("running");
  });

  it("branch-moved (Konflikt-Job): verworfen, in-review, Plan freigegeben, ein Kommentar, Kopf nicht commented, kein failed", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, claim } = await conflictJob(h);
    const events: string[] = [];
    h.quine.bus.onAny((e) => {
      if (e.type === "task.status" && e.taskId === t.id) events.push(`${e.via}:${e.status}`);
    });
    const r = await complete(h, claim, { fixOutcome: { kind: "branch-moved" }, summary: "Push abgelehnt" });
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(events).not.toContain("run-failed:failed");
    expect(events.some((e) => e.endsWith(":failed"))).toBe(false);
    const plans = await h.quine.storage.plans.list({ taskId: t.id });
    expect(plans.at(-1)?.approval?.decision).toBe("approved");
    expect(fixComments(h)).toHaveLength(1);
    expect(fixComments(h)[0]).toContain("Der Branch wurde inzwischen geändert; mein Lauf wurde verworfen.");
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(1);
    expect(Object.values(ciJson(h)[t.id]?.["conflictHeads"] as Record<string, string>)).not.toContain("commented");
    expect((await h.quine.storage.runs.get(claim.run.id))?.status).not.toBe("failed");
  });

  it("branch-moved (CI-Reparatur): Zähler unverändert, kein Kommentar „bitte ansehen“, in-review", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { t, pr } = await inReview(h);
    h.scm.checks![pr] = { headSha: SHA1, runs: [{ id: "1", name: "build", status: "completed", conclusion: "failure" }] };
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein CI-Job");
    const before = ciJson(h)[t.id];
    const r = await complete(h, claim, { fixOutcome: { kind: "branch-moved" } });
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(fixComments(h)).toHaveLength(1);
    expect(fixComments(h)[0]).toContain("mein Lauf wurde verworfen");
    expect(ciJson(h)[t.id]).toMatchObject({ fixAttempts: before?.["fixAttempts"], fixRuns: before?.["fixRuns"] });
  });

  it("Payload ohne kind (ältere Jobs) wird als ci gelesen", async () => {
    const h = await setup({ scmWithChecks: true });
    const { fixSchema } = await import("../src/ci-repair.js");
    expect(fixSchema.parse({ attempt: 1, headSha: SHA3, failures: [] })).toEqual({ kind: "ci", attempt: 1, headSha: SHA3, failures: [] });
    expect(fixSchema.safeParse({ kind: "conflict", attempt: 1, headSha: SHA3 }).success).toBe(false);
    void h;
  });

  it("kind review-agent (Entscheidung 0027, C): gültig, zu langer text und fehlende Felder werden abgelehnt", async () => {
    const { fixSchema } = await import("../src/ci-repair.js");
    const { MAX_REVIEW_TEXT } = await import("../src/quine-commands.js");
    const ok = { kind: "review-agent", attempt: 1, headSha: SHA3, text: "- [wichtig] a.ts: x", round: 1, rounds: 2 };
    expect(fixSchema.parse(ok)).toEqual(ok);
    expect(fixSchema.safeParse({ ...ok, text: "x".repeat(MAX_REVIEW_TEXT + 1) }).success).toBe(false);
    expect(fixSchema.safeParse({ ...ok, text: "" }).success).toBe(false);
    expect(fixSchema.safeParse({ ...ok, round: undefined }).success).toBe(false);
    expect(fixSchema.safeParse({ ...ok, headSha: "abc" }).success).toBe(false);
  });
});

describe("ohne Checks", () => {
  it("dirty und keine Check-Läufe für den Kopf: Konflikt-Job (kind conflict) wird trotzdem vergeben", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    (h.scm.checks ??= {})[pr] = { headSha: SHA1, runs: [] };
    mergeable(h, pr, false);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.fix).toMatchObject({ kind: "conflict", headSha: SHA1 });
    expect(ciJson(h)[t.id]).toMatchObject({ conflictHeads: { [SHA1]: "requested" } });
  });
});

describe("Zählung: saubere Merges (fix.freeCleanMerges)", () => {
  const sha = (i: number): string => i.toString(16).repeat(40).slice(0, 40);
  const complete = (h: Harness, claim: Awaited<ReturnType<Harness["claim"]>>, taskId: string, commit: string, extra: Record<string, unknown> = {}) =>
    h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { ...pushResult(taskId, { push: { branch: `quine/${taskId}`, commit } }), ...extra } });

  it("an: 7 saubere Konfliktläufe lassen die Grenze (6) frei, ein echter Konflikt zählt", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t, pr } = await inReview(h);
    await set(h, p.id, { "fix.freeCleanMerges": true });
    let head = SHA1;
    for (let i = 2; i <= 8; i++) {
      mergeable(h, pr, false);
      await poll(h);
      const claim = await h.claim({ kinds: ["build"] });
      expect(claim?.fix, `Lauf ${i - 1}`).toMatchObject({ kind: "conflict", headSha: head });
      expect((await complete(h, claim, t.id, sha(i), { mergedClean: true })).status).toBe(200);
      head = sha(i);
      checks(h, pr, head);
    }
    expect(await h.quine.ci.taskState(t.id)).toMatchObject({ fixRuns: 0, runsByKind: { conflict: 0 } });
    // ein echter Konflikt (ohne mergedClean) zählt weiter
    mergeable(h, pr, false);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.fix).toMatchObject({ kind: "conflict", attempt: 1 });
    await complete(h, claim, t.id, sha(9));
    expect(await h.quine.ci.taskState(t.id)).toMatchObject({ fixRuns: 1, runsByKind: { conflict: 1 } });
  });

  it("aus (Standard): saubere Läufe zählen, nach 6 Läufen kommt die Obergrenze", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    // Vier frühere saubere Läufe stehen direkt im Zustand (wie nach vier gezählten Läufen); die letzten zwei laufen komplett durch.
    await h.quine.ci.updateTask(t.id, (s) => {
      s.fixRuns = 4;
      s.runsByKind.conflict = 4;
    });
    let head = SHA1;
    for (let i = 2; i <= 3; i++) {
      mergeable(h, pr, false);
      await poll(h);
      const claim = await h.claim({ kinds: ["build"] });
      expect(claim?.fix).toMatchObject({ kind: "conflict" });
      await complete(h, claim, t.id, sha(i), { mergedClean: true });
      head = sha(i);
      checks(h, pr, head);
    }
    expect(await h.quine.ci.taskState(t.id)).toMatchObject({ fixRuns: 6, runsByKind: { conflict: 6 } });
    await poll(h);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(fixComments(h).some((b) => b.includes("Obergrenze"))).toBe(true);
  });

  it("Erstattung ist idempotent je Kopf (zweiter Aufruf ändert nichts)", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t, pr } = await inReview(h);
    await set(h, p.id, { "fix.freeCleanMerges": true });
    mergeable(h, pr, false);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    await complete(h, claim, t.id, SHA2, { mergedClean: true });
    expect(await h.quine.ci.refundRun(t.id, { kind: "conflict", headSha: SHA1 })).toBe(false);
    await h.quine.conflicts.refundCleanMerge(t.id, { kind: "conflict", headSha: SHA1 });
    expect((await h.quine.ci.taskState(t.id))?.fixRuns).toBe(0);
  });

  it("mergedClean bei einem Lauf ohne fix.kind conflict: 400", async () => {
    const h = await setup({ scmWithChecks: true });
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Login bauen" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { ...pushResult(t.id, { summary: "fertig" }), mergedClean: true } });
    expect(r.status).toBe(400);
  });
});

describe("Offene Review-Befunde (fix.reviewFirst)", () => {
  const finding = { severity: "important", file: "src/a.ts", line: 3, reason: "Test fehlt", scope: "plan" };
  /** Aufgabe in `in-review` mit gespeichertem Review (Befund offen); `review.agent` zuletzt auf `fix` */
  async function withFinding(reviewFirst: boolean, extra: Record<string, unknown> = {}) {
    const h = await setup({ scmWithChecks: true });
    const p = await h.project({ automation: "autopilot" });
    await set(h, p.id, { "review.agent": "advise", "fix.reviewFirst": reviewFirst, ...extra });
    const t = await h.task(p.id, { title: "Login bauen" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    const r = await h.worker<{ pullRequest: { number: number } }>(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(t.id, { summary: "fertig" }) });
    const pr = r.json.pullRequest.number;
    checks(h, pr, SHA1);
    const review = await h.claim({ kinds: ["review"] });
    expect((await h.worker(`/jobs/${review?.job.id}/complete`, { lockToken: review?.job.lockToken, result: { summary: "Review", review: { findings: [finding] } } })).status).toBe(200);
    await set(h, p.id, { "review.agent": "fix" });
    return { h, p, t, pr };
  }

  it("an: Konflikt + offener Befund → erst review-agent-Lauf, danach der Konfliktlauf auf dem neuen Kopf", async () => {
    const { h, t, pr } = await withFinding(true);
    mergeable(h, pr, false);
    await poll(h);
    const first = await h.claim({ kinds: ["build"] });
    expect(first?.fix).toMatchObject({ kind: "review-agent", headSha: SHA1 });
    expect(await h.quine.ci.taskState(t.id)).toMatchObject({ fixRuns: 1, conflictHeads: {}, runsByKind: { review: 1, conflict: 0 } });
    await h.worker(`/jobs/${first?.job.id}/complete`, { lockToken: first?.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: SHA2 } }) });
    checks(h, pr, SHA2);
    await poll(h);
    const second = await h.claim({ kinds: ["build"] });
    expect(second?.fix).toMatchObject({ kind: "conflict", headSha: SHA2 });
  });

  it("aus: Konfliktlauf wie bisher, offener Befund bleibt unberührt", async () => {
    const { h, pr } = await withFinding(false);
    mergeable(h, pr, false);
    await poll(h);
    expect((await h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "conflict", headSha: SHA1 });
  });

  it("Grenze erreicht, Befund nie bearbeitet: genau ein Kommentar je Kopf mit Befund und Läufen je Art", async () => {
    const { h, t, pr } = await withFinding(true, { "fix.maxRuns": 2 });
    await h.quine.ci.updateTask(t.id, (s) => {
      s.fixRuns = 2;
      s.runsByKind.conflict = 2;
    });
    mergeable(h, pr, false);
    await poll(h);
    await poll(h);
    await poll(h);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    const notes = fixComments(h).filter((b) => b.includes("von keinem Lauf bearbeitet"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("src/a.ts:3: Test fehlt");
    expect(notes[0]).toContain("Läufe: Konflikt 2, CI 0, Review 0");
    // neuer Kopf: genau ein weiterer Kommentar
    checks(h, pr, SHA2);
    await poll(h);
    await poll(h);
    expect(fixComments(h).filter((b) => b.includes("von keinem Lauf bearbeitet"))).toHaveLength(2);
  });

  it("aus: Kommentar bei erreichter Grenze ohne den Zusatz", async () => {
    const { h, t, pr } = await withFinding(false, { "fix.maxRuns": 1 });
    await h.quine.ci.updateTask(t.id, (s) => {
      s.fixRuns = 1;
    });
    mergeable(h, pr, false);
    await poll(h);
    expect(fixComments(h)).toHaveLength(1);
    expect(fixComments(h)[0]).not.toContain("keinem Lauf");
  });
});
