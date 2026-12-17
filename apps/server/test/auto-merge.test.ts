import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { AutoMerge, openChangeRequests } from "../src/auto-merge.js";
import { ReviewAgent } from "../src/review-agent.js";
import { QualityStore } from "../src/quality-store.js";
import { SYSTEM_CREATED_BY } from "../src/learning-system.js";
import { silentLogger } from "../src/log.js";
import { pushResult, setup, trackerState, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const MERGE_SHA = "f".repeat(40);

const green = (id: number): CheckRun => ({ id: String(id), name: `job-${id}`, status: "completed", conclusion: "success", url: `https://ci.example/${id}` });
const poll = (h: Harness) => h.quine.pullRequests.pollOnce();
const comments = (h: Harness) => h.scm.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"]));
const merges = (h: Harness) => h.scm.calls.filter((c) => c["method"] === "mergePullRequest");
const set = async (h: Harness, projectId: string, values: Record<string, unknown>) => {
  expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, values)).status).toBe(200);
};
const stateFile = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "auto-merge.json"), "utf8")) as { tasks: Record<string, Record<string, unknown>>; days: Record<string, { day: string; count: number }>; alerts: Record<string, unknown> };
const blocker = async (h: Harness, taskId: string) => (await h.quine.autoMerge.blockerOf(taskId))?.code;

/** Aufgabe bis `in-review` bringen, PR mit Kopf `head`, grüne CI, Review ohne Befunde, alles erfüllt. */
async function addTask(h: Harness, p: { id: string }, head: string, title: string) {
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

async function ready(over: Record<string, unknown> = {}, projectOver: Record<string, unknown> = {}) {
  const h = await setup({ scmWithMerge: true });
  const p = await h.project({ automation: "autopilot", ...projectOver });
  await set(h, p.id, { "merge.auto": true, "review.agent": "advise", "conflicts.autoResolve": false, ...over });
  const { t, pr } = await addTask(h, p, SHA1, "Login bauen");
  return { h, p, t, pr };
}

describe("Voraussetzungen: fehlt eine, gibt es keinen Merge (mit Grund)", () => {
  const cases: [string, string, (c: Awaited<ReturnType<typeof ready>>) => Promise<void>][] = [
    ["paused", "Projekt pausiert", async ({ h, p }) => set(h, p.id, { "project.paused": true })],
    ["review-off", "Review-Agent aus", async ({ h, p }) => set(h, p.id, { "review.agent": "off" })],
    ["limit-off", "merge.maxPerDay = 0", async ({ h, p }) => set(h, p.id, { "merge.maxPerDay": 0 })],
    ["review-missing", "kein Review für genau diesen Kopf", async ({ h, pr }) => void (h.scm.checks![pr] = { headSha: SHA2, runs: [green(1)] })],
    ["review-findings", "wichtiger Befund", async ({ h, t }) => h.quine.reviewAgent.complete({ runId: "r-imp", taskId: t.id, commit: SHA1, result: { findings: [{ severity: "important", file: "a.ts", reason: "kaputt" }] } })],
    ["review-invalid", "Review ohne gültiges Ergebnis", async ({ h, t }) => h.quine.reviewAgent.complete({ runId: "r-bad", taskId: t.id, commit: SHA1, result: { notice: "Datei fehlte" } })],
    ["ci-pending", "CI läuft", async ({ h, pr }) => void (h.scm.checks![pr] = { headSha: SHA1, runs: [{ id: "1", name: "x", status: "in_progress" }] })],
    ["ci-failed", "CI rot", async ({ h, pr }) => void (h.scm.checks![pr] = { headSha: SHA1, runs: [{ id: "1", name: "x", status: "completed", conclusion: "failure" }] })],
    ["ci-none", "keine CI-Läufe", async ({ h, pr }) => void (h.scm.checks![pr] = { headSha: SHA1, runs: [] })],
    ["changes-requested", "offener Änderungswunsch", async ({ h, pr }) => void ((h.scm.reviews ??= {})[pr] = [{ id: "9", author: "alice", kind: "review", state: "changes_requested", body: "nein", createdAt: new Date().toISOString() }])],
    ["fix-pending", "beschlossene Nachbesserung", async ({ h, t }) => h.quine.ci.updateTask(t.id, (s) => void (s.pendingFix = { kind: "conflict", attempt: 1, headSha: SHA2, base: "main" }))],
    ["conflict", "nicht mergebar", async ({ h, pr }) => void (h.scm.mergeable![pr] = false)],
    ["mergeable-unknown", "mergeable unbekannt", async ({ h, pr }) => void delete h.scm.mergeable![pr]],
    ["protected-files", "Datei aus alwaysHuman", async ({ h, pr }) => void (h.scm.files = { [pr]: ["src/a.ts", "docs/decisions/0030-x.md"] })],
    ["protected-files", "AGENTS.md im Wurzelordner", async ({ h, pr }) => void (h.scm.files = { [pr]: ["agents.md"] })],
    ["too-many-files", "3000 Dateien", async ({ h, pr }) => void (h.scm.files = { [pr]: Array.from({ length: 3000 }, (_, i) => `src/f${i}.ts`) })],
  ];
  it.each(cases)("%s (%s)", async (code, _name, breakIt) => {
    const c = await ready();
    await breakIt(c);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
    expect((await c.h.getTask(c.t.id)).status).toBe("in-review");
    expect(await blocker(c.h, c.t.id)).toBe(code);
    // Der Grund erscheint in der Ansicht der Aufgabe
    const view = await c.h.api<{ autoMerge?: { code: string; text: string } }>("GET", `/api/tasks/${c.t.id}`);
    expect(view.json.autoMerge?.code).toBe(code);
    expect(view.json.autoMerge?.text).not.toBe("");
  });

  it("merge.auto aus: kein Merge, kein Grund", async () => {
    const c = await ready({ "merge.auto": false });
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
    expect(await blocker(c.h, c.t.id)).toBeUndefined();
  });

  it("ein geringer Befund hindert den Merge nicht", async () => {
    const c = await ready();
    await c.h.quine.reviewAgent.complete({ runId: "r-minor", taskId: c.t.id, commit: SHA1, result: { findings: [{ severity: "minor", file: "a.ts", reason: "Stil" }] } });
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
  });

  it("eigener Eintrag in merge.alwaysHuman und leere Liste", async () => {
    const c = await ready({ "merge.alwaysHuman": "src/**" });
    await poll(c.h);
    expect(await blocker(c.h, c.t.id)).toBe("protected-files");
    await set(c.h, c.p.id, { "merge.alwaysHuman": "" });
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
  });

  it("Tageslimit: der zweite PR wartet", async () => {
    const c = await ready({ "merge.maxPerDay": 1 });
    const second = await addTask(c.h, c.p, SHA2, "Zweite Aufgabe");
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
    expect(await blocker(c.h, second.t.id)).toBe("daily-limit");
    expect(stateFile(c.h).days[c.p.id]?.count).toBe(1);
  });
});

describe("Qualitäts-Scorecard", () => {
  const info = (c: Awaited<ReturnType<typeof ready>>) => ({ taskId: c.t.id, projectId: c.p.id });
  /** Ergebnis für SHA1 mit Stand von main (lint 5) und Messwert `lint` ablegen */
  const measured = (c: Awaited<ReturnType<typeof ready>>, lint: number) =>
    c.h.quine.quality.accept(info(c), { headSha: SHA1, checks: [{ id: "lint", state: "ok", value: lint }], baseline: { sha: "b".repeat(40), checks: [{ id: "lint", state: "ok", value: 5 }] } });

  it("Stufe block rot: quality-block, kein Merge, Aufgabe bleibt in-review", async () => {
    const c = await ready({ "quality.scorecard": true, "quality.lint.level": "block" });
    await measured(c, 7);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
    expect((await c.h.getTask(c.t.id)).status).toBe("in-review");
    expect(await blocker(c.h, c.t.id)).toBe("quality-block");
  });

  it.each(["warn", "info"])("Stufe %s rot: Merge läuft durch", async (level) => {
    const c = await ready({ "quality.scorecard": true, "quality.lint.level": level });
    await measured(c, 7);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
  });

  it("block, aber grün: Merge läuft durch", async () => {
    const c = await ready({ "quality.scorecard": true, "quality.lint.level": "block" });
    await measured(c, 5);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
  });

  it("kein Ergebnis: quality-missing, kein Merge", async () => {
    const c = await ready({ "quality.scorecard": true });
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
    expect(await blocker(c.h, c.t.id)).toBe("quality-missing");
  });

  it("Scorecard aus: kein Speicherzugriff, Merge läuft", async () => {
    const reads = [vi.spyOn(QualityStore.prototype, "result"), vi.spyOn(QualityStore.prototype, "markWaiting"), vi.spyOn(QualityStore.prototype, "waitingOf")];
    try {
      const c = await ready();
      await poll(c.h);
      expect(merges(c.h)).toHaveLength(1);
      for (const spy of reads) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of reads) spy.mockRestore();
    }
  });

  it("Reihenfolge: ein wichtiger Review-Befund meldet review-findings vor quality-block", async () => {
    const c = await ready({ "quality.scorecard": true, "quality.lint.level": "block" });
    await measured(c, 7);
    await c.h.quine.reviewAgent.complete({ runId: "r-imp", taskId: c.t.id, commit: SHA1, result: { findings: [{ severity: "important", file: "a.ts", reason: "kaputt" }] } });
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
    expect(await blocker(c.h, c.t.id)).toBe("review-findings");
  });
});

