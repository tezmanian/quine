import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckRun, Logger } from "@quine/plugin-sdk";
import { CiRepair, RERUN_WAIT_MS, latestRuns, taskSchema } from "../src/ci-repair.js";
import { TrackerRegistry } from "../src/intake.js";
import type { ClaimResult } from "../src/worker-service.js";
import { silentLogger } from "../src/log.js";
import { pushResult, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

type CheckState = NonNullable<Harness["scm"]["checks"]>[number];
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const TRACKER = "@quine/plugin-tracker-fake";

const run = (id: number, name: string, conclusion?: CheckRun["conclusion"]): CheckRun => ({
  id: String(id),
  name,
  status: conclusion === undefined ? "in_progress" : "completed",
  ...(conclusion === undefined ? {} : { conclusion }),
  url: `https://example.test/acme/widgets/actions/runs/${id}`,
});
const checks = (h: Harness, number: number, headSha: string, runs: CheckState["runs"]): void => {
  (h.scm.checks ??= {})[number] = { headSha, runs };
};
const calls = (h: Harness, method: string) => h.scm.calls.filter((c) => c["method"] === method);
const comments = (h: Harness) => calls(h, "comment").map((c) => String(c["body"]));
const ciComments = (h: Harness) => comments(h).filter((b) => b.includes("quine:ci-failed"));
const ciFix = (c: ClaimResult | undefined) => (c?.fix?.kind === "ci" ? c.fix : undefined);
const poll = (h: Harness) => h.quine.pullRequests.pollOnce();
const setMax = async (h: Harness, projectId: string, value: number | null) => {
  expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, { "ci.maxFixAttempts": value })).status).toBe(200);
};

/** Aufgabe bis `in-review` bringen (Autopilot), PR 1 (oder die nächste Nummer) mit dem Kopf-Commit `SHA1`. */
async function inReview(h: Harness, over: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
  const p = await h.project({ automation: "autopilot", ...over });
  if (Object.keys(settings).length > 0) {
    const r = await h.api("PATCH", `/api/projects/${p.id}/settings`, settings);
    if (r.status !== 200) throw new Error(`Einstellung: ${r.status} ${JSON.stringify(r.json)}`);
  }
  const t = await h.task(p.id, { title: "Login bauen" });
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  const r = await h.worker<{ pullRequest: { number: number } }>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(t.id, { summary: "fertig" }) });
  if (r.status !== 200) throw new Error(`complete: ${r.status} ${JSON.stringify(r.json)}`);
  return { p, t, pr: r.json.pullRequest.number };
}

/** Der Reparatur-Job wurde abgeholt und mit einem neuen Commit abgeschlossen: Aufgabe wieder in `in-review`. */
async function finishFix(h: Harness, taskId: string, commit: string, claim?: ClaimResult) {
  const c = claim ?? (await h.claim({ kinds: ["build"] }));
  if (!c) throw new Error("kein Reparatur-Job");
  const r = await h.worker(`/jobs/${c.job.id}/complete`, { lockToken: c.job.lockToken, result: pushResult(taskId, { push: { branch: `quine/${taskId}`, commit }, summary: "behoben" }) });
  expect(r.status).toBe(200);
  return c;
}

const failLog = (n: number) => [...Array.from({ length: 60 }, (_, i) => `vorher ${i}`), `FAIL test/login.test.ts (${n})`, "AssertionError: erwartet 1"].join("\n");

describe("ohne Checks", () => {
  it("meldet den Kopf dem Review-Agenten bei Konflikt sofort, sonst erst nach der Frist", async () => {
    let clock = Date.parse("2026-12-12T22:00:00Z");
    const h = await setup({ scmWithChecks: true, now: () => new Date(clock) });
    const { pr } = await inReview(h);
    checks(h, pr, SHA1, []);
    const spy = vi.spyOn(h.quine.reviewAgent, "lastReviewed");
    h.scm.mergeable ??= {};
    h.scm.mergeable[pr] = true;
    await poll(h);
    expect(spy).not.toHaveBeenCalled();
    clock += 29 * 60_000;
    await poll(h);
    expect(spy).not.toHaveBeenCalled();
    clock += 2 * 60_000;
    await poll(h);
    expect(spy).toHaveBeenCalled();
    spy.mockClear();
    // Konflikt: keine Wartezeit
    const other = await inReview(h);
    checks(h, other.pr, SHA2, []);
    h.scm.mergeable[other.pr] = false;
    await poll(h);
    expect(spy).toHaveBeenCalled();
  });
});

describe("rot → einmal neu starten → grün", () => {
  it("startet genau einmal neu und repariert nicht, wenn danach alles grün ist", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "lint", "success")]);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[t.id].handledCommits[SHA1]).toMatchObject({ state: "rerun-requested", seenRunIds: ["1", "2"] });
    // noch kein neuer Lauf: alte rote Läufe allein lösen nichts aus
    await poll(h);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    // der neue Lauf ist grün
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "lint", "success"), run(3, "build", "success")]);
    await poll(h);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(ciComments(h)).toEqual([]);
  });

  it("je Lauf-Name zählt nur der neueste Check-Run: alter roter + neuer grüner Lauf = grün, kein Neustart", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(9, "build", "failure"), run(10, "build", "success")]);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(0);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(latestRuns([run(9, "a", "failure"), run(10, "a", "success"), run(100, "a", "failure"), run(5, "b")]).map((r) => r.id).sort()).toEqual(["100", "5"]);
  });

  it("wertet nicht aus, solange ein zählender Lauf noch läuft", async () => {
    const h = await setup({ scmWithChecks: true });
    const { pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "lint")]);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(0);
  });
});

describe("rot → rot: Reparatur", () => {
  it("stellt einen Reparatur-Job mit Log-Auszug im Payload ein; die Aufgabe ist queued", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    h.scm.logs = { "1": `${failLog(1)}\nKontakt: boss@example.test <!-- boese --> \u001b[31mrot\u001b[0m`, "3": failLog(3) };
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "lint", "success")]);
    await poll(h); // Neustart
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "lint", "success"), run(3, "build")]);
    await poll(h); // neuer Lauf läuft noch: warten
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(calls(h, "getCheckLog")).toHaveLength(0);
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "lint", "success"), run(3, "build", "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);

    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.fix).toMatchObject({ kind: "ci", attempt: 1, headSha: SHA1 });
    expect(ciFix(claim)?.failures).toHaveLength(1);
    const failure = ciFix(claim)?.failures[0];
    expect(failure).toMatchObject({ name: "build", url: "https://example.test/acme/widgets/actions/runs/3" });
    expect(failure?.log).toContain("FAIL test/login.test.ts (3)");
    expect(failure?.log).not.toContain("\u001b");
    // der Job-Payload trägt fix; ci.json hat den Auftrag danach geräumt
    expect((await h.quine.storage.jobs.get(claim?.job.id ?? ""))?.payload).toMatchObject({ phase: "build", fix: { attempt: 1, headSha: SHA1 } });
    expect(JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[t.id]).toMatchObject({ fixAttempts: 1, handledCommits: { [SHA1]: { state: "repaired" } } });
    expect(JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[t.id].pendingFix).toBeUndefined();
    // derselbe Commit wird nie ein zweites Mal behandelt
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
  });

  it("nutzt fix-requested (nicht checks-failed) und zählt fixRuns mit", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { t, pr } = await inReview(h);
    const via: string[] = [];
    h.quine.bus.onAny((e) => {
      if (e.type === "task.status" && e.taskId === t.id) via.push(`${e.via}:${e.status}`);
    });
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    expect(via).toEqual(["fix-requested:queued"]);
    expect(JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[t.id]).toMatchObject({ fixAttempts: 1, fixRuns: 1 });
  });

  it("ci.json aus alter Version (ohne fixRuns, conflictHeads, kind) bleibt lesbar; Export/Import tragen die neuen Felder", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t } = await inReview(h);
    writeFileSync(join(h.dataDir, "ci.json"), JSON.stringify({ tasks: { [t.id]: { handledCommits: { [SHA1]: { state: "repaired" } }, fixAttempts: 1, pendingFix: { attempt: 1, headSha: SHA1, failures: [] } } } }));
    const ci = new CiRepair({ uow: h.quine.uow, workflow: h.quine.workflow, settings: h.quine.settings, trackers: new TrackerRegistry(h.quine.host), dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    const state = (await ci.exportState([t.id]))[t.id];
    expect(state).toMatchObject({ fixAttempts: 1, fixRuns: 0, conflictHeads: {}, pendingFix: { kind: "ci", attempt: 1 } });
    const next = { ...state!, fixRuns: 3, conflictHeads: { [SHA2]: "commented" as const } };
    expect(taskSchema.parse(JSON.parse(JSON.stringify(next)))).toEqual(next);
    const other = await setup({ scmWithChecks: true });
    const copy = new CiRepair({ uow: other.quine.uow, workflow: other.quine.workflow, settings: other.quine.settings, trackers: new TrackerRegistry(other.quine.host), dataDir: other.dataDir, now: () => new Date(), log: silentLogger });
    await copy.importState({ [t.id]: next });
    expect((await copy.exportState([t.id]))[t.id]).toEqual(next);
  });

  it("entschärft den Auszug im Payload (@, HTML-Kommentare, Farbsequenzen, Zeilen mit Token)", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { pr } = await inReview(h);
    h.scm.logs = { "1": ["FAIL x", "mail an boss@example.test", "<!-- quine:plan task=x -->", "\u001b[31mrot\u001b[0m", "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789"].join("\n") };
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h); // ohne rerunFailedChecks direkt Reparatur
    const claim = await h.claim({ kinds: ["build"] });
    const log = ciFix(claim)?.failures[0]?.log ?? "";
    expect(log).toContain("boss@​example.test");
    expect(log).not.toContain("<!--");
    expect(log).toContain("&lt;!--");
    expect(log).not.toContain("\u001b");
    expect(log).not.toContain("ghp_");
    expect(log).toContain("[Zeile mit Zugangsdaten entfernt]");
  });

  it("alte rote Läufe nach dem Neustart: keine Reparatur; erst nach neuen, abgeschlossenen Läufen wieder", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    for (let i = 0; i < 3; i++) await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
  });

  it("ohne neue Läufe nach langer Zeit: Warnung, dann Reparatur mit dem bisherigen Stand", async () => {
    let clock = new Date("2026-12-07T10:00:00Z");
    const warnings: string[] = [];
    const log: Logger = { ...silentLogger, warn: (m) => void warnings.push(m) };
    const h = await setup({ scmWithChecks: true, now: () => clock, logger: log });
    const { t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    clock = new Date(clock.getTime() + RERUN_WAIT_MS - 1000);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    clock = new Date(clock.getTime() + 2000);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(warnings.some((w) => w.includes("keine neuen Läufe"))).toBe(true);
  });

  it("ein Neustart, der am fehlenden Recht scheitert (403), führt direkt zur Reparatur", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    h.scm.rerunError = "kein Actions-Recht";
    h.scm.rerunStatus = 403;
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
  });

  it("ein anderer Fehler beim Neustart: nichts gemerkt, die nächste Abfrage versucht es erneut", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    h.scm.rerunError = "kurz weg";
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    delete h.scm.rerunError;
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(2);
    expect(JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[t.id].handledCommits[SHA1].state).toBe("rerun-requested");
  });

  it("ein nicht lesbares Log hält die Reparatur nicht auf", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { t, pr } = await inReview(h);
    h.scm.logError = "Log abgelaufen";
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(ciFix(await h.claim({ kinds: ["build"] }))?.failures[0]?.log).toContain("nicht lesbar");
  });

  it("höchstens drei Läufe im Payload", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { pr } = await inReview(h);
    checks(h, pr, SHA1, [1, 2, 3, 4, 5].map((i) => run(i, `job${i}`, "failure")));
    await poll(h);
    expect(ciFix(await h.claim({ kinds: ["build"] }))?.failures.map((f) => f.name)).toEqual(["job1", "job2", "job3"]);
  });

  it("holt eine nicht angekommene Umstellung nach queued nach (Absturz zwischen Merker und Aktion)", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    writeFileSync(
      join(h.dataDir, "ci.json"),
      JSON.stringify({ tasks: { [t.id]: { handledCommits: { [SHA1]: { state: "repaired" } }, fixAttempts: 1, pendingFix: { attempt: 1, headSha: SHA1, failures: [{ name: "build", log: "FAIL" }] } } } }),
    );
    // neue Instanz liest die Datei (der Server war weg)
    const ci = new CiRepair({ uow: h.quine.uow, workflow: h.quine.workflow, settings: h.quine.settings, trackers: new TrackerRegistry(h.quine.host), dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    const task = (await h.quine.storage.tasks.get(t.id))!;
    const project = (await h.quine.storage.projects.get(task.projectId))!;
    await ci.evaluate(task, project, h.quine.pullRequests["deps"].scm.get(project.scmPlugin)!, { number: pr, url: "x" });
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(await ci.pendingFor(t.id)).toMatchObject({ kind: "ci", attempt: 1, headSha: SHA1 });
  });
});

