import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

/** PR-Gruppe über mehrere Repos (Entscheidung 0039, Baustein B): PRs öffnen, verlinken, abfragen, in Reihenfolge mergen, stoppen */

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const API_URL = "https://example.test/acme/api.git";
const MAIN_URL = "https://example.test/repo.git";
const green = (id: number): CheckRun => ({ id: String(id), name: `job-${id}`, status: "completed", conclusion: "success" });
const poll = (h: Harness) => h.quine.pullRequests.pollOnce();
const calls = (h: Harness, method: string) => h.scm.calls.filter((c) => c["method"] === method);
const commentsOn = (h: Harness, number: number) => calls(h, "comment").filter((c) => c["number"] === number).map((c) => String(c["body"]));
const mergeOrder = (h: Harness): number[] => calls(h, "mergePullRequest").map((c) => Number(c["number"]));
const set = async (h: Harness, projectId: string, values: Record<string, unknown>) => expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, values)).status).toBe(200);
const groupFile = (h: Harness, projectId: string) => JSON.parse(readFileSync(join(h.dataDir, "projects", projectId, "pr-groups.json"), "utf8")) as { version: number; tasks: Record<string, { status: string; members: { repoId: string; number: number }[]; merged: { repoId: string }[]; reason?: string }> };

const push = (taskId: string, repoId: string, commit: string, files: string[]) => ({ repoId, branch: `quine/${taskId}`, commit, files, warnings: [] as string[] });

/** Projekt mit dem Repo `api` (mergeOrder 1) und eine Aufgabe, deren Build-Job fertig zum Abschluss ist */
async function building(over: Record<string, unknown> = {}) {
  const h = await setup({ scmWithMerge: true });
  const p = await h.project({ automation: "autopilot" });
  await set(h, p.id, { "review.agent": "off", "merge.auto": false, "conflicts.autoResolve": false, ...over });
  const t = await h.task(p.id, { title: "Login bauen", body: "" });
  await h.queued(t.id);
  // Der Plan (ohne Repo-Präfixe) ist durch; ab jetzt hat das Projekt ein weiteres Repo
  expect((await h.api("PUT", `/api/projects/${p.id}/repos`, { repos: [{ id: "api", repoUrl: API_URL, scmPlugin: "@quine/plugin-scm-fake", mergeOrder: 1 }] })).status).toBe(200);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  const finish = (pushes: ReturnType<typeof push>[]) =>
    h.worker<{ pullRequest?: { number: number }; error?: { code: string; message: string } }>(`/jobs/${claim.job.id}/complete`, {
      lockToken: claim.job.lockToken,
      result: { summary: "fertig", push: { branch: `quine/${t.id}`, commit: pushes[0]?.commit }, files: pushes[0]?.files, pushes },
    });
  return { h, p, t, claim, finish };
}

/** Beide PRs sind offen (#1 repo, #2 api), CI grün, mergebar */
async function open(over: Record<string, unknown> = {}) {
  const b = await building(over);
  const r = await b.finish([push(b.t.id, "repo", SHA1, ["src/a.ts"]), push(b.t.id, "api", SHA2, ["src/b.ts"])]);
  expect(r.status).toBe(200);
  b.h.scm.checks![1] = { headSha: SHA1, runs: [green(10)] };
  b.h.scm.checks![2] = { headSha: SHA2, runs: [green(20)] };
  b.h.scm.mergeable = { 1: true, 2: true };
  return { ...b, response: r };
}