describe("Merge", () => {
  it("alles erfüllt: genau ein Squash-Merge mit erwartetem Kopf, Kommentar, Verlauf; weitere Abfragen mergen nichts", async () => {
    const c = await ready();
    const events: { status: string; reason?: string }[] = [];
    c.h.quine.bus.on("task.status", (e) => events.push({ status: e.status, ...(e.reason === undefined ? {} : { reason: e.reason }) }));
    await poll(c.h);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
    expect(merges(c.h)[0]).toMatchObject({ number: c.pr, opts: { method: "squash", expectedHeadSha: SHA1 } });
    expect((await c.h.getTask(c.t.id)).status).toBe("done");
    expect(events.find((e) => e.status === "done")?.reason).toMatch(/^Automatisch gemergt \(CI grün, Review ohne wichtige Befunde, Kopf 111111111111\)/);
    expect(comments(c.h).filter((b) => b.includes("Automatisch gemergt") && b.includes("quine:auto-merge task="))).toHaveLength(1);
    expect(await blocker(c.h, c.t.id)).toBeUndefined();
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "watching", mergeSha: MERGE_SHA, headSha: SHA1 });
    // Audit-Log: genau ein Eintrag pr.merge des Akteurs system
    const audited = (await c.h.quine.audit.list({ action: "pr.merge" })).entries;
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({ actor: { kind: "system" }, projectId: c.t.projectId, target: { type: "pr", id: String(c.pr) }, result: "ok" });
  });

  it("zwei PRs im Projekt: erst nach der CI des ersten Merge-Commits der zweite", async () => {
    const c = await ready();
    const second = await addTask(c.h, c.p, SHA2, "Zweite Aufgabe");
    await poll(c.h);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
    expect(await blocker(c.h, second.t.id)).toBe("other-merge");
    c.h.scm.commitChecks![MERGE_SHA] = [green(500)];
    await poll(c.h); // beobachtet: grün
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(2);
  });

  it("nicht aktuell: Aktualisierungs-Lauf (conflict) statt Merge, einmal je Kopf", async () => {
    const c = await ready();
    c.h.scm.behind![c.pr] = 4;
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
    expect((await c.h.getTask(c.t.id)).status).toBe("queued");
    const claim = await c.h.claim({ kinds: ["build"] });
    expect(claim?.fix).toEqual({ kind: "conflict", attempt: 1, headSha: SHA1, base: "main" });
    // Lauf ohne Änderung: derselbe Kopf wird nicht noch einmal aktualisiert
    await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { fixOutcome: { kind: "up-to-date" }, summary: "nichts" } });
    expect((await c.h.getTask(c.t.id)).status).toBe("in-review");
    await poll(c.h);
    expect(await c.h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(await blocker(c.h, c.t.id)).toBe("update-requested");
    expect(merges(c.h)).toHaveLength(0);
  });

  it("nach dem Aktualisieren (neuer Kopf, neues Review, neue CI) wird gemergt", async () => {
    const c = await ready();
    c.h.scm.behind![c.pr] = 1;
    await poll(c.h);
    const claim = await c.h.claim({ kinds: ["build"] });
    await c.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(c.t.id, { push: { branch: `quine/${c.t.id}`, commit: SHA2 } }) });
    c.h.scm.behind![c.pr] = 0;
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [green(77)] };
    await poll(c.h);
    expect(await blocker(c.h, c.t.id)).toBe("review-missing"); // das Review gilt nur für den alten Kopf
    expect(merges(c.h)).toHaveLength(0);
    await c.h.quine.reviewAgent.complete({ runId: "r2", taskId: c.t.id, commit: SHA2, result: { findings: [] } });
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
    expect(merges(c.h)[0]).toMatchObject({ opts: { expectedHeadSha: SHA2 } });
  });

  it("Kopf hat sich zwischen Prüfung und Merge geändert (409): kein Merge, Zähler zurückgenommen", async () => {
    const c = await ready();
    c.h.scm.headAtMerge = { [c.pr]: SHA2 };
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1); // der Versuch ging mit dem geprüften Kopf raus, der Hoster lehnte ab
    expect(c.h.scm.merged).toEqual([]);
    expect((await c.h.getTask(c.t.id)).status).toBe("in-review");
    expect(await blocker(c.h, c.t.id)).toBe("head-changed");
    expect(stateFile(c.h).days[c.p.id]?.count).toBe(0);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toBeUndefined();
  });

  it("Branch-Schutz (403/405): kein Merge, ein Kommentar je Kopf", async () => {
    const c = await ready();
    c.h.scm.mergeError = { status: 405, message: "Required status check is expected" };
    await poll(c.h);
    await poll(c.h);
    await poll(c.h);
    expect(c.h.scm.merged).toEqual([]);
    expect(comments(c.h).filter((b) => b.includes("Automatischer Merge nicht möglich"))).toHaveLength(1);
    expect(await blocker(c.h, c.t.id)).toBe("branch-protection");
    expect(stateFile(c.h).days[c.p.id]?.count).toBe(0);
    // ein neuer Kopf bekommt wieder einen Kommentar
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [green(5)] };
    await c.h.quine.reviewAgent.complete({ runId: "r3", taskId: c.t.id, commit: SHA2, result: { findings: [] } });
    await poll(c.h);
    expect(comments(c.h).filter((b) => b.includes("Automatischer Merge nicht möglich"))).toHaveLength(2);
  });

  it("Fehler des Hosters (z. B. 500): Warnung, der Merker wird zurückgenommen, die nächste Abfrage versucht es erneut", async () => {
    const c = await ready();
    c.h.scm.mergeError = { status: 500, message: "kaputt" };
    await poll(c.h);
    expect(c.h.scm.merged).toEqual([]);
    expect(stateFile(c.h).days[c.p.id]?.count).toBe(0);
    delete c.h.scm.mergeError;
    await poll(c.h);
    expect(c.h.scm.merged).toEqual([c.pr]);
  });
});