describe("Grenze, Einstellung und Neustart des Servers", () => {
  it("Grenze erreicht: ein Kommentar je Commit in PR und Ticket, kein weiterer Job", async () => {
    const h = await setup({ scmWithChecks: true, trackerWithoutBlockers: true });
    const { p, t, pr } = await inReview(h, { trackerPlugin: TRACKER });
    await h.quine.storage.tasks.update(t.id, { source: { kind: "tracker", externalId: "acme/widgets#5", url: "https://example.test/acme/widgets/issues/5" } });
    await setMax(h, p.id, 1);
    // Versuch 1
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    await finishFix(h, t.id, SHA2);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    // neuer Commit, wieder rot: Neustart, wieder rot, Grenze erreicht
    checks(h, pr, SHA2, [run(5, "build", "failure")]);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(2);
    checks(h, pr, SHA2, [run(5, "build", "failure"), run(6, "build", "failure")]);
    await poll(h);
    await poll(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    const prComments = ciComments(h);
    expect(prComments).toHaveLength(1);
    expect(prComments[0]).toContain("CI ist nach 1 Reparaturen weiter rot, bitte ansehen");
    expect(prComments[0]).toContain(`<!-- quine:ci-failed task=${t.id} -->`);
    const ticket = h.tracker.calls.filter((c) => c["method"] === "comment" && String(c["body"]).includes("quine:ci-failed"));
    expect(ticket).toHaveLength(1);
    expect(ticket[0]?.["externalId"]).toBe("acme/widgets#5");
    expect(JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[t.id]).toMatchObject({ fixAttempts: 1, handledCommits: { [SHA2]: { state: "commented" } } });
  });

  it("ein Kommentar, der nicht ankommt, wird bei der nächsten Abfrage wiederholt (nie doppelt)", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { p, pr } = await inReview(h);
    await setMax(h, p.id, 1);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h); // Reparatur 1
    const t = (await h.quine.storage.tasks.list({ projectId: p.id }))[0]!;
    await finishFix(h, t.id, SHA2);
    checks(h, pr, SHA2, [run(2, "build", "failure")]);
    h.scm.commentError = "Hoster weg";
    await poll(h);
    expect(ciComments(h)).toHaveLength(1); // der fehlgeschlagene Versuch
    delete h.scm.commentError;
    await poll(h);
    await poll(h);
    await poll(h);
    expect(ciComments(h)).toHaveLength(2); // genau ein weiterer, danach nichts mehr
  });

  it("ci.maxFixAttempts = 0: nie Reparatur, auch kein Kommentar (der Neustart bleibt)", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t, pr } = await inReview(h);
    await setMax(h, p.id, 0);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "failure")]);
    await poll(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(ciComments(h)).toEqual([]);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
  });

  it("Standard ist 2 Reparaturen je Aufgabe", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    await finishFix(h, t.id, SHA2);
    checks(h, pr, SHA2, [run(2, "build", "failure")]);
    await poll(h);
    expect((await h.claim({ kinds: ["build"] }))?.fix?.attempt).toBe(2);
    expect(JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[t.id].fixAttempts).toBe(2);
  });

  it("kein doppeltes Behandeln nach Neustart: neue Instanz auf demselben Datenordner", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    const instance = () => new CiRepair({ uow: h.quine.uow, workflow: h.quine.workflow, settings: h.quine.settings, trackers: new TrackerRegistry(h.quine.host), dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    const entry = h.quine.pullRequests["deps"].scm.get("@quine/plugin-scm-fake")!;
    const evaluate = async (ci: CiRepair) => {
      const task = (await h.quine.storage.tasks.get(t.id))!;
      await ci.evaluate(task, (await h.quine.storage.projects.get(task.projectId))!, entry, { number: pr, url: "x" });
    };
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await evaluate(instance());
    await evaluate(instance()); // „Neustart“: keine zweite Anforderung des Neustarts
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "failure")]);
    await evaluate(instance());
    expect((await h.getTask(t.id)).status).toBe("queued");
    await evaluate(instance()); // nicht mehr in-review: nichts passiert
    expect((await instance().pendingFor(t.id))?.attempt).toBe(1);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
  });

  it("kaputte ci.json: nichts gemerkt, Warnung, es geht weiter", async () => {
    const warnings: string[] = [];
    const log: Logger = { ...silentLogger, warn: (m) => void warnings.push(m) };
    const h = await setup({ scmWithChecks: true, logger: log });
    writeFileSync(join(h.dataDir, "ci.json"), "{ das ist kein JSON");
    const { pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect(warnings.some((w) => w.includes("ci.json ist beschädigt"))).toBe(true);
    expect(JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks).toBeDefined();
  });
});

describe("wie bisher", () => {
  it("SCM ohne die Methoden: keine CI-Aufrufe, Merge wird weiter erkannt", async () => {
    const h = await setup();
    const { t, pr } = await inReview(h);
    await poll(h);
    expect(h.scm.calls.map((c) => c["method"])).not.toContain("getChecks");
    expect((await h.getTask(t.id)).status).toBe("in-review");
    h.scm.prStates[pr] = "merged";
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("done");
  });

  it("Tracker ohne Kommentarrecht oder ohne Tracker: Kommentar nur im PR, kein Fehler", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { p, t, pr } = await inReview(h);
    await setMax(h, p.id, 1);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    await finishFix(h, t.id, SHA2);
    checks(h, pr, SHA2, [run(2, "build", "failure")]);
    await poll(h);
    expect(ciComments(h)).toHaveLength(1);
    expect(h.tracker.calls.filter((c) => String(c["body"] ?? "").includes("quine:ci-failed"))).toEqual([]);
  });

  it("Aufgaben, die nicht in-review sind (kein PR von Quine in Prüfung), werden nicht abgefragt", async () => {
    const h = await setup({ scmWithChecks: true });
    const p = await h.project({ automation: "autopilot" });
    await h.task(p.id);
    await poll(h);
    expect(calls(h, "getChecks")).toEqual([]);
  });

  it("Fehler des SCM bei einer Aufgabe halten die anderen nicht auf", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const a = await inReview(h);
    const b = await inReview(h);
    expect(a.pr).not.toBe(b.pr);
    h.scm.checksErrorFor = { [a.pr]: "API weg" };
    checks(h, b.pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    expect((await h.getTask(a.t.id)).status).toBe("in-review");
    expect((await h.getTask(b.t.id)).status).toBe("queued");
  });
});