describe("PR je Repo öffnen und verlinken", () => {
  it("öffnet einen PR je Repo mit URL und SCM des Repos, Run.pullRequest = Haupt-Repo, Gruppe in pr-groups.json", async () => {
    const { h, p, t, claim, response } = await open();
    const opened = calls(h, "openPullRequest").map((c) => (c["input"] as { repoUrl: string; branch: string; base: string }));
    expect(opened.map((o) => o.repoUrl)).toEqual([MAIN_URL, API_URL]);
    expect(opened.every((o) => o.branch === `quine/${t.id}` && o.base === "main")).toBe(true);
    expect(response.json.pullRequest?.number).toBe(1);
    expect((await h.getRun(claim.run.id)).pullRequest?.number).toBe(1);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    const file = groupFile(h, p.id);
    expect(file.version).toBe(1);
    expect(file.tasks[t.id]?.members.map((m) => `${m.repoId}#${m.number}`).sort()).toEqual(["api#2", "repo#1"]);
    expect(JSON.stringify(file)).not.toMatch(/token|authorization/i);
  });

  it("verlinkt die PRs gegenseitig mit Marker (je PR ein Kommentar, ein zweiter Lauf schreibt ihn nicht noch einmal)", async () => {
    const { h, t } = await open();
    const first = commentsOn(h, 1);
    const second = commentsOn(h, 2);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain("Weitere PRs dieser Aufgabe");
    expect(first[0]).toContain("api: #2 https://example.test/acme/widgets/pull/2");
    expect(first[0]).toContain(`<!-- quine:pr-group task=${t.id} -->`);
    expect(first[0]).not.toContain("repo: #1");
    expect(second[0]).toContain("repo: #1");
    await h.quine.pullRequests.linkGroup((await h.quine.storage.tasks.get(t.id))!);
    expect(commentsOn(h, 1)).toHaveLength(1);
  });

  it("Öffnen scheitert beim zweiten Repo: 422, das erste bleibt gespeichert, die Wiederholung öffnet keinen zweiten PR für dasselbe Repo", async () => {
    const b = await building();
    b.h.scm.openErrorFor = { [API_URL]: "GitHub: HTTP 403" };
    const pushes = [push(b.t.id, "repo", SHA1, ["src/a.ts"]), push(b.t.id, "api", SHA2, ["src/b.ts"])];
    const failed = await b.finish(pushes);
    expect(failed.status).toBe(422);
    expect(failed.json.error?.message).toContain("HTTP 403");
    expect(groupFile(b.h, b.p.id).tasks[b.t.id]?.members.map((m) => m.repoId)).toEqual(["repo"]);
    expect((await b.h.getTask(b.t.id)).status).toBe("running");
    delete b.h.scm.openErrorFor;
    expect((await b.finish(pushes)).status).toBe(200);
    // je Repo genau ein neuer PR: repo einmal, api einmal (der erste wurde weiterbenutzt)
    const urls = calls(b.h, "openPullRequest").map((c) => (c["input"] as { repoUrl: string }).repoUrl);
    expect(urls.filter((u) => u === MAIN_URL)).toHaveLength(1);
    expect(urls.filter((u) => u === API_URL)).toHaveLength(2); // der erste Versuch scheiterte, der zweite hat geöffnet
    expect(groupFile(b.h, b.p.id).tasks[b.t.id]?.members).toHaveLength(2);
  });

  it("nur das weitere Repo geändert: Run.pullRequest = dessen PR (erstes geändertes Repo)", async () => {
    const b = await building();
    const r = await b.finish([push(b.t.id, "api", SHA2, ["src/b.ts"])]);
    expect(r.status).toBe(200);
    expect(calls(b.h, "openPullRequest").map((c) => (c["input"] as { repoUrl: string }).repoUrl)).toEqual([API_URL]);
    expect((await b.h.getRun(b.claim.run.id)).pullRequest?.number).toBe(1);
    // ein Mitglied: keine Verweise
    expect(commentsOn(b.h, 1)).toHaveLength(0);
  });

  it("ungültige pushes: falscher Branch, unbekanntes Repo, doppeltes Repo → 400, kein PR", async () => {
    const b = await building();
    for (const pushes of [
      [{ ...push(b.t.id, "repo", SHA1, []), branch: "main" }],
      [push(b.t.id, "web", SHA1, [])],
      [push(b.t.id, "repo", SHA1, []), push(b.t.id, "repo", SHA2, [])],
    ]) {
      expect((await b.finish(pushes)).status).toBe(400);
    }
    expect(calls(b.h, "openPullRequest")).toHaveLength(0);
  });

  it("Ein-Repo-Projekt: pushes fehlt, alles wie bisher, keine pr-groups.json", async () => {
    const h = await setup({ scmWithMerge: true });
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "x", body: "" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    const r = await h.worker<{ pullRequest?: { number: number } }>(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { push: { branch: `quine/${t.id}`, commit: SHA1 } } });
    expect(r.json.pullRequest?.number).toBe(1);
    expect(() => groupFile(h, p.id)).toThrow();
    expect(commentsOn(h, 1)).toHaveLength(0);
  });
});