describe("Learnings-PR (Entscheidung 0033)", () => {
  /** merge.auto an, alwaysHuman geleert: nur die Ausnahme für den Learnings-PR kann den Merge noch verhindern */
  const open = () => ready({ "merge.alwaysHuman": "" });
  const onlyLearnings = (h: Harness, pr: number) => void (h.scm.files = { [pr]: [".quine/learnings.md"] });

  it("Gegenprobe: gewöhnlicher PR mit denselben Einstellungen wird gemergt", async () => {
    const c = await open();
    onlyLearnings(c.h, c.pr);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
  });

  it("System-Aufgabe des Lernlaufs: kein Merge, kein Grund, kein Merker", async () => {
    const c = await open();
    onlyLearnings(c.h, c.pr);
    await c.h.quine.storage.tasks.update(c.t.id, { createdBy: SYSTEM_CREATED_BY } as never);
    await poll(c.h);
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
    expect(c.h.scm.merged).toEqual([]);
    expect(await blocker(c.h, c.t.id)).toBeUndefined();
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toBeUndefined();
    // die API verbirgt System-Aufgaben, daher direkt aus dem Speicher
    expect((await c.h.quine.storage.tasks.get(c.t.id))?.status).toBe("in-review");
  });

  it("isLearningsPr liefert true: kein Merge, kein Grund, kein Merker", async () => {
    const c = await open();
    onlyLearnings(c.h, c.pr);
    const deps = (c.h.quine.autoMerge as unknown as { deps: { isLearningsPr?: (projectId: string, prNumber: number) => boolean } }).deps;
    const seen: [string, number][] = [];
    deps.isLearningsPr = (projectId, prNumber) => (seen.push([projectId, prNumber]), true);
    await poll(c.h);
    await poll(c.h);
    expect(seen).toContainEqual([c.p.id, c.pr]);
    expect(merges(c.h)).toHaveLength(0);
    expect(await blocker(c.h, c.t.id)).toBeUndefined();
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toBeUndefined();
  });
});