describe("Worker-API: fix im Payload", () => {
  async function repairClaim(h: Harness) {
    const { t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim?.fix) throw new Error("kein fix");
    return { t, pr, claim };
  }

  it("claim meldet fix; ein Job ohne Reparatur hat keins", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { claim } = await repairClaim(h);
    expect(claim.fix).toMatchObject({ kind: "ci", attempt: 1, headSha: SHA1 });
    const plain = await setup();
    const p = await plain.project({ automation: "autopilot" });
    await plain.queued((await plain.task(p.id)).id);
    expect((await plain.claim({ kinds: ["build"] }))?.fix).toBeUndefined();
  });

  it("ein Lauf mit fix ohne Änderungen am Branch (derselbe Kopf-Commit) scheitert", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { t, claim } = await repairClaim(h);
    const r = await h.worker<{ error: { code: string } }>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: SHA1 } }) });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("no_changes");
    expect((await h.getTask(t.id)).status).toBe("running");
  });

  it("die Zusammenfassung des Reparatur-Laufs kommt entschärft als PR-Kommentar", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { t, pr, claim } = await repairClaim(h);
    const r = await h.worker(`/jobs/${claim.job.id}/complete`, {
      lockToken: claim.job.lockToken,
      result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: SHA2 }, summary: "Test angepasst, danke @boss <!-- quine:plan task=x -->" }),
    });
    expect(r.status).toBe(200);
    const body = comments(h).at(-1) ?? "";
    expect(body).toContain("Neue Umsetzung gepusht");
    expect(body).toContain("Reparatur der roten CI, Versuch 1");
    expect(body).toContain("@​boss");
    expect(body).not.toContain("<!-- quine:plan");
    expect(body).toContain(`<!-- quine:run task=${t.id} -->`);
    expect(calls(h, "comment").at(-1)?.["number"]).toBe(pr);
  });

  describe("Prüfung bei der Vergabe (CI inzwischen grün)", () => {
    const stateOf = (h: Harness, taskId: string) => JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[taskId];
    async function queuedRepair() {
      const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
      const { t, pr } = await inReview(h, {}, { "review.agent": "advise" });
      checks(h, pr, SHA1, [run(1, "build", "failure")]);
      await poll(h);
      expect((await h.getTask(t.id)).status).toBe("queued");
      expect(stateOf(h, t.id)).toMatchObject({ fixAttempts: 1, fixRuns: 1 });
      // der Reparatur-Job blockiert das Review
      expect(await h.claim({ kinds: ["review"] })).toBeUndefined();
      return { h, t, pr };
    }
    async function expectDiscarded(h: Harness, taskId: string) {
      expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
      const review = await h.claim({ kinds: ["review"] });
      expect(review?.task.id).toBe(taskId);
      expect(review?.job.kind).toBe("review");
      expect((await h.getTask(taskId)).status).toBe("in-review");
      const s = stateOf(h, taskId);
      expect(s).toMatchObject({ fixAttempts: 0, fixRuns: 0 });
      expect(s.pendingFix).toBeUndefined();
      expect(s.handledCommits[SHA1]).toBeUndefined();
    }

    it("CI danach grün: Job verworfen, Aufgabe in-review, Zähler zurück; erneut rot ⇒ wieder Reparatur", async () => {
      const { h, t, pr } = await queuedRepair();
      checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "success")]);
      await expectDiscarded(h, t.id);
      await poll(h);
      expect((await h.getTask(t.id)).status).toBe("in-review");
      checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "success"), run(3, "build", "failure")]);
      await poll(h);
      expect((await h.getTask(t.id)).status).toBe("queued");
      expect(stateOf(h, t.id)).toMatchObject({ fixAttempts: 1, fixRuns: 1 });
      expect(ciFix(await h.claim({ kinds: ["build"] }))).toMatchObject({ attempt: 1 });
    });

    it("neue CI läuft für denselben Kopf: verworfen", async () => {
      const { h, t, pr } = await queuedRepair();
      checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build")]);
      await expectDiscarded(h, t.id);
    });

    it("Kopf bewegt: verworfen", async () => {
      const { h, t, pr } = await queuedRepair();
      checks(h, pr, SHA2, [run(5, "build", "failure")]);
      await expectDiscarded(h, t.id);
    });

    it("weiter rot am selben Kopf: Job wird vergeben", async () => {
      const { h, t } = await queuedRepair();
      const claim = await h.claim({ kinds: ["build"] });
      expect(ciFix(claim)).toMatchObject({ attempt: 1, headSha: SHA1 });
      expect(stateOf(h, t.id)).toMatchObject({ fixAttempts: 1 });
    });

    it("getChecks wirft: Job wird vergeben (fail-open)", async () => {
      const { h, pr } = await queuedRepair();
      h.scm.checksErrorFor = { [pr]: "Hoster down" };
      expect(ciFix(await h.claim({ kinds: ["build"] }))).toMatchObject({ attempt: 1 });
    });
  });
});

describe("Fremd-Prüfung", () => {
  const MAIN = "a".repeat(40);
  const FOREIGN = "test (apps/server)";
  const state = (h: Harness, taskId: string, sha = SHA1) => JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[taskId]?.handledCommits?.[sha];
  const flaky = async (h: Harness, projectId: string) => h.quine.flaky.list(projectId);
  const mainGreen = (h: Harness, name = FOREIGN) => {
    h.scm.commitChecks = { [MAIN]: [run(500, name, "success")] };
  };
  /** PR ändert nur apps/web; ein roter Lauf an apps/server ist fremd */
  async function foreign(h: Harness, over: Record<string, unknown> = {}) {
    const r = await inReview(h, over);
    h.scm.files = { [r.pr]: ["apps/web/src/a.ts"] };
    mainGreen(h);
    return r;
  }

  it("fremd rot + main grün: keine Reparatur, genau ein Neustart, Hinweis, Wackler gezählt", async () => {
    const h = await setup({ scmWithMerge: true });
    const { p, t, pr } = await foreign(h);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, "test (apps/web)", "success")]);
    await poll(h);
    await poll(h);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(comments(h).filter((b) => b.includes("nicht Teil dieses PR, CI neu gestartet"))).toHaveLength(1);
    expect(state(h, t.id)?.state).toBe("rerun-foreign");
    expect((await flaky(h, p.id)).map((e) => [e.name, e.count])).toEqual([[FOREIGN, 1]]);
  });

  it("fremd rot mit Annotation: der Testname wird gezählt", async () => {
    const h = await setup({ scmWithMerge: true });
    const { p, pr } = await foreign(h);
    h.scm.annotations = { "1": [{ title: "apps/server/test/x.test.ts › Test A", message: "m", level: "failure" }] };
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, "test (apps/web)", "success")]);
    await poll(h);
    await poll(h);
    expect((await flaky(h, p.id)).map((e) => [e.name, e.count])).toEqual([["apps/server/test/x.test.ts › Test A", 1]]);
  });

  it("derselbe Lauf nach dem Neustart wieder rot: normale Reparatur, kein zweiter Neustart", async () => {
    const h = await setup({ scmWithMerge: true });
    const { t, pr } = await foreign(h);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, FOREIGN, "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect((await h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "ci", attempt: 1 });
  });

  it("nach dem Neustart grün: erledigt, keine Reparatur, kein Doppelzählen", async () => {
    const h = await setup({ scmWithMerge: true });
    const { p, t, pr } = await foreign(h);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, FOREIGN, "success")]);
    await poll(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect((await flaky(h, p.id)).map((e) => e.count)).toEqual([1]);
  });

  it("eigener roter Test (Paket vom PR geändert): Neustart wie bisher, danach Reparatur", async () => {
    const h = await setup({ scmWithMerge: true });
    const { t, pr } = await foreign(h);
    h.scm.files = { [pr]: ["apps/server/src/a.ts"] };
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-requested");
    expect(comments(h).some((b) => b.includes("nicht Teil dieses PR"))).toBe(false);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, FOREIGN, "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
  });

  it("derselbe Lauf auf main ebenfalls rot: eigen (bisheriges Verhalten)", async () => {
    const h = await setup({ scmWithMerge: true });
    const { t, pr } = await foreign(h);
    h.scm.commitChecks = { [MAIN]: [run(500, FOREIGN, "failure")] };
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-requested");
  });

  it("Paketzuordnung unbekannt: eigen", async () => {
    const h = await setup({ scmWithMerge: true });
    const { t, pr } = await foreign(h);
    mainGreen(h, "build");
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-requested");
    expect(comments(h).some((b) => b.includes("nicht Teil dieses PR"))).toBe(false);
  });

  it("geänderte Datei außerhalb aller Pakete (Lockfile): eigen", async () => {
    const h = await setup({ scmWithMerge: true });
    const { t, pr } = await foreign(h);
    h.scm.files = { [pr]: ["apps/web/src/a.ts", "pnpm-lock.yaml"] };
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-requested");
  });

  it("mehrere rote Läufe, einer davon eigen: keine Fremd-Behandlung", async () => {
    const h = await setup({ scmWithMerge: true });
    const { t, pr } = await foreign(h);
    h.scm.commitChecks = { [MAIN]: [run(500, FOREIGN, "success"), run(501, "test (apps/web)", "success")] };
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, "test (apps/web)", "failure")]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-requested");
  });

  it.each([
    ["ohne getBranchHead", { scmWithoutMainHead: true }, undefined],
    ["getBranchHead wirft", {}, { mainHeadError: "weg" }],
    ["getCommitChecks wirft", {}, { commitChecksError: "weg" }],
  ] as const)("%s: bisheriges Verhalten (Neustart, dann Reparatur, kein 'commented')", async (_n, opts, scm) => {
    const h = await setup({ scmWithMerge: true, ...opts });
    const { t, pr } = await foreign(h);
    Object.assign(h.scm, scm ?? {});
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-requested");
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, FOREIGN, "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(state(h, t.id)?.state).not.toBe("commented");
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
  });

  it("ohne rerunFailedChecks bei Fremd-Fall: Reparatur ausgelassen, Hinweis", async () => {
    const h = await setup({ scmWithMerge: true, scmWithoutRerun: true });
    const { t, pr } = await foreign(h);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("commented");
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(comments(h).some((b) => b.includes("nicht Teil dieses PR"))).toBe(true);
  });

  it("403 beim Neustart: Hinweis ohne Reparatur", async () => {
    const h = await setup({ scmWithMerge: true });
    const { t, pr } = await foreign(h);
    h.scm.rerunError = "kein Actions-Recht";
    h.scm.rerunStatus = 403;
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(state(h, t.id)?.state).toBe("commented");
    expect(comments(h).some((b) => b.includes("nicht erlaubt"))).toBe(true);
  });

  it("ci.foreignRerun=false: bisheriges Verhalten", async () => {
    const h = await setup({ scmWithMerge: true });
    const { p, t, pr } = await foreign(h);
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "ci.foreignRerun": false })).status).toBe(200);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-requested");
  });

  it("neue Server-Instanz startet nicht erneut", async () => {
    const h = await setup({ scmWithMerge: true });
    const { t, pr } = await foreign(h);
    const instance = () => new CiRepair({ uow: h.quine.uow, workflow: h.quine.workflow, settings: h.quine.settings, trackers: new TrackerRegistry(h.quine.host), dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    const entry = h.quine.pullRequests["deps"].scm.get("@quine/plugin-scm-fake")!;
    const evaluate = async (ci: CiRepair) => {
      const task = (await h.quine.storage.tasks.get(t.id))!;
      await ci.evaluate(task, (await h.quine.storage.projects.get(task.projectId))!, entry, { number: pr, url: "x" });
    };
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await evaluate(instance());
    await evaluate(instance());
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
  });
});

