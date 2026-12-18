import { describe, expect, it, vi } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { limitFiles, parsePatch, ReviewChanges, splitRepo, type ChangesView, type MergeResult } from "../src/review-diff.js";
import { silentLogger } from "../src/log.js";
import { roleSetup } from "./roles-helpers.js";
import { pushResult, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const green = (id: number): CheckRun => ({ id: String(id), name: `job-${id}`, status: "completed", conclusion: "success" });

describe("parsePatch", () => {
  const mail = [
    "From 1234 Mon Sep 17 00:00:00 2001",
    "Subject: [PATCH] eins",
    "",
    "---",
    " a.ts | 2 +-",
    "",
    "diff --git a/a.ts b/a.ts",
    "index 1..2 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,2 +1,2 @@",
    " eins",
    "-zwei",
    "+drei",
    "-- ",
    "2.43.0",
    "",
    "From 5678 Mon Sep 17 00:00:00 2001",
    "Subject: [PATCH] zwei",
    "",
    "diff --git a/neu.ts b/neu.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/neu.ts",
    "@@ -0,0 +1 @@",
    "+neu",
    "\\ No newline at end of file",
    "diff --git a/alt.ts b/umbenannt.ts",
    "similarity index 90%",
    "rename from alt.ts",
    "rename to umbenannt.ts",
    "diff --git a/logo.png b/logo.png",
    "new file mode 100644",
    "Binary files /dev/null and b/logo.png differ",
    "-- ",
    "2.43.0",
    "",
  ].join("\n");

  it("zerlegt nach Dateien, zählt Zeilen und ignoriert den Anhang von format-patch", () => {
    const files = parsePatch(mail);
    expect(files.map((f) => [f.path, f.status, f.additions, f.deletions])).toEqual([
      ["a.ts", "modified", 1, 1],
      ["neu.ts", "added", 1, 0],
      ["umbenannt.ts", "renamed", 0, 0],
      ["logo.png", "added", 0, 0],
    ]);
    expect(files[0]?.patch).toBe("@@ -1,2 +1,2 @@\n eins\n-zwei\n+drei");
    expect(files[1]?.patch).toContain("\\ No newline at end of file");
    expect(files[2]?.previousPath).toBe("alt.ts");
    expect(files[3]?.binary).toBe(true);
  });

  it("eine gelöschte Zeile „- “ am Hunk-Ende wird nicht mit dem Anhang verwechselt", () => {
    const files = parsePatch("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1 @@\n a\n- \n-- \n2.43.0\n");
    expect(files[0]?.deletions).toBe(1);
    expect(files[0]?.patch).toBe("@@ -1,2 +1 @@\n a\n- ");
  });

  it("derselbe Pfad in mehreren Commits wird zusammengefasst", () => {
    const one = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n";
    const files = parsePatch(`${one}${one}`);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ additions: 2, deletions: 2 });
  });
});

describe("limitFiles", () => {
  const f = (path: string, patch?: string) => ({ path, status: "modified" as const, additions: 1, deletions: 0, ...(patch === undefined ? {} : { patch }) });
  it("kürzt je Datei, insgesamt und nach Dateizahl und meldet es", () => {
    const long = `@@ -1 +1 @@\n${"+x\n".repeat(100)}`;
    const out = limitFiles([f("a", long), f("b", long), f("c")], { files: 2, fileBytes: 50, totalBytes: 80 });
    expect(out.files).toHaveLength(2);
    expect(out.omittedFiles).toBe(1);
    expect(out.truncated).toBe(true);
    expect(out.files[0]?.truncated).toBe(true);
    expect(out.files.reduce((n, x) => n + Buffer.byteLength(x.patch ?? ""), 0)).toBeLessThanOrEqual(80);
  });
  it("ohne Überschreitung bleibt alles unverändert", () => {
    expect(limitFiles([f("a", "@@ -1 +1 @@\n+x")])).toEqual({ files: [f("a", "@@ -1 +1 @@\n+x")], truncated: false, omittedFiles: 0 });
  });
});