describe("Nachbeobachtung der CI auf dem Standard-Branch", () => {
  it("rot: Projekt pausiert, Meldung in der Projektansicht, Kommentar am Quell-Ticket, kein Revert, nichts mehr gemergt", async () => {
    const c = await ready({}, { trackerPlugin: "@quine/plugin-tracker-fake" });
    await c.h.quine.storage.tasks.update(c.t.id, { source: { kind: "tracker", externalId: "acme/widgets#5" } });
    const errors: string[] = [];
    c.h.quine.bus.on("server.error", (e) => errors.push(e.message));
    const next = await addTask(c.h, c.p, SHA2, "Nächste Aufgabe");
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
    c.h.scm.commitChecks![MERGE_SHA] = [{ id: "9", name: "tests", status: "completed", conclusion: "failure", url: "https://ci.example/9" }];
    await poll(c.h);
    await poll(c.h);
    const project = await c.h.api<{ autoMergeAlert?: { prNumber: number; runs: { name: string; url?: string }[] } }>("GET", `/api/projects/${c.p.id}`);
    expect(project.json.autoMergeAlert).toMatchObject({ prNumber: c.pr, runs: [{ name: "tests", url: "https://ci.example/9" }] });
    const settings = await c.h.api<{ settings: { key: string; value: unknown }[] }>("GET", `/api/projects/${c.p.id}/settings`);
    expect(settings.json.settings.find((s) => s.key === "project.paused")?.value).toBe(true);
    expect(errors.some((e) => e.includes(`main ist nach Auto-Merge von #${c.pr} rot`))).toBe(true);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "red" });
    // einmalig: ein Kommentar am Ticket, nie ein Revert
    const trackerComments = trackerState().calls.filter((x) => x.method === "comment");
    expect(trackerComments).toHaveLength(1);
    expect(String(trackerComments[0]?.["body"])).toContain(`main ist nach Auto-Merge von #${c.pr} rot`);
    // ein weiterer PR wird nicht mehr gemergt
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
    expect(await blocker(c.h, next.t.id)).toBe("paused");
    // Fortsetzen nimmt die Meldung zurück
    await set(c.h, c.p.id, { "project.paused": false });
    expect((await c.h.api<{ autoMergeAlert?: unknown }>("GET", `/api/projects/${c.p.id}`)).json.autoMergeAlert).toBeUndefined();
  });

  it("grün: keine Pause; offen: es wird gewartet", async () => {
    const c = await ready();
    await poll(c.h);
    c.h.scm.commitChecks![MERGE_SHA] = [{ id: "9", name: "tests", status: "in_progress" }];
    await poll(c.h);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "watching" });
    c.h.scm.commitChecks![MERGE_SHA] = [green(9)];
    await poll(c.h);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "green" });
    const settings = await c.h.api<{ settings: { key: string; value: unknown }[] }>("GET", `/api/projects/${c.p.id}/settings`);
    expect(settings.json.settings.find((s) => s.key === "project.paused")?.value).toBe(false);
    expect((await c.h.api<{ autoMergeAlert?: unknown }>("GET", `/api/projects/${c.p.id}`)).json.autoMergeAlert).toBeUndefined();
  });

  it("die Zeitgrenze beendet das Warten auf eine nie fertige CI", async () => {
    let now = new Date();
    const h = await setup({ scmWithMerge: true, now: () => now });
    const p = await h.project({ automation: "autopilot" });
    await set(h, p.id, { "merge.auto": true, "review.agent": "advise", "conflicts.autoResolve": false });
    const { t } = await addTask(h, p, SHA1, "Login bauen");
    await poll(h);
    h.scm.commitChecks![MERGE_SHA] = [{ id: "9", name: "tests", status: "queued" }];
    now = new Date(now.getTime() + 3 * 60 * 60_000);
    await poll(h);
    expect(await h.quine.autoMerge.mergeOf(t.id)).toMatchObject({ status: "timeout" });
  });
});

describe("Zustand im Datenordner", () => {
  it("Merker und Tageszähler überleben einen Neustart", async () => {
    const c = await ready();
    await poll(c.h);
    expect(stateFile(c.h).days[c.p.id]).toMatchObject({ count: 1 });
    const again = new AutoMerge({
      uow: c.h.quine.uow,
      ci: c.h.quine.ci,
      review: { pendingOrders: async () => 0 },
      stale: c.h.quine.staleBranch,
      reviewAgent: c.h.quine.reviewAgent,
      settings: c.h.quine.settings,
      scm: c.h.quine.pullRequests["deps"].scm,
      trackers: c.h.quine.intake["deps"].trackers,
      dataDir: c.h.dataDir,
      now: () => new Date(),
      log: silentLogger,
      reportError: () => undefined,
      markMerged: async () => undefined,
    });
    expect(await again.mergeOf(c.t.id)).toMatchObject({ status: "watching", mergeSha: MERGE_SHA });
  });

  it("ein Merker `merging` bei weiter offenem PR (Absturz mitten im Merge) blockiert nicht für immer", async () => {
    const c = await ready();
    c.h.scm.mergeError = { status: 500, message: "kaputt" };
    await poll(c.h);
    delete c.h.scm.mergeError;
    await poll(c.h);
    expect(c.h.scm.merged).toEqual([c.pr]);
  });
});

describe("openChangeRequests", () => {
  const r = (author: string, state: string, at: string) => ({ kind: "review", author, state, createdAt: at });
  it("zählt das letzte entscheidende Review je Person", () => {
    expect(openChangeRequests([r("a", "changes_requested", "2026-01-01T00:00:00Z"), r("a", "approved", "2026-01-02T00:00:00Z")])).toEqual([]);
    expect(openChangeRequests([r("a", "approved", "2026-01-01T00:00:00Z"), r("a", "changes_requested", "2026-01-02T00:00:00Z")])).toEqual(["a"]);
    expect(openChangeRequests([r("a", "changes_requested", "2026-01-01T00:00:00Z"), r("b", "approved", "2026-01-02T00:00:00Z")])).toEqual(["a"]);
    expect(openChangeRequests([r("a", "changes_requested", "2026-01-01T00:00:00Z"), r("a", "commented", "2026-01-02T00:00:00Z")])).toEqual(["a"]);
  });
});