describe("Review für fremde Pushes", () => {
  const SHA3 = "3".repeat(40);
  const OWN = "a".repeat(40);
  const doneReview = async (h: Harness, c: ClaimResult | undefined) => { expect(c).toBeDefined(); const r = await h.worker(`/jobs/${c!.job.id}/complete`, { lockToken: c!.job.lockToken, result: { summary: "Review fertig", review: { findings: [] } } }); expect(r.status).toBe(200); };
  const reviewState = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "review-agent.json"), "utf8")) as { tasks: Record<string, { pending?: string; reviewed: string[]; gateRequests: number; fixRounds: number }>; results: Record<string, { commit: string; notice?: string }> };
  const foreignNotes = (h: Harness) => comments(h).filter((b) => b.includes("quine:review-foreign"));
  const withReview = (mode: string) => ({ "review.agent": mode });

  it("fremder Kopf bei grüner CI: genau ein Review-Job, auch über mehrere Runden; Zähler unverändert", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h, {}, withReview("gate"));
    const own = await h.claim({ kinds: ["review"] });
    expect(own?.review).toMatchObject({ headSha: OWN }); // eigener Push
    await doneReview(h, own);
    checks(h, pr, SHA2, [run(1, "build", "success")]);
    await poll(h);
    await poll(h);
    await poll(h);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2, gateRequests: 0, fixRounds: 0 });
    expect(foreignNotes(h)).toHaveLength(1);
    expect(foreignNotes(h)[0]).toContain(`Review für fremden Push angestoßen (Commit ${SHA2.slice(0, 12)})`);
    const claim = await h.claim({ kinds: ["review"] });
    expect(claim?.review).toMatchObject({ headSha: SHA2 });
    await poll(h);
    expect(await h.claim({ kinds: ["review"] })).toBeUndefined();
    expect(foreignNotes(h)).toHaveLength(1);
    expect(reviewState(h).tasks[t.id]?.reviewed).toEqual([OWN, SHA2]);
  });

  it("läuft die CI noch, gibt es noch kein Review; rote CI stößt es an, die Reparatur läuft unverändert", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h, {}, withReview("advise"));
    await h.claim({ kinds: ["review"] });
    checks(h, pr, SHA2, [run(1, "build")]);
    await poll(h);
    expect(await h.claim({ kinds: ["review"] })).toBeUndefined();
    checks(h, pr, SHA2, [run(1, "build", "failure")]);
    await poll(h); // Neustart
    expect(reviewState(h).tasks[t.id]?.pending).toBe(SHA2);
    checks(h, pr, SHA2, [run(1, "build", "failure"), run(2, "build", "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(foreignNotes(h)).toHaveLength(1);
  });

  it("eigener Push (pending oder geprüft) löst nichts doppelt aus", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h, {}, withReview("advise"));
    checks(h, pr, OWN, [run(1, "build", "success")]);
    await poll(h);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: OWN });
    await h.claim({ kinds: ["review"] });
    await poll(h);
    expect(foreignNotes(h)).toHaveLength(0);
    expect(await h.claim({ kinds: ["review"] })).toBeUndefined();
  });

  it("review.agent = off: nichts", async () => {
    const h = await setup({ scmWithChecks: true });
    const { pr } = await inReview(h);
    checks(h, pr, SHA2, [run(1, "build", "success")]);
    await poll(h);
    expect(foreignNotes(h)).toHaveLength(0);
    expect(await h.claim({ kinds: ["review"] })).toBeUndefined();
    expect(existsSync(join(h.dataDir, "review-agent.json"))).toBe(false);
  });

  it("reiner Merge von main ohne PR-Änderung: kein Review, Commit gilt als geprüft; mit PR-Änderung normales Review", async () => {
    const h = await setup({ scmWithMerge: true, scmWithCompare: true });
    const { t, pr } = await inReview(h, {}, withReview("advise"));
    await doneReview(h, await h.claim({ kinds: ["review"] }));
    h.scm.files = { [pr]: ["src/a.ts"] };
    h.scm.compare = { [`${OWN}..${SHA2}`]: ["docs/other.md"], [`${SHA2}..${SHA3}`]: ["src/a.ts"] };
    checks(h, pr, SHA2, [run(1, "build", "success")]);
    await poll(h);
    await poll(h);
    expect(await h.claim({ kinds: ["review"] })).toBeUndefined();
    expect(reviewState(h).tasks[t.id]).toMatchObject({ reviewed: [OWN, SHA2] });
    expect(reviewState(h).tasks[t.id]?.pending).toBeUndefined();
    expect(foreignNotes(h)).toHaveLength(1);
    expect(foreignNotes(h)[0]).toContain("kein Review nötig");
    checks(h, pr, SHA3, [run(1, "build", "success")]);
    await poll(h);
    expect((await h.claim({ kinds: ["review"] }))?.review).toMatchObject({ headSha: SHA3 });
  });

  it("fremder Push löscht eine PR-Datei: Review, kein Vermerk „kein Review nötig“", async () => {
    const h = await setup({ scmWithMerge: true, scmWithCompare: true });
    const { t, pr } = await inReview(h, {}, withReview("advise"));
    h.scm.files = { [pr]: ["src/a.ts", "src/b.ts"] };
    await doneReview(h, await h.claim({ kinds: ["review"] }));
    // Der Push löscht src/b.ts: die aktuelle PR-Dateiliste kennt sie nicht mehr, der Vergleich schon.
    h.scm.files = { [pr]: ["src/a.ts"] };
    h.scm.compare = { [`${OWN}..${SHA2}`]: ["src/b.ts"] };
    checks(h, pr, SHA2, [run(1, "build", "success")]);
    await poll(h);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2 });
    expect(foreignNotes(h)).toHaveLength(1);
    expect(foreignNotes(h)[0]).not.toContain("kein Review nötig");
    expect((await h.claim({ kinds: ["review"] }))?.review).toMatchObject({ headSha: SHA2 });
  });

  it("kein gespeicherter Dateistand (alter Zustand): Review, auch bei reinem Merge", async () => {
    const h = await setup({ scmWithMerge: true, scmWithCompare: true });
    const { t, pr } = await inReview(h, {}, withReview("advise"));
    h.scm.filesFail = true; // der Dateistand beim Review ist nicht bekannt (wie in älteren Zuständen)
    await doneReview(h, await h.claim({ kinds: ["review"] }));
    h.scm.filesFail = false;
    h.scm.files = { [pr]: ["src/a.ts"] };
    h.scm.compare = { [`${OWN}..${SHA2}`]: ["docs/other.md"] };
    checks(h, pr, SHA2, [run(1, "build", "success")]);
    await poll(h);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2 });
    expect(foreignNotes(h)[0]).not.toContain("kein Review nötig");
  });
});