describe("Merge der Gruppe (Merge-Knopf)", () => {
  const merge = async (c: Awaited<ReturnType<typeof open>>) => c.h.quine.changes.merge((await c.h.quine.storage.tasks.get(c.t.id))!, "tester");

  it("mergt nach mergeOrder; die Aufgabe wird erst mit dem letzten PR done, Abhängige bleiben bis dahin blockiert", async () => {
    const c = await open();
    const done: string[] = [];
    c.h.scm.onMerge = (n) => void done.push(`${n}:${c.h.scm.prStates[1] === "merged" ? "task-open" : "x"}`);
    const result = await merge(c);
    expect(result.kind).toBe("merged");
    expect(mergeOrder(c.h)).toEqual([1, 2]);
    expect((await c.h.getTask(c.t.id)).status).toBe("done");
    const group = groupFile(c.h, c.p.id).tasks[c.t.id];
    expect(group?.status).toBe("merged");
    expect(group?.merged.map((m) => m.repoId)).toEqual(["repo", "api"]);
  });

  it("während der Gruppe ist die Aufgabe nicht done (erst der letzte Merge bucht sie)", async () => {
    const c = await open();
    let statusAfterFirst = "";
    c.h.scm.onMerge = (n) => {
      if (n === 2) void c.h.getTask(c.t.id).then((t) => (statusAfterFirst = t.status));
    };
    await merge(c);
    await vi.waitFor(() => expect(statusAfterFirst).not.toBe(""));
    expect(statusAfterFirst).toBe("in-review");
  });

  it("nichts wird gemergt, wenn ein PR nicht grün ist (Vorab-Prüfung aller PRs)", async () => {
    const c = await open();
    c.h.scm.checks![2] = { headSha: SHA2, runs: [{ id: "x", name: "build", status: "completed", conclusion: "failure" }] };
    const result = await merge(c);
    expect(result).toMatchObject({ kind: "blocked", code: "ci-failed", merged: [] });
    expect(result.kind === "blocked" && result.text).toContain("api #2");
    expect(mergeOrder(c.h)).toEqual([]);
    expect(groupFile(c.h, c.p.id).tasks[c.t.id]?.status).toBe("open");
  });

  it("ein wichtiger Befund im Review eines Repos hält die ganze Gruppe an (Merge-Knopf)", async () => {
    const c = await open({ "review.agent": "advise" });
    await c.h.quine.reviewAgent.complete({ runId: "r1", taskId: c.t.id, commit: SHA1, result: { findings: [] } });
    await c.h.quine.reviewAgent.complete({ runId: "r2", taskId: c.t.id, commit: SHA2, result: { findings: [{ severity: "important", file: "api:src/b.ts", reason: "kaputt" }] } });
    const result = await merge(c);
    expect(result).toMatchObject({ kind: "blocked", code: "review-findings" });
    expect(mergeOrder(c.h)).toEqual([]);
  });

  it("Tageslimit zählt n Merges: reicht es nicht für die Gruppe, wird nichts gemergt", async () => {
    const c = await open({ "merge.maxPerDay": 1 });
    const result = await merge(c);
    expect(result).toMatchObject({ kind: "blocked", code: "daily-limit" });
    expect(mergeOrder(c.h)).toEqual([]);
  });

  it("Fehler mitten in der Gruppe: Stopp mit Kommentar in allen PRs, „braucht dich“, kein Zurückrollen; ein neuer Versuch setzt bei den offenen fort", async () => {
    const c = await open();
    const stopped = vi.fn();
    c.h.quine.pullRequests.setGroupStopped(stopped);
    c.h.scm.onMerge = (n) => {
      if (n === 2) c.h.scm.mergeError = { status: 405, message: "Schutzregel" };
    };
    const result = await merge(c);
    expect(result).toMatchObject({ kind: "blocked", merged: [{ repoId: "repo", number: 1 }] });
    // der erste PR bleibt gemergt, nichts wird zurückgerollt
    expect(c.h.scm.prStates[1]).toBe("merged");
    expect((await c.h.getTask(c.t.id)).status).toBe("in-review");
    const group = groupFile(c.h, c.p.id).tasks[c.t.id];
    expect(group?.status).toBe("stopped");
    expect(group?.reason).toContain("api #2");
    for (const n of [1, 2]) {
      const stop = commentsOn(c.h, n).find((t) => t.includes("PR-Gruppe angehalten"));
      expect(stop).toContain("Gemergt: repo #1");
      expect(stop).toContain("Offen: api #2");
      expect(stop).toContain(`<!-- quine:pr-group-stop task=${c.t.id} -->`);
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    // Wiederaufnahme: nur der offene PR wird gemergt
    delete c.h.scm.mergeError;
    c.h.scm.onMerge = undefined as unknown as (n: number) => void;
    const again = await merge(c);
    expect(again.kind).toBe("merged");
    expect(mergeOrder(c.h)).toEqual([1, 2, 2]);
    expect((await c.h.getTask(c.t.id)).status).toBe("done");
    expect(groupFile(c.h, c.p.id).tasks[c.t.id]?.status).toBe("merged");
  });
});

describe("Abfrage der Gruppe", () => {
  it("ein von außen gemergter PR genügt nicht: die Aufgabe bleibt in-review, bis alle gemergt sind", async () => {
    const c = await open();
    c.h.scm.prStates[1] = "merged";
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).status).toBe("in-review");
    expect(groupFile(c.h, c.p.id).tasks[c.t.id]?.merged.map((m) => m.repoId)).toEqual(["repo"]);
    c.h.scm.prStates[2] = "merged";
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).status).toBe("done");
    expect(groupFile(c.h, c.p.id).tasks[c.t.id]?.status).toBe("merged");
  });

  it("ein Mitglied ohne Merge geschlossen: Gruppe stopped, Kommentar in allen PRs, „braucht dich“, Aufgabe bleibt; nur einmal", async () => {
    const c = await open();
    const stopped = vi.fn();
    c.h.quine.pullRequests.setGroupStopped(stopped);
    c.h.scm.prStates[2] = "closed";
    await poll(c.h);
    await poll(c.h);
    expect((await c.h.getTask(c.t.id)).status).toBe("in-review");
    expect(groupFile(c.h, c.p.id).tasks[c.t.id]).toMatchObject({ status: "stopped" });
    expect(commentsOn(c.h, 1).filter((t) => t.includes("PR-Gruppe angehalten"))).toHaveLength(1);
    expect(commentsOn(c.h, 2).filter((t) => t.includes("PR-Gruppe angehalten"))).toHaveLength(1);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(mergeOrder(c.h)).toEqual([]);
  });

  it("Neustart des Servers mitten im Merge: die Gruppe wird angehalten (Kommentar in allen PRs, „braucht dich“)", async () => {
    const c = await open();
    const task = (await c.h.quine.storage.tasks.get(c.t.id))!;
    await c.h.quine.prGroups.markMerged(task, "repo", "abc");
    expect(await c.h.quine.prGroups.interrupted([c.p.id])).toEqual([{ taskId: c.t.id, projectId: c.p.id }]);
    const stopped = vi.fn();
    c.h.quine.pullRequests.setGroupStopped(stopped);
    await c.h.quine.pullRequests.recoverGroups();
    expect(groupFile(c.h, c.p.id).tasks[c.t.id]).toMatchObject({ status: "stopped", reason: expect.stringContaining("mitten im Merge") });
    expect(commentsOn(c.h, 2).some((t) => t.includes("PR-Gruppe angehalten"))).toBe(true);
    expect(stopped).toHaveBeenCalledTimes(1);
    // erneutes Starten: nichts mehr zu tun
    await c.h.quine.pullRequests.recoverGroups();
    expect(stopped).toHaveBeenCalledTimes(1);
  });
});

