import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

/** PR-Gruppe (Entscheidung 0039, Baustein B): CI, Reparatur, Konflikte, „veraltet“ und gemeinsames Review je PR */

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const API_URL = "https://example.test/acme/api.git";
const green = (id: number): CheckRun => ({ id: String(id), name: `job-${id}`, status: "completed", conclusion: "success" });
const red = (id: number): CheckRun => ({ id: String(id), name: `build-${id}`, status: "completed", conclusion: "failure" });
const poll = (h: Harness) => h.quine.pullRequests.pollOnce();
const calls = (h: Harness, method: string) => h.scm.calls.filter((c) => c["method"] === method);
const commentsOn = (h: Harness, number: number) => calls(h, "comment").filter((c) => c["number"] === number).map((c) => String(c["body"]));
const set = async (h: Harness, projectId: string, values: Record<string, unknown>) => expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, values)).status).toBe(200);
const push = (taskId: string, repoId: string, commit: string) => ({ repoId, branch: `quine/${taskId}`, commit, files: ["src/x.ts"], warnings: [] as string[] });
const ciState = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")) as { tasks: Record<string, { handledCommits: Record<string, { state: string }>; conflictHeads: Record<string, string>; pendingFix?: { kind: string; repoId?: string; headSha: string } }> };

/** Beide PRs offen (#1 repo, #2 api), alles grün und mergebar; ohne Checks-Abweichungen */
async function open(settings: Record<string, unknown> = {}, extra: { scmWithCompare?: boolean; scmWithDiff?: boolean } = {}) {
  const h = await setup({ scmWithMerge: true, scmWithStaleness: true, scmWithoutRerun: true, ...extra });
  const p = await h.project({ automation: "autopilot" });
  await set(h, p.id, { "review.agent": "off", "merge.auto": false, "conflicts.autoResolve": true, ...settings });
  const t = await h.task(p.id, { title: "Login bauen", body: "" });
  await h.queued(t.id);
  expect((await h.api("PUT", `/api/projects/${p.id}/repos`, { repos: [{ id: "api", repoUrl: API_URL, scmPlugin: "@quine/plugin-scm-fake", mergeOrder: 1 }] })).status).toBe(200);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  const pushes = [push(t.id, "repo", SHA1), push(t.id, "api", SHA2)];
  const r = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { summary: "fertig", push: { branch: `quine/${t.id}`, commit: SHA1 }, files: ["src/x.ts"], pushes } });
  expect(r.status).toBe(200);
  h.scm.checks![1] = { headSha: SHA1, runs: [green(10)] };
  h.scm.checks![2] = { headSha: SHA2, runs: [green(20)] };
  h.scm.mergeable = { 1: true, 2: true };
  h.scm.files![1] = ["src/a.ts"];
  h.scm.files![2] = ["src/b.ts"];
  return { h, p, t };
}