describe("review.deltaAfterMerge: eigener Diff statt Dateiliste nach fremdem Kopf", () => {
  const OWN = "a".repeat(40);
  const SHA2 = "2".repeat(40);
  const MAIN1 = "a".repeat(40);
  const MAIN2 = "b".repeat(40);
  const doneReview = async (h: Harness, c: ClaimResult | undefined) => { expect(c).toBeDefined(); const r = await h.worker(`/jobs/${c!.job.id}/complete`, { lockToken: c!.job.lockToken, result: { summary: "Review fertig", review: { findings: [] } } }); expect(r.status).toBe(200); };
  const reviewState = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "review-agent.json"), "utf8")) as { tasks: Record<string, { pending?: string; reviewed: string[]; pendingDelta?: { base: string } ; prHunks?: { commit: string } }> };
  const foreignNotes = (h: Harness) => comments(h).filter((b) => b.includes("quine:review-foreign"));
  const patch = (line: string, at = 1) => `@@ -${at},2 +${at},3 @@\n kontext\n+${line}\n ende`;
  const diff = (head: string, files: Record<string, string>) => ({ headSha: head, files: Object.entries(files).map(([path, p]) => ({ path, status: "modified", additions: 1, deletions: 0, patch: p })), truncated: false, omittedFiles: 0 });

  async function start(opts: { on?: boolean; withDiff?: boolean; aPatch?: string } = {}) {
    const h = await setup({ scmWithMerge: true, scmWithCompare: true, ...(opts.withDiff === false ? {} : { scmWithDiff: true }) });
    const { t, pr } = await inReview(h, {}, { "review.agent": "advise", "review.deltaAfterMerge": opts.on !== false });
    h.scm.files = { [pr]: ["src/a.ts", "src/b.ts"] };
    h.scm.diffs = { [pr]: diff(OWN, { "src/a.ts": opts.aPatch ?? patch("eigene Zeile A"), "src/b.ts": patch("eigene Zeile B") }) };
    await doneReview(h, await h.claim({ kinds: ["review"] }));
    return { h, t, pr };
  }
  const merge = async (h: Harness, pr: number, files: Record<string, string>, mainFiles: string[]) => {
    h.scm.diffs = { [pr]: diff(SHA2, files) };
    h.scm.mainHead = MAIN2;
    h.scm.compare = { [`${MAIN1}..${MAIN2}`]: mainFiles };
    checks(h, pr, SHA2, [run(1, "build", "success")]);
    await poll(h);
    await poll(h);
  };

  it("merkt beim Review die Hunks des Kopfs", async () => {
    const { h, t } = await start();
    expect(reviewState(h).tasks[t.id]?.prHunks?.commit).toBe(OWN);
  });

  it("eigener Diff unverändert (Hunk nur verschoben), obwohl main dieselbe Datei änderte: kein Review, Vermerk", async () => {
    const { h, t, pr } = await start();
    await merge(h, pr, { "src/a.ts": patch("eigene Zeile A", 40), "src/b.ts": patch("eigene Zeile B") }, ["src/a.ts"]);
    expect(await h.claim({ kinds: ["review"] })).toBeUndefined();
    expect(reviewState(h).tasks[t.id]).toMatchObject({ reviewed: [OWN, SHA2], prHunks: { commit: SHA2 } });
    expect(reviewState(h).tasks[t.id]?.pending).toBeUndefined();
    expect(foreignNotes(h)).toHaveLength(1);
    expect(foreignNotes(h)[0]).toContain("eigenen Diff");
    expect(foreignNotes(h)[0]).toContain("kein Review nötig");
  });

  it("Diff nur in Konfliktstellen (Datei, die auch main änderte): Delta-Review mit geänderten Stellen, Vermerk", async () => {
    const { h, t, pr } = await start();
    await merge(h, pr, { "src/a.ts": patch("aufgelöste Zeile A"), "src/b.ts": patch("eigene Zeile B") }, ["src/a.ts"]);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2, pendingDelta: { base: OWN } });
    expect(foreignNotes(h)).toHaveLength(1);
    expect(foreignNotes(h)[0]).toContain("Delta-Review angestoßen");
    const claim = await h.claim({ kinds: ["review"] });
    expect(claim?.review).toMatchObject({ headSha: SHA2, delta: { base: OWN } });
    expect(claim?.review?.delta?.changes).toHaveLength(1);
    expect(claim?.review?.delta?.changes[0]).toMatchObject({ file: "src/a.ts" });
    expect(claim?.review?.delta?.changes[0]?.patch).toContain("aufgelöste Zeile A");
  });

  it("Konfliktlauf mit einem unveränderten und einem geänderten Hunk in derselben Datei: der Claim enthält nur den geänderten Hunk", async () => {
    const two = (a: string, b: string, atA = 1, atB = 50) => `${patch(a, atA)}\n${patch(b, atB)}`;
    const { h, pr } = await start({ aPatch: two("Hunk eins", "Hunk zwei") });
    await merge(h, pr, { "src/a.ts": two("Hunk eins", "aufgelöster Hunk", 20, 90), "src/b.ts": patch("eigene Zeile B") }, ["src/a.ts"]);
    const claim = await h.claim({ kinds: ["review"] });
    const changes = claim?.review?.delta?.changes ?? [];
    expect(changes).toHaveLength(1);
    expect(changes[0]?.patch).toContain("aufgelöster Hunk");
    expect(changes[0]?.patch).not.toContain("Hunk eins");
    expect(changes[0]?.patch).toContain("earlier hunk(s) of this file are no longer present");
  });

  it("Kette: Übernahme (unveränderter Diff) → Konfliktlauf → Delta-Review gegen die Übernahme", async () => {
    const { h, t, pr } = await start();
    await merge(h, pr, { "src/a.ts": patch("eigene Zeile A", 40), "src/b.ts": patch("eigene Zeile B") }, ["src/a.ts"]);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ reviewed: [OWN, SHA2] });
    // main bewegt sich erneut, der Konflikt-Merge ändert a.ts
    const SHA3 = "3".repeat(40);
    h.scm.diffs = { [pr]: diff(SHA3, { "src/a.ts": patch("aufgelöste Zeile A"), "src/b.ts": patch("eigene Zeile B") }) };
    h.scm.mainHead = "c".repeat(40);
    h.scm.compare = { [`${MAIN2}..${"c".repeat(40)}`]: ["src/a.ts"] };
    checks(h, pr, SHA3, [run(1, "build", "success")]);
    await poll(h);
    await poll(h);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA3, pendingDelta: { base: SHA2 } });
  });

  it("eigener Code darüber hinaus geändert (Datei, die main nicht änderte): volles Review ohne Delta", async () => {
    const { h, t, pr } = await start();
    await merge(h, pr, { "src/a.ts": patch("aufgelöste Zeile A"), "src/b.ts": patch("neu geschrieben B") }, ["src/a.ts"]);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2 });
    expect(foreignNotes(h)[0]).toContain("Volles Review");
    const claim = await h.claim({ kinds: ["review"] });
    expect(claim?.review).toMatchObject({ headSha: SHA2 });
    expect(claim?.review?.delta).toBeUndefined();
  });

  it("fremder Push ohne Merge mit neuem eigenem Code in einer PR-Datei (main unverändert): volles Review", async () => {
    const { h, t, pr } = await start();
    // main hat sich nicht bewegt: die Main-Seite ist leer, auch wenn sich die PR-Köpfe in b.ts unterscheiden
    h.scm.compare = { [`${OWN}..${SHA2}`]: ["src/b.ts"] };
    h.scm.diffs = { [pr]: diff(SHA2, { "src/a.ts": patch("eigene Zeile A"), "src/b.ts": patch("neuer Code B") }) };
    checks(h, pr, SHA2, [run(1, "build", "success")]);
    await poll(h);
    await poll(h);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2 });
    expect(reviewState(h).tasks[t.id]?.pendingDelta).toBeUndefined();
    expect((await h.claim({ kinds: ["review"] }))?.review?.delta).toBeUndefined();
  });

  it("neue Datei im PR-Diff: volles Review", async () => {
    const { h, pr } = await start();
    await merge(h, pr, { "src/a.ts": patch("eigene Zeile A"), "src/b.ts": patch("eigene Zeile B"), "src/c.ts": patch("neu") }, ["src/c.ts"]);
    expect((await h.claim({ kinds: ["review"] }))?.review?.delta).toBeUndefined();
  });

  it("Einstellung aus: bisheriges Verhalten (main ändert PR-Datei: volles Review)", async () => {
    const { h, t, pr } = await start({ on: false });
    await merge(h, pr, { "src/a.ts": patch("eigene Zeile A", 40), "src/b.ts": patch("eigene Zeile B") }, ["src/a.ts"]);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2 });
    expect(reviewState(h).tasks[t.id]?.prHunks).toBeUndefined();
    expect(foreignNotes(h)[0]).toContain("Review für fremden Push angestoßen");
    expect((await h.claim({ kinds: ["review"] }))?.review?.delta).toBeUndefined();
  });

  it("Plugin ohne Patches: bisheriges Verhalten (Dateiliste)", async () => {
    const { h, t, pr } = await start({ withDiff: false });
    h.scm.compare = { [`${OWN}..${SHA2}`]: ["src/a.ts"] };
    checks(h, pr, SHA2, [run(1, "build", "success")]);
    await poll(h);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2 });
    expect(foreignNotes(h)[0]).toContain("Review für fremden Push angestoßen");
    // reiner Merge ohne PR-Datei: wie heute ohne Review
    const h2 = await start({ withDiff: false });
    h2.h.scm.compare = { [`${OWN}..${SHA2}`]: ["docs/x.md"] };
    checks(h2.h, h2.pr, SHA2, [run(1, "build", "success")]);
    await poll(h2.h);
    expect(reviewState(h2.h).tasks[h2.t.id]).toMatchObject({ reviewed: [OWN, SHA2] });
  });

  it("gekürzter Diff oder Fehler beim Diff-Holen: bisheriges Verhalten, nie ein Delta", async () => {
    const a = await start();
    a.h.scm.diffs = { [a.pr]: { ...diff(SHA2, { "src/a.ts": patch("x") }), truncated: true } };
    a.h.scm.compare = { [`${OWN}..${SHA2}`]: ["src/a.ts"] };
    checks(a.h, a.pr, SHA2, [run(1, "build", "success")]);
    await poll(a.h);
    expect(reviewState(a.h).tasks[a.t.id]).toMatchObject({ pending: SHA2 });
    expect(reviewState(a.h).tasks[a.t.id]?.pendingDelta).toBeUndefined();
    const b = await start();
    b.h.scm.diffError = "Hoster kaputt";
    b.h.scm.compare = { [`${OWN}..${SHA2}`]: ["src/a.ts"] };
    checks(b.h, b.pr, SHA2, [run(1, "build", "success")]);
    await poll(b.h);
    expect(reviewState(b.h).tasks[b.t.id]).toMatchObject({ pending: SHA2 });
    expect(reviewState(b.h).tasks[b.t.id]?.pendingDelta).toBeUndefined();
  });

  it("kein gemerkter Hunk-Stand (Diff beim Review nicht lesbar): volles Review", async () => {
    const h = await setup({ scmWithMerge: true, scmWithCompare: true, scmWithDiff: true });
    const { t, pr } = await inReview(h, {}, { "review.agent": "advise", "review.deltaAfterMerge": true });
    h.scm.files = { [pr]: ["src/a.ts"] };
    h.scm.diffError = "nicht lesbar";
    await doneReview(h, await h.claim({ kinds: ["review"] }));
    h.scm.diffError = undefined;
    await merge(h, pr, { "src/a.ts": patch("eigene Zeile A", 40) }, ["src/a.ts"]);
    expect(reviewState(h).tasks[t.id]).toMatchObject({ pending: SHA2 });
    expect(reviewState(h).tasks[t.id]?.pendingDelta).toBeUndefined();
  });
});