describe("splitRepo", () => {
  it("bekannter Präfix wählt das Repo, sonst das erste", () => {
    const known = new Set(["web", "api"]);
    expect(splitRepo("api:src/a.ts", known, "web")).toEqual({ repoId: "api", file: "src/a.ts" });
    expect(splitRepo("src/a.ts", known, "web")).toEqual({ repoId: "web", file: "src/a.ts" });
    expect(splitRepo("C:/x.ts", known, "web")).toEqual({ repoId: "web", file: "C:/x.ts" });
  });
});

const scmDiff = (headSha: string) => ({
  headSha,
  truncated: false,
  omittedFiles: 0,
  files: [
    { path: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "@@ -1,2 +1,2 @@\n x\n-y\n+z" },
    { path: "src/b.ts", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+b" },
  ],
});

async function addTask(h: Harness, p: { id: string }, head: string, title = "Login bauen") {
  const t = await h.task(p.id, { title });
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  const r = await h.worker<{ pullRequest: { number: number } }>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(t.id, { summary: "fertig" }) });
  if (r.status !== 200) throw new Error(`complete: ${r.status}`);
  const pr = r.json.pullRequest.number;
  h.scm.checks![pr] = { headSha: head, runs: [green(pr * 10)] };
  h.scm.mergeable ??= {};
  h.scm.mergeable[pr] = true;
  await h.quine.reviewAgent.complete({ runId: `review-${pr}`, taskId: t.id, commit: head, result: { findings: [] } });
  return { t, pr };
}