describe("CI je PR", () => {
  it("ein roter PR im weiteren Repo löst eine Reparatur mit repoId aus, das grüne Repo bleibt unberührt", async () => {
    const c = await open();
    c.h.scm.checks![2] = { headSha: SHA2, runs: [red(20)] };
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).status).toBe("queued");
    const claim = await c.h.claim({ kinds: ["build"] });
    expect(claim?.fix).toMatchObject({ kind: "ci", repoId: "api", headSha: SHA2, attempt: 1 });
    const state = ciState(c.h).tasks[c.t.id];
    expect(Object.keys(state?.handledCommits ?? {})).toEqual([`api:${SHA2}`]);
  });

  it("gleiche SHA und gleiche PR-Nummer in zwei Repos kollidieren nicht (Zustand je <repoId>:<sha>)", async () => {
    const c = await open({ "ci.maxFixAttempts": 5 });
    // beide Repos rot am selben Kopf: das Haupt-Repo kommt zuerst dran, das zweite danach ohne dass der Merker des ersten es verdeckt
    c.h.scm.checks![1] = { headSha: SHA3, runs: [red(11)] };
    c.h.scm.checks![2] = { headSha: SHA3, runs: [red(21)] };
    await poll(c.h);
    const first = await c.h.claim({ kinds: ["build"] });
    expect(first?.fix).toMatchObject({ kind: "ci", repoId: "repo", headSha: SHA3 });
    expect(Object.keys(ciState(c.h).tasks[c.t.id]?.handledCommits ?? {})).toEqual([`repo:${SHA3}`]);
    // Reparatur des ersten Repos fertig (neuer Kopf), das zweite ist noch rot am alten Kopf
    c.h.scm.checks![1] = { headSha: SHA1, runs: [green(12)] };
    await c.h.worker(`/jobs/${first?.job.id}/complete`, { lockToken: first?.job.lockToken, result: { summary: "behoben", push: { branch: `quine/${c.t.id}`, commit: SHA1 }, files: ["a"], pushes: [push(c.t.id, "repo", SHA1)] } });
    await poll(c.h);
    const second = await c.h.claim({ kinds: ["build"] });
    expect(second?.fix).toMatchObject({ kind: "ci", repoId: "api", headSha: SHA3 });
    expect(Object.keys(ciState(c.h).tasks[c.t.id]?.handledCommits ?? {}).sort()).toEqual([`api:${SHA3}`, `repo:${SHA3}`]);
  });

  it("Reparatur im weiteren Repo: der Push dieses Repos ändert den Kopf; ohne neuen Kopf ist es ein Fehlschlag", async () => {
    const c = await open();
    c.h.scm.checks![2] = { headSha: SHA2, runs: [red(20)] };
    await poll(c.h);
    const claim = await c.h.claim({ kinds: ["build"] });
    const same = await c.h.worker<{ error?: { code: string } }>(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { summary: "x", push: { branch: `quine/${c.t.id}`, commit: SHA1 }, files: ["a"], pushes: [push(c.t.id, "api", SHA2)] } });
    expect(same.status).toBe(400);
    expect(same.json.error?.code).toBe("no_changes");
    const ok = await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { summary: "behoben", push: { branch: `quine/${c.t.id}`, commit: SHA3 }, files: ["a"], pushes: [push(c.t.id, "api", SHA3)] } });
    expect(ok.status).toBe(200);
    expect((await c.h.getTask(c.t.id)).status).toBe("in-review");
  });

  it("nur am Mitglied verhandelt: fehlt das Repo in der Gruppe (Ein-Repo-Projekt), bleibt der Schlüssel die bloße SHA", async () => {
    const h = await setup({ scmWithMerge: true, scmWithoutRerun: true });
    const p = await h.project({ automation: "autopilot" });
    await set(h, p.id, { "review.agent": "off", "merge.auto": false });
    const t = await h.task(p.id, { title: "x", body: "" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { push: { branch: `quine/${t.id}`, commit: SHA1 } } });
    h.scm.checks![1] = { headSha: SHA1, runs: [red(1)] };
    await poll(h);
    const fix = await h.claim({ kinds: ["build"] });
    expect(fix?.fix).toMatchObject({ kind: "ci", headSha: SHA1 });
    expect(fix?.fix).not.toHaveProperty("repoId");
    expect(Object.keys(ciState(h).tasks[t.id]?.handledCommits ?? {})).toEqual([SHA1]);
  });
});

describe("Konflikte und veraltet je PR", () => {
  it("Konflikt nur im weiteren Repo: Konflikt-Job mit repoId und dessen Basis, Kopf-Merker je Repo", async () => {
    const c = await open();
    c.h.scm.mergeable = { 1: true, 2: false };
    await poll(c.h);
    const claim = await c.h.claim({ kinds: ["build"] });
    expect(claim?.fix).toMatchObject({ kind: "conflict", repoId: "api", headSha: SHA2, base: "main" });
    expect(ciState(c.h).tasks[c.t.id]?.conflictHeads).toEqual({ [`api:${SHA2}`]: "requested" });
    // unverändert konfliktbehaftet nach dem Lauf ohne Push: Kommentar „bitte ansehen“ im PR des Repos (nicht im anderen)
    await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { summary: "x", fixOutcome: { kind: "unresolved", files: ["src/b.ts"], reason: "komplex" } } });
    expect(commentsOn(c.h, 2).some((t) => t.includes("Konflikt") && t.includes("nicht automatisch gelöst"))).toBe(true);
    expect(commentsOn(c.h, 1).some((t) => t.includes("nicht automatisch gelöst"))).toBe(false);
    expect(ciState(c.h).tasks[c.t.id]?.conflictHeads[`api:${SHA2}`]).toBe("commented");
  });

  it("veraltet nur im weiteren Repo: ein Nachzieh-Job mit repoId, nur einmal je Kopf", async () => {
    const c = await open({ "conflicts.autoResolve": false });
    c.h.scm.behind![2] = 3;
    c.h.scm.mainFiles![2] = ["src/b.ts"];
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).status).toBe("queued");
    const claim = await c.h.claim({ kinds: ["build"] });
    expect(claim?.fix).toMatchObject({ kind: "conflict", repoId: "api", headSha: SHA2, base: "main" });
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(JSON.parse(readFileSync(join(c.h.dataDir, "stale-branch.json"), "utf8")).tasks[`${c.t.id}:api`].heads).toEqual([SHA2]);
  });
});