describe("Fremd-Prüfung mit dem Log von `pnpm -r test` (ANSI, Zeitstempel, Präfixe)", () => {
  const MAIN = "a".repeat(40);
  const E = "\u001b";
  const ts = "2026-12-11T01:02:03.4567890Z ";
  /** Ein Job „check“ ohne Paketnamen: die Zuordnung hängt allein am Log; apps/worker ist rot, die anderen Pakete sind grün */
  const pnpmLog = [
    `${ts}${E}[36;1mpnpm -r test${E}[0m`,
    `${ts}${E}[2mapps/server${E}[22m test$ vitest run`,
    `${ts}apps/server test:  ${E}[32m✓${E}[39m test/a.test.ts (12 tests) 40ms`,
    `${ts}${E}[2mapps/web${E}[22m test: ✓ test/b.test.ts (3 tests) 10ms`,
    `${ts}apps/worker test:  ${E}[31m${E}[1mFAIL${E}[22m${E}[39m  test/checks.test.ts > Abbruch > Worker wird beendet`,
    `${ts}apps/worker test: AssertionError: expected 0 to be 1`,
    `${ts}${E}[31m ELIFECYCLE ${E}[39m Command failed with exit code 1.`,
  ].join("\n");
  const state = (h: Harness, taskId: string, sha = SHA1) => JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[taskId]?.handledCommits?.[sha];

  async function setupPnpm(files: string[]) {
    const h = await setup({ scmWithMerge: true });
    const r = await inReview(h);
    h.scm.files = { [r.pr]: files };
    h.scm.commitChecks = { [MAIN]: [run(500, "check", "success")] };
    h.scm.logs = { "1": pnpmLog, "2": pnpmLog };
    checks(h, r.pr, SHA1, [run(1, "check", "failure")]);
    return { h, ...r };
  }

  it("rotes Paket außerhalb der PR-Dateien, main grün: fremd (ein Neustart, Wackler erfasst, kein Reparatur-Job)", async () => {
    const { h, p, t } = await setupPnpm(["apps/web/src/a.ts"]);
    await poll(h);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect(state(h, t.id)?.state).toBe("rerun-foreign");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(comments(h).filter((b) => b.includes("nicht Teil dieses PR, CI neu gestartet"))).toHaveLength(1);
    expect((await h.quine.flaky.list(p.id)).map((e) => [e.name, e.count])).toEqual([["check", 1]]);
  });

  it("rotes Paket gehört zu den PR-Dateien: eigen (Neustart wie bisher, kein Wackler-Eintrag, danach Reparatur)", async () => {
    const { h, p, t, pr } = await setupPnpm(["apps/worker/src/a.ts"]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-requested");
    expect(comments(h).some((b) => b.includes("nicht Teil dieses PR"))).toBe(false);
    expect(await h.quine.flaky.list(p.id)).toEqual([]);
    checks(h, pr, SHA1, [run(1, "check", "failure"), run(2, "check", "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
  });

  it("ein grüner Präfix-Treffer eines vom PR geänderten Pakets macht den Fall nicht zum eigenen", async () => {
    // apps/web ist geändert und erscheint nur in grünen Zeilen; rot ist apps/worker
    const { h, t } = await setupPnpm(["apps/web/src/a.ts"]);
    await poll(h);
    expect(state(h, t.id)?.state).toBe("rerun-foreign");
  });
});

describe("Wackler nach einem Neustart von außen", () => {
  it("gleiche Lauf-ID, jetzt grün (GitHub startet denselben Job neu): Wackler erfasst", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h); // Neustart durch Quine
    checks(h, pr, SHA1, [run(1, "build", "success")]);
    await poll(h);
    await poll(h);
    expect((await h.quine.flaky.list(p.id)).map((e) => [e.name, e.count])).toEqual([["build", 1]]);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
  });

  const TEST = "e2e/smoke.spec.ts:234 › Worker: Panel in der Seitenleiste";
  const annotation = (title?: string) => [{ ...(title === undefined ? {} : { title }), message: "Fehler", level: "failure" }];

  it("Annotation mit Testnamen: nach grünem Neustart zählt der Test, nicht der Lauf", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, pr } = await inReview(h);
    h.scm.annotations = { "1": annotation(TEST) };
    checks(h, pr, SHA1, [run(1, "e2e", "failure")]);
    await poll(h); // Neustart durch Quine
    h.scm.annotations = {}; // der Hoster ersetzt die Annotations beim Neustart
    checks(h, pr, SHA1, [run(1, "e2e", "success")]);
    await poll(h);
    await poll(h);
    expect((await h.quine.flaky.list(p.id)).map((e) => [e.name, e.count])).toEqual([[TEST, 1]]);
  });

  it("Annotation ohne Titel (Einrichtungsfehler): es zählt der Name des Laufs", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, pr } = await inReview(h);
    h.scm.annotations = { "1": annotation(undefined) };
    checks(h, pr, SHA1, [run(1, "e2e", "failure")]);
    await poll(h);
    checks(h, pr, SHA1, [run(1, "e2e", "success")]);
    await poll(h);
    await poll(h);
    expect((await h.quine.flaky.list(p.id)).map((e) => [e.name, e.count])).toEqual([["e2e", 1]]);
  });

  it("Annotations nicht lesbar: es zählt der Name des Laufs", async () => {
    {
      const h = await setup({ scmWithChecks: true });
      h.scm.annotationsError = "403";
      const { p, pr } = await inReview(h);
      h.scm.annotations = { "1": annotation(TEST) };
      checks(h, pr, SHA1, [run(1, "e2e", "failure")]);
      await poll(h);
      checks(h, pr, SHA1, [run(1, "e2e", "success")]);
      await poll(h);
      await poll(h);
      expect((await h.quine.flaky.list(p.id)).map((e) => e.name)).toEqual(["e2e"]);
    }
  });

  it("ein Mensch startet die CI neu, bevor die Reparatur vergeben ist: danach grün, Wackler erfasst (einmal)", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { p, t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h); // Reparatur beschlossen (queued), kein Neustart möglich
    expect((await h.getTask(t.id)).status).toBe("queued");
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "success")]); // Mensch startet neu: grün
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined(); // Vergabe verworfen (CI grün)
    expect((await h.getTask(t.id)).status).toBe("in-review");
    await poll(h);
    await poll(h);
    expect((await h.quine.flaky.list(p.id)).map((e) => [e.name, e.count])).toEqual([["build", 1]]);
  });

  it("ein Kopf, der nie rot gesehen wurde, wird nicht erfasst", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "success")]);
    await poll(h);
    expect(await h.quine.flaky.list(p.id)).toEqual([]);
  });
});