describe("Rote CI auf main: einmal neu starten (merge.rerunOnRed)", () => {
  const red = (id: number): CheckRun => ({ id: String(id), name: "tests", status: "completed", conclusion: "failure", url: `https://ci.example/${id}` });
  const reruns = (h: Harness) => h.scm.calls.filter((c) => c["method"] === "rerunCommitChecks");
  const paused = async (h: Harness, projectId: string) => (await h.api<{ settings: { key: string; value: unknown }[] }>("GET", `/api/projects/${projectId}/settings`)).json.settings.find((s) => s.key === "project.paused")?.value;
  /** Gemergt, Merge-Commit rot (Lauf 9) */
  async function redMain(over: Record<string, unknown> = {}, setupOver: { without?: boolean; now?: () => Date } = {}) {
    const h = await setup({ scmWithMerge: true, ...(setupOver.without ? { scmWithoutCommitRerun: true } : {}), ...(setupOver.now ? { now: setupOver.now } : {}) });
    const p = await h.project({ automation: "autopilot", trackerPlugin: "@quine/plugin-tracker-fake" });
    await set(h, p.id, { "merge.auto": true, "review.agent": "advise", "conflicts.autoResolve": false, ...over });
    const { t, pr } = await addTask(h, p, SHA1, "Login bauen");
    await h.quine.storage.tasks.update(t.id, { source: { kind: "tracker", externalId: "acme/widgets#5" } });
    await poll(h);
    h.scm.commitChecks![MERGE_SHA] = [red(9)];
    return { h, p, t, pr };
  }

  it("rot → Rerun → grün: keine Pause, Merker green, Hinweis im PR, Zähler unberührt", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    c.h.scm.onCommitRerun = () => void (c.h.scm.commitChecks![MERGE_SHA] = [{ id: "9", name: "tests", status: "queued" }]);
    await poll(c.h);
    expect(reruns(c.h)).toHaveLength(1);
    expect(reruns(c.h)[0]).toMatchObject({ sha: MERGE_SHA });
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "watching" });
    expect(stateFile(c.h).days[c.p.id]?.count).toBe(1);
    c.h.scm.commitChecks![MERGE_SHA] = [{ id: "10", name: "tests", status: "completed", conclusion: "success" }];
    await poll(c.h);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "green" });
    expect(await paused(c.h, c.p.id)).toBe(false);
    expect(comments(c.h).some((b) => b.includes("main nach Rerun grün"))).toBe(true);
    expect(reruns(c.h)).toHaveLength(1);
  });

  describe("Wackler-Liste", () => {
    const TEST = "e2e/smoke.spec.ts:234 › Worker: Panel in der Seitenleiste";
    const flakyNames = async (c: { h: Harness; p: { id: string } }) => (await c.h.quine.flaky.list(c.p.id)).map((e) => [e.name, e.count]);
    const green = (c: { h: Harness }) => void (c.h.scm.commitChecks![MERGE_SHA] = [{ id: "10", name: "tests", status: "completed", conclusion: "success" }]);

    it("rot → Rerun → grün: die Annotations werden vor dem Neustart gelesen, der Test wird gezählt", async () => {
      const c = await redMain({ "merge.rerunOnRed": true });
      c.h.scm.annotations = { "9": [{ title: TEST, message: "m", level: "failure" }] };
      c.h.scm.onCommitRerun = () => {
        c.h.scm.annotations = {};
        c.h.scm.commitChecks![MERGE_SHA] = [{ id: "9", name: "tests", status: "queued" }];
      };
      await poll(c.h);
      const order = c.h.scm.calls.map((x) => x["method"]);
      expect(order.indexOf("getCheckAnnotations")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("getCheckAnnotations")).toBeLessThan(order.indexOf("rerunCommitChecks"));
      expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ rerun: { failedNames: ["tests"], failedTests: { tests: [TEST] } } });
      expect(await flakyNames(c)).toEqual([]);
      green(c);
      await poll(c.h);
      expect(await flakyNames(c)).toEqual([[TEST, 1]]);
      await poll(c.h);
      expect(await flakyNames(c)).toEqual([[TEST, 1]]);
    });

    it("ohne Testnamen in den Annotations: es zählt der Name des Laufs", async () => {
      const c = await redMain({ "merge.rerunOnRed": true });
      c.h.scm.annotations = { "9": [{ message: "Process completed with exit code 1", level: "failure" }] };
      await poll(c.h);
      green(c);
      await poll(c.h);
      expect(await flakyNames(c)).toEqual([["tests", 1]]);
    });

    it("Rerun wieder rot: nichts gezählt", async () => {
      const c = await redMain({ "merge.rerunOnRed": true });
      c.h.scm.annotations = { "9": [{ title: TEST, message: "m", level: "failure" }] };
      await poll(c.h);
      c.h.scm.commitChecks![MERGE_SHA] = [{ ...red(10) }];
      await poll(c.h);
      expect(await paused(c.h, c.p.id)).toBe(true);
      expect(await flakyNames(c)).toEqual([]);
    });

    it("Rerun-Lauf ist erst nach einem Neustart des Servers grün: der gespeicherte Merker genügt", async () => {
      const c = await redMain({ "merge.rerunOnRed": true });
      c.h.scm.annotations = { "9": [{ title: TEST, message: "m", level: "failure" }] };
      await poll(c.h);
      const file = JSON.parse(readFileSync(join(c.h.dataDir, "auto-merge.json"), "utf8")) as { tasks: Record<string, { merge: { rerun: { failedTests?: unknown } } }> };
      expect(file.tasks[c.t.id]?.merge.rerun.failedTests).toEqual({ tests: [TEST] });
      c.h.scm.annotations = {};
      green(c);
      await poll(c.h);
      expect(await flakyNames(c)).toEqual([[TEST, 1]]);
    });

    describe("Fortsetzen nach rotem Neustart", () => {
      const redAfterRerun = async () => {
        const c = await redMain({ "merge.rerunOnRed": true });
        c.h.scm.annotations = { "9": [{ title: TEST, message: "m", level: "failure" }] };
        await poll(c.h);
        c.h.scm.commitChecks![MERGE_SHA] = [{ ...red(10) }];
        await poll(c.h);
        expect(await paused(c.h, c.p.id)).toBe(true);
        return c;
      };

      it("Fortsetzen nach grünem Neustart zählt die Tests", async () => {
        const c = await redAfterRerun();
        green(c);
        await poll(c.h);
        expect(await flakyNames(c)).toEqual([]); // noch pausiert
        await set(c.h, c.p.id, { "project.paused": false });
        await poll(c.h);
        expect(await flakyNames(c)).toEqual([[TEST, 1]]);
      });

      it("Fortsetzen nach rotem Neustart zählt nichts", async () => {
        const c = await redAfterRerun();
        await set(c.h, c.p.id, { "project.paused": false });
        await poll(c.h);
        expect(await flakyNames(c)).toEqual([]);
      });

      it("doppeltes Fortsetzen zählt einmal", async () => {
        const c = await redAfterRerun();
        green(c);
        await set(c.h, c.p.id, { "project.paused": false });
        await poll(c.h);
        await set(c.h, c.p.id, { "project.paused": true });
        await set(c.h, c.p.id, { "project.paused": false });
        await poll(c.h);
        expect(await flakyNames(c)).toEqual([[TEST, 1]]);
      });
    });

    it("Plugin ohne getCheckAnnotations: Name des Laufs", async () => {
      const c = await redMain({ "merge.rerunOnRed": true });
      const project = await c.h.quine.uow.read.projects.get(c.p.id);
      delete (c.h.quine.pullRequests["deps"].scm.get(project?.scmPlugin ?? "")?.scm as { getCheckAnnotations?: unknown } | undefined)?.getCheckAnnotations;
      await poll(c.h);
      expect(c.h.scm.calls.some((x) => x["method"] === "getCheckAnnotations")).toBe(false);
      green(c);
      await poll(c.h);
      expect(await flakyNames(c)).toEqual([["tests", 1]]);
    });
  });

  it("alte rote Läufe nach dem Rerun werden nicht als Ergebnis gewertet", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    await poll(c.h);
    await poll(c.h);
    expect(reruns(c.h)).toHaveLength(1);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "watching" });
    expect(await paused(c.h, c.p.id)).toBe(false);
  });

  it("rot → Rerun → rot: Pause, Alarm und Ticket-Kommentar wie bisher", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    await poll(c.h);
    c.h.scm.commitChecks![MERGE_SHA] = [red(10)];
    await poll(c.h);
    expect(reruns(c.h)).toHaveLength(1);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "red" });
    expect(await paused(c.h, c.p.id)).toBe(true);
    const project = await c.h.api<{ autoMergeAlert?: { prNumber: number } }>("GET", `/api/projects/${c.p.id}`);
    expect(project.json.autoMergeAlert).toMatchObject({ prNumber: c.pr });
  });

  it("rot → Rerun (gleiche Lauf-ID, erst laufend) → rot: sofortige Pause", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    await poll(c.h);
    c.h.scm.commitChecks![MERGE_SHA] = [{ id: "9", name: "tests", status: "in_progress" }];
    await poll(c.h);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "watching", rerun: { started: true } });
    c.h.scm.commitChecks![MERGE_SHA] = [red(9)];
    await poll(c.h);
    expect(reruns(c.h)).toHaveLength(1);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "red" });
    expect(await paused(c.h, c.p.id)).toBe(true);
  });

  const alertOf = async (c: { h: Harness; p: { id: string } }) => (await c.h.api<{ autoMergeAlert?: { rerunNote?: string } }>("GET", `/api/projects/${c.p.id}`)).json.autoMergeAlert;
  const ticketComment = () => String(trackerState().calls.filter((x) => x.method === "comment").at(-1)?.["body"]);

  it("Plugin ohne rerunCommitChecks: sofort Pause, Alarm nennt „Rerun nicht verfügbar“", async () => {
    const c = await redMain({ "merge.rerunOnRed": true }, { without: true });
    await poll(c.h);
    expect(reruns(c.h)).toHaveLength(0);
    expect(await paused(c.h, c.p.id)).toBe(true);
    expect((await alertOf(c))?.rerunNote).toContain("Rerun nicht verfügbar");
    expect(ticketComment()).toContain("Rerun nicht verfügbar");
  });

  it("Rerun gibt 0 zurück: sofort Pause, Grund „keine fehlgeschlagenen Läufe“", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    c.h.scm.commitRerunCount = 0;
    await poll(c.h);
    expect(reruns(c.h)).toHaveLength(1);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "red" });
    expect(await paused(c.h, c.p.id)).toBe(true);
    expect((await alertOf(c))?.rerunNote).toContain("keine fehlgeschlagenen Läufe");
    expect(ticketComment()).toContain("Rerun nicht möglich: keine fehlgeschlagenen Läufe");
  });

  it("Rerun gibt eine Zahl > 0 zurück: kein Alarm vor dem zweiten Ergebnis", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    c.h.scm.commitRerunCount = 2;
    await poll(c.h);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "watching" });
    expect(await paused(c.h, c.p.id)).toBe(false);
    expect(await alertOf(c)).toBeUndefined();
  });

  it("Einstellung aus (Standard): kein Rerun, sofort Pause", async () => {
    const c = await redMain();
    await poll(c.h);
    expect(reruns(c.h)).toHaveLength(0);
    expect(await paused(c.h, c.p.id)).toBe(true);
  });

  it("Rerun wirft: Pause, kein zweiter Versuch", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    c.h.scm.commitRerunError = "403 Forbidden";
    await poll(c.h);
    await poll(c.h);
    expect(reruns(c.h)).toHaveLength(1);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "red" });
    expect(await paused(c.h, c.p.id)).toBe(true);
    expect((await alertOf(c))?.rerunNote).toBe("Rerun nicht möglich: 403 Forbidden");
    expect(ticketComment()).toContain("Rerun nicht möglich: 403 Forbidden");
  });

  it("Rerun wirft mit Token im Text: Alert, Kommentar und reportError ohne Token", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    // Zur Laufzeit zusammengesetzt, kein Literal im Quelltext
    const token = ["gh", "p_"].join("") + "a1B2".repeat(10);
    c.h.scm.commitRerunError = `403 Forbidden for https://x-access-token:${token}@github.example/o/r`;
    const errors: string[] = [];
    const spy = new AutoMerge({
      uow: c.h.quine.uow,
      ci: c.h.quine.ci,
      review: { pendingOrders: async () => 0 },
      stale: c.h.quine.staleBranch,
      reviewAgent: c.h.quine.reviewAgent,
      settings: c.h.quine.settings,
      scm: c.h.quine.pullRequests["deps"].scm,
      trackers: c.h.quine.intake["deps"].trackers,
      dataDir: c.h.dataDir,
      now: () => new Date(),
      log: silentLogger,
      reportError: (e) => void errors.push(e instanceof Error ? e.message : String(e)),
      markMerged: async () => undefined,
    });
    await spy.observe();
    await spy.observe();
    expect(reruns(c.h)).toHaveLength(1);
    expect(await paused(c.h, c.p.id)).toBe(true);
    expect(stateFile(c.h).tasks[c.t.id]?.["merge"]).toMatchObject({ status: "red" });
    const note = (stateFile(c.h).alerts[c.p.id] as { rerunNote?: string } | undefined)?.rerunNote ?? "";
    expect(note).toContain("Rerun nicht möglich:");
    expect(note).not.toContain(token);
    expect(note).not.toContain("a1B2a1B2");
    expect(ticketComment()).toContain("Rerun nicht möglich:");
    expect(ticketComment()).not.toContain(token);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Rerun nicht möglich:");
    expect(errors[0]).not.toContain(token);
  });

  it("Rerun wirft mit langem Text: Grund auf 200 Zeichen gekürzt", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    c.h.scm.commitRerunError = "x".repeat(500);
    await poll(c.h);
    const note = (await alertOf(c))?.rerunNote ?? "";
    expect(note.startsWith("Rerun nicht möglich: x")).toBe(true);
    expect(note.length).toBeLessThanOrEqual("Rerun nicht möglich: ".length + 200);
  });

  it("Neustart des Servers während des Wartens: kein zweiter Rerun", async () => {
    const c = await redMain({ "merge.rerunOnRed": true });
    await poll(c.h);
    const again = new AutoMerge({
      uow: c.h.quine.uow,
      ci: c.h.quine.ci,
      review: { pendingOrders: async () => 0 },
      stale: c.h.quine.staleBranch,
      reviewAgent: c.h.quine.reviewAgent,
      settings: c.h.quine.settings,
      scm: c.h.quine.pullRequests["deps"].scm,
      trackers: c.h.quine.intake["deps"].trackers,
      dataDir: c.h.dataDir,
      now: () => new Date(),
      log: silentLogger,
      reportError: () => undefined,
      markMerged: async () => undefined,
    });
    await again.observe();
    await again.observe();
    expect(reruns(c.h)).toHaveLength(1);
    expect(await again.mergeOf(c.t.id)).toMatchObject({ status: "watching", rerun: { seenRunIds: ["9"] } });
  });

  it("Zeitgrenze ab dem Rerun: nur alte rote Läufe ⇒ Pause", async () => {
    let now = new Date();
    const c = await redMain({ "merge.rerunOnRed": true }, { now: () => now });
    await poll(c.h);
    now = new Date(now.getTime() + 3 * 60 * 60_000);
    await poll(c.h);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "red" });
    expect(await paused(c.h, c.p.id)).toBe(true);
  });

  it("Zeitgrenze ab dem Rerun: Läufe nie fertig ⇒ timeout", async () => {
    let now = new Date();
    const c = await redMain({ "merge.rerunOnRed": true }, { now: () => now });
    await poll(c.h);
    c.h.scm.commitChecks![MERGE_SHA] = [{ id: "10", name: "tests", status: "in_progress" }];
    now = new Date(now.getTime() + 3 * 60 * 60_000);
    await poll(c.h);
    expect(await c.h.quine.autoMerge.mergeOf(c.t.id)).toMatchObject({ status: "timeout" });
    expect(await paused(c.h, c.p.id)).toBe(false);
  });
});