describe("Auto-Merge der Gruppe", () => {
  const auto = { "merge.auto": true, "review.agent": "advise" };
  const reviewed = async (c: Awaited<ReturnType<typeof open>>, findings2: { severity: "important" | "minor"; file: string; reason: string }[] = []) => {
    await c.h.quine.reviewAgent.complete({ runId: "r1", taskId: c.t.id, commit: SHA1, result: { findings: [] } });
    await c.h.quine.reviewAgent.complete({ runId: "r2", taskId: c.t.id, commit: SHA2, result: { findings: findings2 } });
  };

  it("alle Mitglieder grün und geprüft: mergt nach mergeOrder, Aufgabe done erst nach dem letzten", async () => {
    const c = await open(auto);
    await reviewed(c);
    await poll(c.h);
    expect(mergeOrder(c.h)).toEqual([1, 2]);
    expect((await c.h.getTask(c.t.id)).status).toBe("done");
    expect(commentsOn(c.h, 1).some((t) => t.includes("Automatisch gemergt"))).toBe(true);
  });

  it("ein Mitglied rot: nichts wird gemergt, Blocker nennt das Repo", async () => {
    const c = await open(auto);
    await reviewed(c);
    c.h.scm.checks![2] = { headSha: SHA2, runs: [{ id: "x", name: "build", status: "completed", conclusion: "failure" }] };
    await poll(c.h);
    expect(mergeOrder(c.h)).toEqual([]);
    expect(await c.h.quine.autoMerge.blockerOf(c.t.id)).toMatchObject({ code: "ci-failed", text: expect.stringContaining("api #2") });
  });

  it("wichtiger Befund in einem Repo blockiert den Auto-Merge der ganzen Gruppe", async () => {
    const c = await open(auto);
    await reviewed(c, [{ severity: "important", file: "api:src/b.ts", reason: "kaputt" }]);
    await poll(c.h);
    expect(mergeOrder(c.h)).toEqual([]);
    expect((await c.h.quine.autoMerge.blockerOf(c.t.id))?.code).toBe("review-findings");
  });

  it("ohne Review für den Kopf eines Mitglieds (z. B. api) wird nichts gemergt", async () => {
    const c = await open(auto);
    await c.h.quine.reviewAgent.complete({ runId: "r1", taskId: c.t.id, commit: SHA1, result: { findings: [] } });
    await poll(c.h);
    expect(mergeOrder(c.h)).toEqual([]);
    expect((await c.h.quine.autoMerge.blockerOf(c.t.id))?.code).toBe("review-missing");
  });

  it("Tageslimit zählt n Merges: maxPerDay 1 reicht nicht für zwei PRs", async () => {
    const c = await open({ ...auto, "merge.maxPerDay": 1 });
    await reviewed(c);
    await poll(c.h);
    expect(mergeOrder(c.h)).toEqual([]);
    expect((await c.h.quine.autoMerge.blockerOf(c.t.id))?.code).toBe("daily-limit");
  });

  it("Fehler mitten im Auto-Merge: Gruppe stopped, danach keine automatische Wiederholung bei jeder Abfrage", async () => {
    const c = await open(auto);
    await reviewed(c);
    c.h.scm.onMerge = (n) => {
      if (n === 2) c.h.scm.mergeError = { status: 405, message: "Schutzregel" };
    };
    await poll(c.h);
    expect(groupFile(c.h, c.p.id).tasks[c.t.id]?.status).toBe("stopped");
    const before = mergeOrder(c.h).length;
    await poll(c.h);
    await poll(c.h);
    expect(mergeOrder(c.h)).toHaveLength(before);
    expect(commentsOn(c.h, 1).filter((t) => t.includes("PR-Gruppe angehalten"))).toHaveLength(1);
  });
});