describe("gemeinsames Review", () => {
  it("der review-Job nennt Köpfe und Basis aller Repos, das Ergebnis gilt für jeden Kopf; Kommentar je PR mit den Befunden des Repos", async () => {
    const c = await open({ "review.agent": "advise" });
    // der Push hat beide Köpfe vorgemerkt: ein Review-Job für die Gruppe
    const claim = await c.h.claim({ kinds: ["review"] });
    expect(claim?.review?.members).toEqual([
      { repoId: "repo", headSha: SHA1, base: "main" },
      { repoId: "api", headSha: SHA2, base: "main" },
    ]);
    const done = await c.h.worker(`/jobs/${claim?.job.id}/complete`, {
      lockToken: claim?.job.lockToken,
      result: { summary: "geprüft", review: { findings: [{ severity: "minor", file: "api:src/b.ts", line: 3, reason: "Name" }, { severity: "minor", file: "src/a.ts", reason: "Doku" }] } },
    });
    expect(done.status).toBe(200);
    expect(await c.h.quine.reviewAgent.reviewFor(c.t.id, SHA1)).toBeDefined();
    expect(await c.h.quine.reviewAgent.reviewFor(c.t.id, SHA2)).toBeDefined();
    const one = commentsOn(c.h, 1).find((t) => t.includes("quine:review"));
    const two = commentsOn(c.h, 2).find((t) => t.includes("quine:review"));
    expect(one).toContain("Doku");
    expect(one).not.toContain("Name");
    expect(two).toContain("Name");
    expect(two).toContain("src/b.ts:3");
    expect(two).not.toContain("api:src/b.ts");
    expect(two).not.toContain("Doku");
  });

  it("wichtiger Befund nur im weiteren Repo (review.agent = fix): Nachbesserung mit repoId und dessen Kopf", async () => {
    const c = await open({ "review.agent": "fix" });
    const claim = await c.h.claim({ kinds: ["review"] });
    await c.h.worker(`/jobs/${claim?.job.id}/complete`, {
      lockToken: claim?.job.lockToken,
      result: { summary: "geprüft", review: { findings: [{ severity: "important", file: "api:src/b.ts", reason: "kaputt" }] } },
    });
    expect((await c.h.getTask(c.t.id)).status).toBe("queued");
    const fix = await c.h.claim({ kinds: ["build"] });
    expect(fix?.fix).toMatchObject({ kind: "review-agent", repoId: "api", headSha: SHA2 });
  });

  it("wichtiger Befund in einem Repo blockiert Auto-Merge und Merge-Knopf der ganzen Gruppe", async () => {
    const c = await open({ "review.agent": "advise", "merge.auto": true });
    const claim = await c.h.claim({ kinds: ["review"] });
    await c.h.worker(`/jobs/${claim?.job.id}/complete`, {
      lockToken: claim?.job.lockToken,
      result: { summary: "geprüft", review: { findings: [{ severity: "important", file: "api:src/b.ts", reason: "kaputt" }] } },
    });
    await poll(c.h);
    expect(calls(c.h, "mergePullRequest")).toHaveLength(0);
    const result = await c.h.quine.changes.merge((await c.h.quine.storage.tasks.get(c.t.id))!, "tester");
    expect(result).toMatchObject({ kind: "blocked", code: "review-findings" });
    expect(calls(c.h, "mergePullRequest")).toHaveLength(0);
  });

  it("ohne Befunde mergt die Gruppe mit dem einen gemeinsamen Review (kein zweites Review für das weitere Repo nötig)", async () => {
    const c = await open({ "review.agent": "advise", "merge.auto": true });
    const claim = await c.h.claim({ kinds: ["review"] });
    await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { summary: "geprüft", review: { findings: [] } } });
    await poll(c.h);
    expect(calls(c.h, "mergePullRequest").map((x) => x["number"])).toEqual([1, 2]);
    expect((await c.h.getTask(c.t.id)).status).toBe("done");
  });
});

describe("gemeinsames Review mit review.deltaAfterMerge: bleibt wie heute", () => {
  const reviewState = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "review-agent.json"), "utf8")) as { tasks: Record<string, { pending?: string; reviewed: string[]; pendingDelta?: unknown; prHunks?: unknown }> };

  it("kein Hunk-Stand, kein Delta-Auftrag: ein fremder Kopf in der Gruppe löst weder Delta noch Übernahme aus; der Claim hat kein delta", async () => {
    const c = await open({ "review.agent": "advise", "review.deltaAfterMerge": true }, { scmWithCompare: true, scmWithDiff: true });
    const claim = await c.h.claim({ kinds: ["review"] });
    expect(claim?.review?.members).toHaveLength(2);
    expect(claim?.review?.delta).toBeUndefined();
    const done = await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { summary: "geprüft", review: { findings: [] } } });
    expect(done.status).toBe(200);
    // snapshotHunks speichert für Gruppen nichts
    expect(reviewState(c.h).tasks[c.t.id]?.prHunks).toBeUndefined();
    // fremder Kopf im Repo `repo`: reportHead kehrt für Gruppen zurück, kein Delta, kein neuer Vermerk
    c.h.scm.checks![1] = { headSha: SHA3, runs: [green(11)] };
    await poll(c.h);
    await poll(c.h);
    const state = reviewState(c.h).tasks[c.t.id];
    expect(state?.pendingDelta).toBeUndefined();
    expect(state?.prHunks).toBeUndefined();
    expect(state?.reviewed).not.toContain(SHA3);
    expect(await c.h.quine.reviewAgent.deltaFor(c.t.id, SHA3)).toBeUndefined();
    expect(commentsOn(c.h, 1).filter((b) => b.includes("quine:review-foreign"))).toHaveLength(0);
  });
});