describe("GET /api/tasks/:id/changes", () => {
  it("Diff des Plugins, Befunde an Datei und Zeile, Rest unter allgemein, CI-Läufe", async () => {
    const h = await setup({ scmWithMerge: true, scmWithDiff: true });
    const p = await h.project({});
    const { t, pr } = await addTask(h, p, SHA1);
    h.scm.diffs = { [pr]: scmDiff(SHA1) };
    h.scm.checks![pr] = { headSha: SHA1, runs: [green(1), { id: "2", name: "test src/b.ts", status: "completed", conclusion: "failure" }] };
    await h.quine.reviewAgent.complete({
      runId: "r2",
      taskId: t.id,
      commit: SHA1,
      result: { findings: [{ severity: "important", file: "src/a.ts", line: 2, reason: "kaputt", scope: "plan" }, { severity: "minor", file: "gibt-es-nicht.ts", reason: "Stil" }, { severity: "minor", file: "", reason: "allgemein" }] },
    });
    const r = await h.api<ChangesView>("GET", `/api/tasks/${t.id}/changes`);
    expect(r.status).toBe(200);
    const repo = r.json.repos[0]!;
    expect(repo.source).toBe("scm");
    expect(repo.headSha).toBe(SHA1);
    expect(repo.pullRequest.number).toBe(pr);
    expect(repo.files.map((f) => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(repo.files[0]?.findings).toMatchObject([{ severity: "important", line: 2, scope: "plan", stale: false }]);
    expect(repo.general.map((g) => g.reason).sort()).toEqual(["Stil", "allgemein"]);
    expect(repo.review).toMatchObject({ commit: SHA1, stale: false });
    expect(repo.checks).toHaveLength(2);
    expect(repo.files[1]?.ci).toBe("failed");
    expect(repo.files[0]?.ci).toBeUndefined();
  });

  it("ein Review zu einem alten Kopf ist veraltet und steht unter allgemein", async () => {
    const h = await setup({ scmWithMerge: true, scmWithDiff: true });
    const p = await h.project({});
    const { t, pr } = await addTask(h, p, SHA1);
    await h.quine.reviewAgent.complete({ runId: "r2", taskId: t.id, commit: SHA1, result: { findings: [{ severity: "minor", file: "src/a.ts", line: 1, reason: "alt" }] } });
    h.scm.checks![pr] = { headSha: SHA2, runs: [green(1)] };
    h.scm.diffs = { [pr]: scmDiff(SHA2) };
    const repo = (await h.api<ChangesView>("GET", `/api/tasks/${t.id}/changes`)).json.repos[0]!;
    expect(repo.review).toMatchObject({ commit: SHA1, stale: true });
    expect(repo.files[0]?.findings).toEqual([]);
    expect(repo.general).toMatchObject([{ reason: "alt", stale: true }]);
  });

  it("ohne Methode und ohne Patch: nicht verfügbar mit Hinweis; Fehler des Hosters: Hinweis statt Fehler", async () => {
    const h = await setup({ scmWithMerge: true });
    const p = await h.project({});
    const { t } = await addTask(h, p, SHA1);
    const repo = (await h.api<ChangesView>("GET", `/api/tasks/${t.id}/changes`)).json.repos[0]!;
    expect(repo).toMatchObject({ source: "unavailable", note: "no-diff", files: [] });
    expect(repo.pullRequest.url).toMatch(/^https?:/);

    const h2 = await setup({ scmWithMerge: true, scmWithDiff: true });
    const p2 = await h2.project({});
    const b = await addTask(h2, p2, SHA1);
    h2.scm.diffError = "Hoster kaputt";
    const r2 = await h2.api<ChangesView>("GET", `/api/tasks/${b.t.id}/changes`);
    expect(r2.status).toBe(200);
    expect(r2.json.repos[0]).toMatchObject({ source: "unavailable", note: "scm-failed" });
  });

  it("Rückfall auf den Patch des letzten Laufs (mit gleicher Kürzung)", async () => {
    const h = await setup({ scmWithMerge: true });
    const p = await h.project({});
    const { t } = await addTask(h, p, SHA1);
    const run = (await h.quine.storage.runs.list({ taskId: t.id }))[0]!;
    const big = `@@ -0,0 +1,5000 @@\n${"+zeile\n".repeat(5000)}`;
    await h.quine.patches.save(run.id, Buffer.from(`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/big.txt b/big.txt\nnew file mode 100644\n--- /dev/null\n+++ b/big.txt\n${big}`));
    const repo = (await h.api<ChangesView>("GET", `/api/tasks/${t.id}/changes`)).json.repos[0]!;
    expect(repo.source).toBe("run-patch");
    expect(repo.files.map((f) => f.path)).toEqual(["src/a.ts", "big.txt"]);
    expect(repo.files[0]?.additions).toBe(1);
  });

  it("Aufgabe ohne PR: leere Liste; unbekannte Aufgabe: 404", async () => {
    const h = await setup({ scmWithMerge: true });
    const p = await h.project({});
    const t = await h.task(p.id, { title: "x" });
    expect((await h.api<ChangesView>("GET", `/api/tasks/${t.id}/changes`)).json.repos).toEqual([]);
    expect((await h.api("GET", "/api/tasks/gibt-es-nicht/changes")).status).toBe(404);
  });

  it("Betrachter dürfen den Reiter sehen", async () => {
    const r = await roleSetup({ scmWithMerge: true, scmWithDiff: true });
    const p = await r.h.project({});
    const { t, pr } = await addTask(r.h, p, SHA1);
    r.h.scm.diffs = { [pr]: scmDiff(SHA1) };
    expect((await r.as.viewer("GET", `/api/tasks/${t.id}/changes`)).status).toBe(200);
  });
});

describe("PR-Gruppe (Entscheidung 0039)", () => {
  it("gliedert Dateien nach Repo und verteilt Befunde nach Präfix", async () => {
    const files = (path: string) => [{ path, status: "modified" as const, additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+x" }];
    const scm = {
      getPullRequestDiff: async (url: string) => ({ headSha: url.endsWith("web") ? SHA1 : SHA2, truncated: false, omittedFiles: 0, files: files(url.endsWith("web") ? "src/w.ts" : "src/s.ts") }),
    };
    const review = { taskId: "t", commit: SHA1, at: "2026-12-12T10:00:00Z", findings: [{ severity: "important" as const, file: "api:src/s.ts", line: 1, reason: "a" }, { severity: "minor" as const, file: "src/w.ts", line: 1, reason: "w" }] };
    const changes = new ReviewChanges({
      storage: {
        runs: { list: async () => [] },
        projects: { get: async () => ({ id: "p", scmPlugin: "x", repoUrl: "https://h/web" }) },
      } as never,
      scm: { get: () => ({ name: "x", scm: scm as never, network: [], defaultBase: "main" }) },
      reviewAgent: { reviewFor: async (_t: string, c: string) => (c === SHA1 ? review : undefined), latestFor: async () => review },
      patches: { info: async () => null, read: () => { throw new Error("nie"); } },
      group: async () => [
        { repoId: "web", repoUrl: "https://h/web", number: 1, url: "https://h/web/pull/1" },
        { repoId: "api", repoUrl: "https://h/api", number: 2, url: "https://h/api/pull/2" },
      ],
      log: silentLogger,
    });
    const view = await changes.view({ id: "t", projectId: "p" } as never);
    expect(view.repos.map((r) => [r.repoId, r.files.map((f) => f.path)])).toEqual([["web", ["src/w.ts"]], ["api", ["src/s.ts"]]]);
    expect(view.repos[0]?.files[0]?.findings.map((f) => f.reason)).toEqual(["w"]);
    expect(view.repos[1]?.files[0]?.findings.map((f) => f.reason)).toEqual([]);
    // das Review gehört zu SHA1: im Repo api (Kopf SHA2) ist es veraltet, der Befund steht unter allgemein
    expect(view.repos[1]?.general.map((f) => [f.reason, f.stale])).toEqual([["a", true]]);
  });

  it("mergt erst, wenn alle PRs geprüft sind (kein Teil-Merge), und bringt nur den letzten nach done", async () => {
    const calls: string[] = [];
    const seenMerges: number[] = [];
    const ok = (n: number) => ({ kind: "merged" as const, sha: `sha${n}` });
    const mergeByHand = vi.fn(async (_t: unknown, project: { repoUrl: string }, _e: unknown, pr: { number: number }, _by: string, opts: { dryRun?: boolean; finalize?: boolean; merges?: number }) => {
      if (opts.dryRun) seenMerges.push(opts.merges ?? 0);
      calls.push(`${project.repoUrl}#${pr.number}:${opts.dryRun ? "dry" : opts.finalize === false ? "merge" : "final"}`);
      if (pr.number === 2 && opts.dryRun && blockSecond) return { kind: "blocked" as const, code: "ci-failed" as const, text: "rot" };
      return opts.dryRun ? { kind: "ready" as const, headSha: "h" } : ok(pr.number);
    });
    let blockSecond = true;
    const changes = new ReviewChanges({
      storage: { runs: { list: async () => [] }, projects: { get: async () => ({ id: "p", scmPlugin: "x", repoUrl: "https://h/web" }) } } as never,
      scm: { get: () => ({ name: "x", scm: {} as never, network: [], defaultBase: "main" }) },
      reviewAgent: { reviewFor: async () => undefined, latestFor: async () => undefined },
      patches: { info: async () => null, read: () => { throw new Error("nie"); } },
      autoMerge: { mergeByHand } as never,
      group: async () => [
        { repoId: "web", repoUrl: "https://h/web", number: 1, url: "u1" },
        { repoId: "api", repoUrl: "https://h/api", number: 2, url: "u2" },
      ],
      log: silentLogger,
    });
    const blocked = (await changes.merge({ id: "t", projectId: "p" } as never, "mia")) as Extract<MergeResult, { kind: "blocked" }>;
    expect(blocked).toMatchObject({ kind: "blocked", code: "ci-failed", merged: [] });
    expect(blocked.text).toContain("api #2");
    expect(calls.every((c) => c.endsWith(":dry"))).toBe(true);
    expect(seenMerges).toEqual([2, 2]);
    calls.length = 0;
    blockSecond = false;
    const done = await changes.merge({ id: "t", projectId: "p" } as never, "mia");
    expect(done).toMatchObject({ kind: "merged", merged: [{ repoId: "web", number: 1 }, { repoId: "api", number: 2 }] });
    expect(calls).toEqual(["https://h/web#1:dry", "https://h/api#2:dry", "https://h/web#1:merge", "https://h/api#2:final"]);
  });
});

describe("POST /api/tasks/:id/merge", () => {
  const ready = async () => {
    const r = await roleSetup({ scmWithMerge: true });
    const p = await r.h.project({ automation: "autopilot" });
    expect((await r.h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise", "conflicts.autoResolve": false })).status).toBe(200);
    const { t, pr } = await addTask(r.h, p, SHA1);
    return { r, p, t, pr };
  };
  const merges = (h: Harness) => h.scm.calls.filter((c) => c["method"] === "mergePullRequest");

  it("nur Maintainer: Mitglied und Betrachter bekommen 403, ohne Merge", async () => {
    const { r, t } = await ready();
    expect((await r.as.member("POST", `/api/tasks/${t.id}/merge`, {})).status).toBe(403);
    expect((await r.as.viewer("POST", `/api/tasks/${t.id}/merge`, {})).status).toBe(403);
    expect(merges(r.h)).toHaveLength(0);
  });

  it("Maintainer: Squash mit erwartetem Kopf, Aufgabe done, Verlauf und Audit nennen den Benutzer", async () => {
    const { r, t, pr } = await ready();
    const reply = await r.as.maintainer<{ merged: { number: number; sha: string }[] }>("POST", `/api/tasks/${t.id}/merge`, { heads: { [t.projectId]: SHA1 } });
    expect(reply.status).toBe(200);
    expect(reply.json.merged).toMatchObject([{ number: pr }]);
    expect(merges(r.h)).toHaveLength(1);
    expect(merges(r.h)[0]).toMatchObject({ number: pr, opts: { method: "squash", expectedHeadSha: SHA1 } });
    expect(String((merges(r.h)[0]!["opts"] as { title: string }).title)).toMatch(new RegExp(`\\(#${pr}\\)$`));
    expect((await r.h.getTask(t.id)).status).toBe("done");
    const audited = (await r.h.quine.audit.list({ action: "pr.merge" })).entries;
    expect(audited).toHaveLength(1);
    expect(audited[0]?.actor.id).toBe(r.ids.maintainer);
    expect(audited[0]?.result).toBe("ok");
  });

  it("rote CI, wichtiger Befund, Änderungswunsch und neuer Kopf: 409 mit Grund, kein Merge", async () => {
    const red = await ready();
    red.r.h.scm.checks![red.pr] = { headSha: SHA1, runs: [{ id: "1", name: "x", status: "completed", conclusion: "failure" }] };
    const a = await red.r.as.maintainer<{ error: { code: string; message: string } }>("POST", `/api/tasks/${red.t.id}/merge`, {});
    expect(a.status).toBe(409);
    expect(a.json.error.code).toBe("merge_blocked");
    expect(a.json.error.message).toContain("CI");
    expect(merges(red.r.h)).toHaveLength(0);

    const imp = await ready();
    await imp.r.h.quine.reviewAgent.complete({ runId: "r-imp", taskId: imp.t.id, commit: SHA1, result: { findings: [{ severity: "important", file: "a.ts", reason: "kaputt" }] } });
    expect((await imp.r.as.maintainer("POST", `/api/tasks/${imp.t.id}/merge`, {})).status).toBe(409);

    const cr = await ready();
    (cr.r.h.scm.reviews ??= {})[cr.pr] = [{ id: "9", author: "alice", kind: "review", state: "changes_requested", body: "nein", createdAt: new Date().toISOString() }];
    const c = await cr.r.as.maintainer<{ error: { message: string } }>("POST", `/api/tasks/${cr.t.id}/merge`, {});
    expect(c.status).toBe(409);
    expect(c.json.error.message).toContain("alice");

    const moved = await ready();
    const d = await moved.r.as.maintainer<{ error: { message: string } }>("POST", `/api/tasks/${moved.t.id}/merge`, { heads: { [moved.t.projectId]: SHA2 } });
    expect(d.status).toBe(409);
    expect(d.json.error.message).toContain("neuer Kopf");
    for (const x of [imp, cr, moved]) expect(merges(x.r.h)).toHaveLength(0);
  });

  it("Merge von Hand nach sauberer Übernahme (markReviewedUnchanged): kein review-invalid, Merge mit dem neuen Kopf", async () => {
    const { r, t, pr } = await ready();
    r.h.scm.checks![pr] = { headSha: SHA2, runs: [green(pr * 10 + 1)] };
    expect(await r.h.quine.reviewAgent.markReviewedUnchanged(t.id, SHA2, SHA1)).toBe(true);
    const reply = await r.as.maintainer("POST", `/api/tasks/${t.id}/merge`, { heads: { [t.projectId]: SHA2 } });
    expect(reply.status).toBe(200);
    expect(merges(r.h)).toHaveLength(1);
    expect(merges(r.h)[0]).toMatchObject({ number: pr, opts: { expectedHeadSha: SHA2 } });
  });

  it("Merge von Hand: ein ungültiger Vorgänger wird nicht übernommen, kein Merge", async () => {
    const { r, t, pr } = await ready();
    await r.h.quine.reviewAgent.complete({ runId: "r-bad", taskId: t.id, commit: SHA1, result: { notice: "Datei fehlte" } });
    r.h.scm.checks![pr] = { headSha: SHA2, runs: [green(pr * 10 + 1)] };
    await r.h.quine.reviewAgent.markReviewedUnchanged(t.id, SHA2, SHA1);
    const reply = await r.as.maintainer<{ error: { code: string; message: string } }>("POST", `/api/tasks/${t.id}/merge`, { heads: { [t.projectId]: SHA2 } });
    expect(reply.status).toBe(409);
    expect(reply.json.error.code).toBe("merge_blocked");
    expect(merges(r.h)).toHaveLength(0);
  });

  it("Tageslimit und merge.alwaysHuman gelten wie beim Auto-Merge", async () => {
    const { r, p, t, pr } = await ready();
    r.h.scm.files = { [pr]: ["docs/decisions/0030-x.md"] };
    const a = await r.as.maintainer<{ error: { message: string } }>("POST", `/api/tasks/${t.id}/merge`, {});
    expect(a.status).toBe(409);
    expect(a.json.error.message).toContain("merge.alwaysHuman");
    r.h.scm.files = { [pr]: ["src/a.ts"] };
    expect((await r.h.api("PATCH", `/api/projects/${p.id}/settings`, { "merge.maxPerDay": 1 })).status).toBe(200);
    expect((await r.as.maintainer("POST", `/api/tasks/${t.id}/merge`, {})).status).toBe(200);
    const second = await addTask(r.h, p, SHA2, "Zweite");
    const b = await r.as.maintainer<{ error: { message: string } }>("POST", `/api/tasks/${second.t.id}/merge`, {});
    expect(b.status).toBe(409);
    expect(b.json.error.message).toContain("Tageslimit");
  });

  it("PR-Gruppe: das Tageslimit gilt für alle PRs zusammen (Dry-Run mit merges), kein Teil-Merge", async () => {
    const { r, p, t, pr } = await ready();
    expect((await r.h.api("PATCH", `/api/projects/${p.id}/settings`, { "merge.maxPerDay": 1 })).status).toBe(200);
    const project = (await r.h.quine.uow.read.projects.get(t.projectId))!;
    const group = [{ repoId: p.id, repoUrl: project.repoUrl, number: pr, url: "u" }, { repoId: "zweites", repoUrl: project.repoUrl, number: pr, url: "u" }];
    (r.h.quine.changes as unknown as { deps: { group?: () => Promise<typeof group> } }).deps.group = async () => group;
    const out = await r.as.maintainer<{ error: { code: string; message: string } }>("POST", `/api/tasks/${t.id}/merge`, {});
    expect(out.status).toBe(409);
    expect(out.json.error.message).toContain("Tageslimit");
    expect(merges(r.h)).toHaveLength(0);
    // ein PR allein passt noch unter das Limit
    group.pop();
    expect((await r.as.maintainer("POST", `/api/tasks/${t.id}/merge`, {})).status).toBe(200);
  });

  it("merge.maxPerDay = 0 sperrt das Mergen von Hand, auch bei einer PR-Gruppe (kein Teil-Merge)", async () => {
    const { r, p, t, pr } = await ready();
    expect((await r.h.api("PATCH", `/api/projects/${p.id}/settings`, { "merge.maxPerDay": 0 })).status).toBe(200);
    const a = await r.as.maintainer<{ error: { message: string } }>("POST", `/api/tasks/${t.id}/merge`, {});
    expect(a.status).toBe(409);
    expect(a.json.error.message).toContain("merge.maxPerDay");
    expect(merges(r.h)).toHaveLength(0);
    const project = (await r.h.quine.uow.read.projects.get(t.projectId))!;
    const group = [{ repoId: p.id, repoUrl: project.repoUrl, number: pr, url: "u" }, { repoId: "zweites", repoUrl: project.repoUrl, number: pr, url: "u" }];
    (r.h.quine.changes as unknown as { deps: { group?: () => Promise<typeof group> } }).deps.group = async () => group;
    const b = await r.as.maintainer<{ error: { message: string } }>("POST", `/api/tasks/${t.id}/merge`, {});
    expect(b.status).toBe(409);
    expect(b.json.error.message).toContain("merge.maxPerDay");
    expect(merges(r.h)).toHaveLength(0);
  });
});