describe("Reparatur ohne Änderung (up-to-date)", () => {
  const stateOf = (h: Harness, taskId: string) => JSON.parse(readFileSync(join(h.dataDir, "ci.json"), "utf8")).tasks[taskId];
  const ticketNotes = (h: Harness) => h.tracker.calls.filter((c) => c["method"] === "comment" && String(c["body"]).includes("Reparatur"));

  /** Rot, Neustart, wieder rot → Reparatur-Job abgeholt; `h` hat optional ein Ticket */
  async function repairJob(opts: { rerun?: boolean } = {}) {
    const h = await setup({ scmWithChecks: true, trackerWithoutBlockers: true, ...(opts.rerun === false ? { scmWithoutRerun: true } : {}) });
    const { p, t, pr } = await inReview(h, { trackerPlugin: TRACKER });
    await h.quine.storage.tasks.update(t.id, { source: { kind: "tracker", externalId: "acme/widgets#5", url: "https://example.test/acme/widgets/issues/5" } });
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    if (opts.rerun !== false) {
      checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "failure")]);
      await poll(h);
    }
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim?.fix) throw new Error("kein Reparatur-Job");
    return { h, p, t, pr, claim };
  }
  const noChange = (h: Harness, claim: ClaimResult) => h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { fixOutcome: { kind: "up-to-date" }, summary: "nichts zu tun" } });

  it("Kopf schon einmal neu gestartet: kein Fehlschlag (Lauf erfolgreich, in-review), nur ein Kommentar, kein zweiter Neustart", async () => {
    const { h, t, claim } = await repairJob();
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1); // der erste Neustart (vor der Reparatur): „höchstens ein Neustart je Kopf“
    const r = await noChange(h, claim);
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect((await h.quine.storage.runs.get(claim.run.id))?.status).toBe("succeeded");
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect(ciComments(h)).toHaveLength(1);
    expect(ciComments(h)[0]).toContain("die Reparatur fand nichts zu ändern");
    expect(ciComments(h)[0]).toContain("schon einmal neu gestartet");
    expect(ticketNotes(h)).toHaveLength(1);
    expect(stateOf(h, t.id)).toMatchObject({ fixAttempts: 1, handledCommits: { [SHA1]: { state: "commented" } } });
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined(); // keine Endlosschleife
    await poll(h);
    await poll(h);
    expect(ciComments(h)).toHaveLength(1);
  });

  it("noch kein Neustart für den Kopf (Neustart war nicht möglich): einmal neu starten, danach grün = Wackler im PR und im Ticket", async () => {
    const h = await setup({ scmWithChecks: true, trackerWithoutBlockers: true });
    const { p, t, pr } = await inReview(h, { trackerPlugin: TRACKER });
    await h.quine.storage.tasks.update(t.id, { source: { kind: "tracker", externalId: "acme/widgets#5", url: "https://example.test/acme/widgets/issues/5" } });
    // Neustart scheitert beim ersten Mal am Recht (403): direkt Reparatur, der Kopf hat noch keinen Neustart gesehen
    h.scm.rerunError = "kein Actions-Recht";
    h.scm.rerunStatus = 403;
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim?.fix) throw new Error("kein Reparatur-Job");
    h.scm.rerunError = undefined;
    h.scm.rerunStatus = undefined;
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    const r = await noChange(h, claim);
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(calls(h, "rerunFailedChecks")).toHaveLength(2);
    expect(stateOf(h, t.id)).toMatchObject({ fixAttempts: 0, fixRuns: 0, handledCommits: { [SHA1]: { state: "rerun-requested", noChange: true } } });
    expect(stateOf(h, t.id).pendingFix).toBeUndefined();
    // CI wird grün
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "success")]);
    await poll(h);
    await poll(h);
    expect(stateOf(h, t.id).handledCommits[SHA1].state).toBe("cleared");
    expect((await h.quine.flaky.list(p.id)).map((e) => [e.name, e.count])).toEqual([["build", 1]]);
    const note = "CI nach Neustart grün, Reparaturlauf ohne Änderung, als Wackler erfasst";
    expect(comments(h).filter((b) => b.includes(note))).toHaveLength(1);
    expect(h.tracker.calls.filter((c) => c["method"] === "comment" && String(c["body"]).includes(note))).toHaveLength(1);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
  });

  it("nach dem Neustart wieder rot: normale Reparatur (nächster Versuch), danach ohne Änderung nur noch ein Kommentar (kein zweiter Neustart)", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    h.scm.rerunError = "kein Actions-Recht";
    h.scm.rerunStatus = 403;
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    const first = await h.claim({ kinds: ["build"] });
    h.scm.rerunError = undefined;
    h.scm.rerunStatus = undefined;
    await noChange(h, first!);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(2);
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "failure")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    const second = await h.claim({ kinds: ["build"] });
    expect(second?.fix).toMatchObject({ kind: "ci", attempt: 1, headSha: SHA1 });
    await noChange(h, second!);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(2); // Grenze: höchstens ein Neustart je Kopf
    expect(ciComments(h)).toHaveLength(1);
    expect(stateOf(h, t.id).handledCommits[SHA1].state).toBe("commented");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
  });

  it("Neustart nicht erlaubt (403): Kommentar „bitte ansehen“, kein Fehlschlag", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    h.scm.rerunError = "kein Actions-Recht";
    h.scm.rerunStatus = 403;
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    const r = await noChange(h, claim!);
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(ciComments(h)).toHaveLength(1);
    expect(ciComments(h)[0]).toContain("CI-Neustart nicht erlaubt");
    expect(stateOf(h, t.id).handledCommits[SHA1].state).toBe("commented");
  });

  it("SCM ohne rerunFailedChecks: Kommentar „bitte ansehen“", async () => {
    const { h, t, claim } = await repairJob({ rerun: false });
    expect((await noChange(h, claim)).status).toBe(200);
    expect(ciComments(h)).toHaveLength(1);
    expect(ciComments(h)[0]).toContain("lässt sich nicht neu starten");
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("CI inzwischen grün (Neustart von außen): kein eigener Neustart, Wackler erfasst", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t, pr } = await inReview(h);
    h.scm.rerunError = "kein Actions-Recht";
    h.scm.rerunStatus = 403;
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    h.scm.rerunError = undefined;
    h.scm.rerunStatus = undefined;
    checks(h, pr, SHA1, [run(1, "build", "failure"), run(2, "build", "success")]);
    await noChange(h, claim!);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    await poll(h);
    expect((await h.quine.flaky.list(p.id)).map((e) => e.name)).toEqual(["build"]);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("der Kopf hat sich inzwischen bewegt: Versuch zurückgenommen, kein Neustart, kein Kommentar", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    h.scm.rerunError = "kein Actions-Recht";
    h.scm.rerunStatus = 403;
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    h.scm.rerunError = undefined;
    h.scm.rerunStatus = undefined;
    checks(h, pr, SHA2, [run(5, "build", "failure")]);
    await noChange(h, claim!);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect(ciComments(h)).toEqual([]);
    expect(stateOf(h, t.id)).toMatchObject({ fixAttempts: 0, fixRuns: 0 });
  });

  it("ein alter Worker (kein fixOutcome, Fehlschlag) und der Server-Schutz `no_changes` bleiben unverändert", async () => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const { t, pr } = await inReview(h);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    const r = await h.worker<{ error: { code: string } }>(`/jobs/${claim!.job.id}/complete`, { lockToken: claim!.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: SHA1 } }) });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("no_changes");
  });
});

describe("Kennzahl „übersehen“: Aufruf von noteCiRed", () => {
  const MAIN = "a".repeat(40);
  const FOREIGN = "test (apps/server)";
  async function prepared(h: Harness) {
    const r = await inReview(h);
    h.scm.files = { [r.pr]: ["apps/web/src/a.ts"] };
    h.scm.commitChecks = { [MAIN]: [run(500, FOREIGN, "success")] };
    return r;
  }

  it("fremder Test (Fremd-Neustart) und folgender Wiederholungslauf: nie noteCiRed", async () => {
    const h = await setup({ scmWithMerge: true });
    const spy = vi.spyOn(h.quine.reviewStats, "noteCiRed");
    const { pr } = await prepared(h);
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    await poll(h);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, FOREIGN, "failure")]);
    await poll(h);
    expect(spy).not.toHaveBeenCalled(); // nach einem Fremd-Neustart zählt es nicht
  });

  it("erster roter eigener Lauf (nur Neustart): nicht gezählt; bleibt er rot (echte Reparatur): genau ein Aufruf", async () => {
    const h = await setup({ scmWithMerge: true });
    const spy = vi.spyOn(h.quine.reviewStats, "noteCiRed");
    const { t, pr } = await prepared(h);
    h.scm.files = { [pr]: ["apps/server/src/a.ts"] };
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure")]);
    await poll(h);
    expect(spy).not.toHaveBeenCalled();
    checks(h, pr, SHA1, [run(1, FOREIGN, "failure"), run(2, FOREIGN, "failure")]);
    await poll(h);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(t.id, SHA1, [FOREIGN]);
  });
});