describe("Ansicht der PR-Gruppe (Baustein C)", () => {
  type View = { prGroup?: { repo: string; number: number; mergeOrder: number; main: boolean; merged: boolean; ci?: string; review?: string }[]; prGroupStatus?: string; prGroupReason?: string };

  it("Aufgabenansicht und Board-Liste liefern prGroup in der Reihenfolge des Merges mit Status", async () => {
    const { h, t } = await open();
    const one = (await h.api<View>("GET", `/api/tasks/${t.id}`)).json;
    expect(one.prGroupStatus).toBe("open");
    expect(one.prGroup?.map((m) => `${m.repo}#${m.number}:${m.mergeOrder}:${m.main}:${m.merged}`)).toEqual(["repo#1:0:true:false", "api#2:1:false:false"]);
    // Review ist aus: kein Review-Status; CI unbekannt statt erfundenem Grün
    expect(one.prGroup?.every((m) => m.review === undefined && m.ci === undefined)).toBe(true);
    const list = (await h.api<View[]>("GET", "/api/tasks")).json;
    expect(list.find((v) => (v as { id?: string }).id === t.id)?.prGroup).toHaveLength(2);
  });

  it("nach dem Merge der Gruppe: merged; bei Stopp mit Grund", async () => {
    const { h, p, t } = await open();
    await h.quine.prGroups.markMerged(t, "repo", "c".repeat(40));
    await h.quine.prGroups.markStopped(t, "api: CI rot");
    const v = (await h.api<View>("GET", `/api/tasks/${t.id}`)).json;
    expect(v.prGroupStatus).toBe("stopped");
    expect(v.prGroupReason).toBe("api: CI rot");
    expect(v.prGroup?.map((m) => m.merged)).toEqual([true, false]);
    expect(p.id).toBeTruthy();
  });

  type Mutable = { mutate(fn: (s: { tasks: Record<string, Record<string, unknown>>; results: Record<string, unknown> }) => void): Promise<void> };

  it("CI je Mitglied: roter Kopf und offener CI-Fix zeigen failed, ein repariertes Mitglied nicht", async () => {
    const { h, t } = await open();
    type CiTask = { redHeads: Record<string, string[]>; handledCommits: Record<string, unknown>; pendingFix?: unknown };
    const ci = h.quine.ci as unknown as Mutable;
    const ciOf = (s: { tasks: Record<string, Record<string, unknown>> }): CiTask => (s.tasks[t.id] ??= { handledCommits: {}, fixAttempts: 0, fixRuns: 0, conflictHeads: {}, redHeads: {} }) as unknown as CiTask;
    // Roter Kopf des Repos `api` (Schlüssel mit Repo-Präfix); `repo` bleibt unbekannt
    await ci.mutate((s) => {
      ciOf(s).redHeads[`api:${SHA2}`] = ["job-20"];
    });
    let v = (await h.api<View>("GET", `/api/tasks/${t.id}`)).json;
    expect(v.prGroup?.map((m) => `${m.repo}:${m.ci}`)).toEqual(["repo:undefined", "api:failed"]);
    // Repariert: nicht mehr rot
    await ci.mutate((s) => {
      ciOf(s).handledCommits[`api:${SHA2}`] = { state: "repaired" };
    });
    v = (await h.api<View>("GET", `/api/tasks/${t.id}`)).json;
    expect(v.prGroup?.map((m) => m.ci)).toEqual([undefined, undefined]);
    // Anstehender CI-Fix für `repo`
    await ci.mutate((s) => {
      ciOf(s).pendingFix = { kind: "ci", repoId: "repo", headSha: SHA1, attempt: 1 };
    });
    v = (await h.api<View>("GET", `/api/tasks/${t.id}`)).json;
    expect(v.prGroup?.map((m) => `${m.repo}:${m.ci}`)).toEqual(["repo:failed", "api:undefined"]);
  });

  it("Review je Mitglied: pending ohne Ergebnis, done mit Ergebnis für den Kopf (auch als Mitglied eines gemeinsamen Reviews)", async () => {
    const { h, t } = await open({ "review.agent": "advise" });
    let v = (await h.api<View>("GET", `/api/tasks/${t.id}`)).json;
    expect(v.prGroup?.map((m) => m.review)).toEqual(["pending", "pending"]);
    await (h.quine.reviewAgent as unknown as Mutable).mutate((s) => {
      s.results["run-x"] = { taskId: t.id, commit: SHA1, at: new Date().toISOString(), findings: [], members: [{ repoId: "repo", headSha: SHA1 }, { repoId: "api", headSha: SHA2 }] };
    });
    v = (await h.api<View>("GET", `/api/tasks/${t.id}`)).json;
    expect(v.prGroup?.map((m) => m.review)).toEqual(["done", "done"]);
    // Die Board-Liste liest keinen CI- und Review-Stand
    const list = (await h.api<View[]>("GET", "/api/tasks")).json;
    expect(list.find((x) => (x as { id?: string }).id === t.id)?.prGroup?.every((m) => m.review === undefined && m.ci === undefined)).toBe(true);
  });

  it("Ein-Repo-Projekt: kein prGroup", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id, { title: "Eins", body: "" });
    const v = (await h.api<View>("GET", `/api/tasks/${t.id}`)).json;
    expect(v.prGroup).toBeUndefined();
    expect(v.prGroupStatus).toBeUndefined();
  });
});