describe("Delta-Review (review.deltaAfterMerge) und Auto-Merge", () => {
  const changes = [{ file: "src/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }];
  /** Neuer Kopf SHA2 (Merge von main): CI grün, Delta-Review vorgemerkt und vergeben */
  async function delta(over: Record<string, unknown> = {}) {
    const c = await ready(over);
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [green(77)] };
    return c;
  }
  const startDelta = async (c: Awaited<ReturnType<typeof ready>>) => {
    expect(await c.h.quine.reviewAgent.noteDeltaHead(c.t.id, SHA2, SHA1, changes)).toBe(true);
    await c.h.quine.reviewAgent.begin(c.t.id, SHA2);
  };

  it("Delta-Review ohne Befunde zählt zusammen mit dem gültigen vollen Review: Merge", async () => {
    const c = await delta();
    await startDelta(c);
    await poll(c.h);
    expect(await blocker(c.h, c.t.id)).toBe("review-missing"); // läuft noch
    expect(merges(c.h)).toHaveLength(0);
    await c.h.quine.reviewAgent.complete({ runId: "rd", taskId: c.t.id, commit: SHA2, result: { findings: [] } });
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(1);
    expect(merges(c.h)[0]).toMatchObject({ opts: { expectedHeadSha: SHA2 } });
  });

  it("offener wichtiger Befund des vollen Reviews blockiert auch mit sauberem Delta-Review", async () => {
    const c = await delta();
    await c.h.quine.reviewAgent.complete({ runId: "r-imp", taskId: c.t.id, commit: SHA1, result: { findings: [{ severity: "important", file: "a.ts", reason: "kaputt" }] } });
    await startDelta(c);
    await c.h.quine.reviewAgent.complete({ runId: "rd", taskId: c.t.id, commit: SHA2, result: { findings: [] } });
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
    expect(await blocker(c.h, c.t.id)).toBe("review-findings");
  });

  it("wichtiger Befund des Delta-Reviews blockiert", async () => {
    const c = await delta();
    await startDelta(c);
    await c.h.quine.reviewAgent.complete({ runId: "rd", taskId: c.t.id, commit: SHA2, result: { findings: [{ severity: "important", file: "src/a.ts", reason: "Seite von main verloren" }] } });
    await poll(c.h);
    expect(await blocker(c.h, c.t.id)).toBe("review-findings");
    expect(merges(c.h)).toHaveLength(0);
  });

  it("ohne gültiges volles Review gilt der Kopf als ungeprüft: Delta-Ergebnis wird verworfen, volles Review vorgemerkt (kein Hängen)", async () => {
    const c = await delta();
    await startDelta(c);
    // das volle Review des Basis-Kopfs wird ungültig (z. B. aus dem Zustand entfernt)
    const file = join(c.h.dataDir, "review-agent.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as { results: Record<string, { commit: string }> };
    for (const [k, v] of Object.entries(state.results)) if (v.commit === SHA1) delete state.results[k];
    writeFileSync(file, JSON.stringify(state));
    const fresh = new ReviewAgent((c.h.quine.reviewAgent as unknown as { deps: ConstructorParameters<typeof ReviewAgent>[0] }).deps);
    expect(await fresh.reviewFor(c.t.id, SHA2)).toBeUndefined();
    await fresh.complete({ runId: "rd", taskId: c.t.id, commit: SHA2, result: { findings: [] } });
    expect(await fresh.reviewFor(c.t.id, SHA2)).toBeUndefined();
    expect(await fresh.pendingCommit(c.t.id)).toBe(SHA2);
  });

  it("ungültiges Delta-Ergebnis oder gescheiterter Job: Rückfall auf volles Review", async () => {
    const c = await delta();
    await startDelta(c);
    await c.h.quine.reviewAgent.complete({ runId: "rd", taskId: c.t.id, commit: SHA2, result: { notice: "Datei fehlte" } });
    expect(await c.h.quine.reviewAgent.pendingCommit(c.t.id)).toBe(SHA2);
    expect(await c.h.quine.reviewAgent.deltaFor(c.t.id, SHA2)).toBeUndefined(); // das zweite Review ist voll
    await poll(c.h);
    expect(await blocker(c.h, c.t.id)).toBe("review-missing");
    const d = await delta();
    await startDelta(d);
    await d.h.quine.reviewAgent.deltaFailed(d.t.id, SHA2);
    expect(await d.h.quine.reviewAgent.pendingCommit(d.t.id)).toBe(SHA2);
    await d.h.quine.reviewAgent.begin(d.t.id, SHA2);
    await d.h.quine.reviewAgent.complete({ runId: "rf", taskId: d.t.id, commit: SHA2, result: { findings: [] } });
    await poll(d.h);
    expect(merges(d.h)).toHaveLength(1);
  });

  it("ein Delta-Review auf einem Delta-Review: die Kette löst sich auf, Befunde der Basis bleiben", async () => {
    const c = await delta();
    await startDelta(c);
    await c.h.quine.reviewAgent.complete({ runId: "rd", taskId: c.t.id, commit: SHA2, result: { findings: [{ severity: "minor", file: "src/a.ts", reason: "Hinweis" }] } });
    const SHA3 = "3".repeat(40);
    expect(await c.h.quine.reviewAgent.noteDeltaHead(c.t.id, SHA3, SHA2, changes)).toBe(true);
    await c.h.quine.reviewAgent.begin(c.t.id, SHA3);
    await c.h.quine.reviewAgent.complete({ runId: "rd2", taskId: c.t.id, commit: SHA3, result: { findings: [] } });
    const merged = await c.h.quine.reviewAgent.reviewFor(c.t.id, SHA3);
    expect(merged).toMatchObject({ mode: "delta", baseCommit: SHA2 });
    expect(merged?.findings.map((f) => f.reason)).toEqual(["Hinweis"]);
  });

  it("markReviewedUnchanged nach einem Delta-Review übernimmt ein eigenständiges Ergebnis", async () => {
    const c = await delta();
    await startDelta(c);
    await c.h.quine.reviewAgent.complete({ runId: "rd", taskId: c.t.id, commit: SHA2, result: { findings: [] } });
    const SHA3 = "3".repeat(40);
    expect(await c.h.quine.reviewAgent.markReviewedUnchanged(c.t.id, SHA3, SHA2)).toBe(true);
    const taken = await c.h.quine.reviewAgent.reviewFor(c.t.id, SHA3);
    expect(taken?.mode).toBeUndefined();
    expect(taken?.notice).toContain("Ergebnis übernommen");
  });
});

describe("Übernahme ohne Änderung (markReviewedUnchanged) und Auto-Merge", () => {
  it("saubere Übernahme nach konfliktfreiem Merge von main gilt als gültiges Review: kein review-invalid, Merge", async () => {
    const c = await ready();
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [green(77)] };
    expect(await c.h.quine.reviewAgent.markReviewedUnchanged(c.t.id, SHA2, SHA1)).toBe(true);
    await poll(c.h);
    expect(await blocker(c.h, c.t.id)).toBeUndefined();
    expect(merges(c.h)).toHaveLength(1);
    expect(merges(c.h)[0]).toMatchObject({ opts: { expectedHeadSha: SHA2 } });
  });

  it("Übernahme mit offenem wichtigem Befund blockiert weiter mit review-findings", async () => {
    const c = await ready();
    await c.h.quine.reviewAgent.complete({ runId: "r-imp", taskId: c.t.id, commit: SHA1, result: { findings: [{ severity: "important", file: "a.ts", reason: "kaputt" }] } });
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [green(77)] };
    await c.h.quine.reviewAgent.markReviewedUnchanged(c.t.id, SHA2, SHA1);
    await poll(c.h);
    expect(await blocker(c.h, c.t.id)).toBe("review-findings");
    expect(merges(c.h)).toHaveLength(0);
  });

  it("ein echtes ungültiges Review wird nicht übernommen: weiterhin ungeprüft/ungültig, kein Merge", async () => {
    const c = await ready();
    await c.h.quine.reviewAgent.complete({ runId: "r-bad", taskId: c.t.id, commit: SHA1, result: { notice: "Datei fehlte" } });
    c.h.scm.checks![c.pr] = { headSha: SHA2, runs: [green(77)] };
    await c.h.quine.reviewAgent.markReviewedUnchanged(c.t.id, SHA2, SHA1);
    expect(await c.h.quine.reviewAgent.reviewFor(c.t.id, SHA2)).toBeUndefined();
    await poll(c.h);
    expect(merges(c.h)).toHaveLength(0);
  });
});