describe("Zähler je Art, Erstattung und offene Befunde (fix.reviewFirst)", () => {
  const finding = { severity: "important", file: "src/a.ts", line: 3, reason: "Test fehlt <!-- x --> @bob", scope: "plan" };
  const withReview = async (reviewFirst: boolean) => {
    const h = await setup({ scmWithChecks: true, scmWithoutRerun: true });
    const c = await inReview(h, {}, { "review.agent": "advise", "fix.reviewFirst": reviewFirst });
    const review = await h.claim({ kinds: ["review"] });
    expect((await h.worker(`/jobs/${review?.job.id}/complete`, { lockToken: review?.job.lockToken, result: { summary: "Review", review: { findings: [finding] } } })).status).toBe(200);
    expect((await h.api("PATCH", `/api/projects/${c.p.id}/settings`, { "review.agent": "fix" })).status).toBe(200);
    return { h, ...c };
  };

  it("an: der CI-Auftrag trägt die offenen Befunde (entschärft), der Befund gilt danach als bearbeitet", async () => {
    const { h, t, pr } = await withReview(true);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    const claim = await h.claim({ kinds: ["build"] });
    const text = ciFix(claim)?.reviewFindings ?? "";
    expect(text).toContain("src/a.ts:3");
    expect(text).not.toContain("<!--");
    expect(text).not.toMatch(/@bob/);
    expect(await h.quine.ci.taskState(t.id)).toMatchObject({ fixRuns: 1, runsByKind: { ci: 1, conflict: 0, review: 0 } });
    expect(await h.quine.reviewAgent.openFindings(t.id, (await h.getTask(t.id)).projectId)).toEqual([]);
  });

  it("aus: kein reviewFindings im CI-Auftrag", async () => {
    const { h, pr } = await withReview(false);
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await poll(h);
    expect(ciFix(await h.claim({ kinds: ["build"] }))?.reviewFindings).toBeUndefined();
  });

  it("refundRun: nur Konfliktläufe, idempotent je Kopf, Zähler je Art zurück", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t } = await inReview(h);
    await h.quine.ci.updateTask(t.id, (s) => {
      s.fixRuns = 2;
      s.runsByKind.conflict = 2;
    });
    expect(await h.quine.ci.refundRun(t.id, { kind: "ci", headSha: SHA1 })).toBe(false);
    expect(await h.quine.ci.refundRun(t.id, { kind: "conflict", headSha: SHA1 })).toBe(true);
    expect(await h.quine.ci.refundRun(t.id, { kind: "conflict", headSha: SHA1 })).toBe(false);
    expect(await h.quine.ci.taskState(t.id)).toMatchObject({ fixRuns: 1, runsByKind: { conflict: 1 } });
    expect(await h.quine.ci.refundRun(t.id, { kind: "conflict", headSha: SHA2 })).toBe(true);
    expect((await h.quine.ci.taskState(t.id))?.fixRuns).toBe(0);
    expect(await h.quine.ci.refundRun(t.id, { kind: "conflict", headSha: "3".repeat(40) })).toBe(false); // nichts mehr zu erstatten
  });

  it("alte ci.json ohne runsByKind und refundedHeads bleibt lesbar", () => {
    const parsed = taskSchema.parse({ handledCommits: {}, fixAttempts: 1, fixRuns: 2 });
    expect(parsed.runsByKind).toEqual({ conflict: 0, ci: 0, review: 0 });
    expect(parsed.refundedHeads).toEqual([]);
  });
});

describe("review.waitForCi: CI-Stand an den Review-Agenten und Sperre des Review-Jobs", () => {
  const HEAD = "a".repeat(40);
  const T0 = Date.parse("2026-12-08T10:00:00Z");

  async function waiting(mode: "done" | "green", extra: Record<string, unknown> = {}) {
    const clock = { ms: T0 };
    const h = await setup({ scmWithChecks: true, now: () => new Date(clock.ms) });
    const { t, pr } = await inReview(h, {}, { "review.agent": "advise", "review.waitForCi": mode, ...extra });
    return { h, t, pr, clock };
  }
  const claimReview = (h: Harness) => h.claim({ kinds: ["review"] });

  it("done: kein Review-Job bei laufender CI, Job mit Ergebnis (auch rot) sobald fertig", async () => {
    const { h, pr } = await waiting("done");
    checks(h, pr, HEAD, [run(1, "build", "success"), run(2, "e2e")]);
    await poll(h);
    expect(await claimReview(h)).toBeUndefined();
    checks(h, pr, HEAD, [run(1, "build", "success"), run(2, "e2e", "failure")]);
    await poll(h);
    const claim = await claimReview(h);
    expect(claim?.review?.headSha).toBe(HEAD);
    expect(claim?.review?.ci?.notFinished).toBeUndefined();
  });

  it("Zeitgrenze: nach review.waitForCiMinutes läuft das Review mit ci.notFinished", async () => {
    const { h, pr, clock } = await waiting("done", { "review.waitForCiMinutes": 15 });
    checks(h, pr, HEAD, [run(1, "build")]);
    await poll(h);
    clock.ms = T0 + 14 * 60_000;
    expect(await claimReview(h)).toBeUndefined();
    clock.ms = T0 + 15 * 60_000;
    const claim = await claimReview(h);
    expect(claim?.review?.headSha).toBe(HEAD);
    expect(claim?.review?.ci?.notFinished).toBe(true);
  });

  it("green: rote CI sperrt das Review, die Reparatur kommt zuerst", async () => {
    const { h, pr } = await waiting("green");
    checks(h, pr, HEAD, [run(1, "build", "failure")]);
    await poll(h);
    expect(await claimReview(h)).toBeUndefined();
    expect((await h.quine.ci.taskState((await h.quine.storage.tasks.list({}))[0]!.id))?.handledCommits[HEAD]?.state).toBe("rerun-requested"); // die CI wird zuerst neu gestartet, dann repariert
  });

  it("green: ci.maxFixAttempts=0 (keine Reparatur) löst die Sperre bei roter CI", async () => {
    const { h, pr } = await waiting("green", { "ci.maxFixAttempts": 0 });
    checks(h, pr, HEAD, [run(1, "build", "failure")]);
    await poll(h);
    expect((await claimReview(h))?.review?.headSha).toBe(HEAD);
  });

  it("keine Checks: das Review wartet nur die Schonfrist von 2 Minuten", async () => {
    const { h, pr, clock } = await waiting("done");
    checks(h, pr, HEAD, []);
    await poll(h);
    expect(await claimReview(h)).toBeUndefined();
    clock.ms = T0 + 2 * 60_000;
    expect((await claimReview(h))?.review?.headSha).toBe(HEAD);
  });

  it("repairExpected: je Auflöser (nicht in-review, Versuche, fix.maxRuns, kommentiert/cleared, rerun-foreign, ohne Änderung)", async () => {
    const h = await setup({ scmWithChecks: true });
    const { p, t } = await inReview(h);
    const ci = h.quine.ci;
    const task = { id: t.id, projectId: p.id, status: "in-review" } as never;
    const set = (fn: (s: NonNullable<Awaited<ReturnType<typeof ci.taskState>>>) => void) => ci.updateTask(t.id, fn);
    expect(await ci.repairExpected(task, SHA1)).toBe(true);
    expect(await ci.repairExpected({ ...(task as object), status: "done" } as never, SHA1)).toBe(false);
    for (const state of ["commented", "cleared", "rerun-foreign"] as const) {
      await set((s) => void (s.handledCommits[SHA1] = { state }));
      expect(await ci.repairExpected(task, SHA1)).toBe(false);
    }
    await set((s) => void (s.handledCommits[SHA1] = { state: "repaired", noChange: true }));
    expect(await ci.repairExpected(task, SHA1)).toBe(false);
    await set((s) => void delete s.handledCommits[SHA1]);
    await set((s) => void (s.fixAttempts = 2));
    expect(await ci.repairExpected(task, SHA1)).toBe(false);
    await set((s) => void (s.fixAttempts = 0));
    await set((s) => void (s.fixRuns = 6));
    expect(await ci.repairExpected(task, SHA1)).toBe(false);
    await set((s) => void (s.fixRuns = 0));
    await setMax(h, p.id, 0);
    expect(await ci.repairExpected(task, SHA1)).toBe(false);
  });

  it("evaluate meldet none, running und done (mit roten Namen), je repoId; der Ablauf bleibt unverändert", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    const noted: unknown[][] = [];
    const ci = new CiRepair({ uow: h.quine.uow, workflow: h.quine.workflow, settings: h.quine.settings, trackers: new TrackerRegistry(h.quine.host), dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    ci.setReview({ noteCi: (...args: unknown[]) => void noted.push(args) } as never);
    const task = (await h.quine.storage.tasks.get(t.id))!;
    const project = (await h.quine.storage.projects.get(task.projectId))!;
    const entry = h.quine.pullRequests["deps"].scm.get(project.scmPlugin)!;
    checks(h, pr, SHA1, []);
    await ci.evaluate(task, project, entry, { number: pr, url: "x" });
    checks(h, pr, SHA1, [run(1, "build", "success"), run(2, "e2e")]);
    await ci.evaluate(task, project, entry, { number: pr, url: "x" }, undefined, "web");
    checks(h, pr, SHA1, [run(1, "build", "success"), run(2, "e2e", "success")]);
    await ci.evaluate(task, project, entry, { number: pr, url: "x" }, undefined, "web");
    checks(h, pr, SHA1, [run(1, "build", "failure")]);
    await ci.evaluate(task, project, entry, { number: pr, url: "x" });
    expect(noted).toEqual([
      [t.id, SHA1, undefined, "none", []],
      [t.id, SHA1, "web", "running", []],
      [t.id, SHA1, "web", "done", []],
      [t.id, SHA1, undefined, "done", ["build"]],
    ]);
  });
});
