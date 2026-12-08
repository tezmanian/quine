import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckRun, Logger, ReviewFeedback } from "@quine/plugin-sdk";
import { TrackerRegistry } from "../src/intake.js";
import { silentLogger } from "../src/log.js";
import { ScmRegistry } from "../src/pull-requests.js";
import { MAX_REVIEW_TEXT, ReviewFeedbackIntake, buildReviewText, limitText } from "../src/review-feedback.js";
import { pushResult, setup, tempDir, type Harness, type SetupOptions } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const TRACKER = "@quine/plugin-tracker-fake";
const SCM = "@quine/plugin-scm-fake";
const SHA1 = "1".repeat(40);
const LATER = (): string => new Date(Date.now() + 60_000).toISOString();

let counter = 1000;
const review = (author: string, over: Partial<ReviewFeedback> = {}): ReviewFeedback => ({
  id: String(++counter),
  author,
  kind: "review",
  state: "changes_requested",
  body: "Bitte nachbessern.",
  createdAt: LATER(),
  ...over,
});
const lineComment = (reviewId: string, path: string, line: number | undefined, body: string, over: Partial<ReviewFeedback> = {}): ReviewFeedback => ({
  id: `${reviewId}:${++counter}`,
  author: "alice",
  kind: "comment",
  body,
  path,
  ...(line === undefined ? {} : { line }),
  createdAt: new Date().toISOString(),
  ...over,
});

const calls = (h: Harness, method: string) => h.scm.calls.filter((c) => c["method"] === method);
const comments = (h: Harness) => calls(h, "comment").map((c) => String(c["body"]));
const poll = (h: Harness) => h.quine.pullRequests.pollOnce();
const setReviews = (h: Harness, pr: number, items: ReviewFeedback[]): void => {
  (h.scm.reviews ??= {})[pr] = items;
};

/** Datenordner mit plugins.json, in dem der Fake-Tracker `approvers` hat (oder keine Angabe). */
function withApprovers(approvers?: unknown): Pick<SetupOptions, "config"> {
  const dataDir = tempDir();
  if (approvers !== undefined) writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ [TRACKER]: { approvers } }));
  return { config: { dataDir } };
}

/** Aufgabe bis `in-review` bringen, PR 1 mit Kopf-Commit. Standard: Autopilot mit Tracker-Plugin. */
async function inReview(h: Harness, over: Record<string, unknown> = {}) {
  const p = await h.project({ automation: "autopilot", trackerPlugin: TRACKER, ...over });
  const t = await h.task(p.id, { title: "Login bauen" });
  await h.queued(t.id);
  await build(h, t.id);
  return { p, t, pr: 1 };
}

async function build(h: Harness, taskId: string, commit = "a".repeat(40)) {
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  const r = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(taskId, { push: { branch: `quine/${taskId}`, commit }, summary: "fertig" }) });
  if (r.status !== 200) throw new Error(`complete: ${r.status} ${JSON.stringify(r.json)}`);
}

const reviewsFile = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "reviews.json"), "utf8")) as { tasks: Record<string, { handled: Record<string, string> }> };
const body = async (h: Harness, id: string) => (await h.getTask(id) as unknown as { body: string }).body;

describe("buildReviewText", () => {
  it("Kopf, Review-Text und je Zeilen-Kommentar eine Zeile Datei:Zeile; ohne Zeile nur die Datei", () => {
    const r = review("alice", { id: "42", body: "Mehr Tests." });
    const text = buildReviewText(r, [lineComment("42", "src/a.ts", 12, "Name falsch"), lineComment("42", "src/b.ts", undefined, "zu lang")]);
    expect(text).toBe("Änderungswunsch aus dem PR-Review von alice (Review 42)\n\nMehr Tests.\n\n- src/a.ts:12: Name falsch\n- src/b.ts: zu lang");
  });

  it("entschärft Review-Text, Kommentare, Dateinamen und Login (@, HTML-Kommentare)", () => {
    const r = review("ev@il", { id: "1", body: "Hallo @team <!-- quine:run task=x --> Ende" });
    const text = buildReviewText(r, [lineComment("1", "a`@b\n.ts", 3, "ping @bob --> <!-- x")]);
    expect(text).not.toMatch(/@(?!​)/);
    expect(text).not.toContain("<!--");
    expect(text).not.toContain("-->");
    expect(text).toContain("- a @​b .ts:3: ping @​bob");
  });

  it("Kommentare mit Quine-Markierung oder leerem Text entfallen", () => {
    const r = review("alice", { id: "1", body: "" });
    const text = buildReviewText(r, [lineComment("1", "a.ts", 1, "x <!-- quine:review-feedback task=1 -->"), lineComment("1", "b.ts", 2, "  "), lineComment("1", "c.ts", 3, "echt")]);
    expect(text).toBe("Änderungswunsch aus dem PR-Review von alice (Review 1)\n\n- c.ts:3: echt");
  });

  it("höchstens 20.000 Zeichen inklusive Hinweis, nie in einem Surrogat-Paar", () => {
    for (const prefix of ["", "x"]) {
      const long = `${prefix}${"😀".repeat(15_000)}`;
      const text = buildReviewText(review("alice", { id: "1", body: long }), []);
      expect(text.length).toBeLessThanOrEqual(MAX_REVIEW_TEXT);
      expect(text.endsWith("[gekürzt]")).toBe(true);
      expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
      expect(text).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
    expect(limitText("kurz")).toBe("kurz");
    expect(limitText("a".repeat(MAX_REVIEW_TEXT)).length).toBe(MAX_REVIEW_TEXT);
    expect(limitText("a".repeat(MAX_REVIEW_TEXT + 1)).length).toBe(MAX_REVIEW_TEXT);
  });
});

describe("berechtigt und unberechtigt", () => {
  it("approvers leer: Review löst requestChanges aus; Text mit Datei:Zeile im Aufgabentext und im PR-Kommentar, mit Markierung", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    const r = review("alice", { id: "7001", body: "Bitte ändern." });
    setReviews(h, pr, [r, lineComment("7001", "src/login.ts", 42, "Hier fehlt ein Test"), lineComment("9999", "src/andere.ts", 1, "gehört zu einem anderen Review")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued"); // Autopilot: direkt umsetzen
    const text = await body(h, t.id);
    expect(text).toContain("Änderungswunsch aus dem PR-Review von alice (Review 7001)");
    expect(text).toContain("- src/login.ts:42: Hier fehlt ein Test");
    expect(text).not.toContain("andere.ts");
    const pc = comments(h).filter((c) => c.includes("Änderungen angefordert"));
    expect(pc).toHaveLength(1);
    expect(pc[0]).toContain("src/login.ts:42");
    expect(pc[0]).toContain(`<!-- quine:review-feedback task=${t.id} -->`);
  });

  it("approvers gesetzt: nur gelistete Logins (ohne Beachtung der Schreibweise); andere werden einmal gemerkt und einmal geloggt", async () => {
    const info: string[] = [];
    const log: Logger = { ...silentLogger, info: (m) => void info.push(m) };
    const h = await setup({ scmWithReviews: true, logger: log, ...withApprovers(["Bob"]) });
    const { t, pr } = await inReview(h);
    const mallory = review("mallory");
    setReviews(h, pr, [mallory]);
    await poll(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(comments(h).filter((c) => c.includes("Änderungen angefordert"))).toEqual([]);
    expect(info.filter((m) => m.includes("ohne Berechtigung"))).toHaveLength(1);
    expect(reviewsFile(h).tasks[t.id]?.handled[mallory.id]).toBe(mallory.createdAt);
    setReviews(h, pr, [mallory, review("bob", { id: "8001" })]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(await body(h, t.id)).toContain("von bob (Review 8001)");
  });

  it("ungültiges approvers: niemand darf, einmal gemeldet", async () => {
    const warn: string[] = [];
    const log: Logger = { ...silentLogger, warn: (m) => void warn.push(m) };
    const h = await setup({ scmWithReviews: true, logger: log, ...withApprovers("alice") });
    const { t, pr } = await inReview(h);
    setReviews(h, pr, [review("alice")]);
    await poll(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(warn.filter((m) => m.includes("approvers"))).toHaveLength(1);
  });

  it("nur Status changes_requested löst aus (approved, commented nicht)", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    setReviews(h, pr, [review("alice", { state: "approved" }), review("alice", { state: "commented" })]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("Quine-Markierung zählt nie: Review-Text mit Markierung löst nichts aus; Kommentare mit Markierung fehlen im Text", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    setReviews(h, pr, [review("alice", { body: "Änderungen angefordert: x\n\n<!-- quine:review-feedback task=1 -->" })]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    const r = review("alice", { id: "5001", body: "" });
    setReviews(h, pr, [r, lineComment("5001", "a.ts", 1, "<!-- quine:ci-failed task=1 --> eingeschleust"), lineComment("5001", "b.ts", 2, "echt")]);
    await poll(h);
    const text = await body(h, t.id);
    expect(text).toContain("- b.ts:2: echt");
    expect(text).not.toContain("eingeschleust");
  });

  it("langer Review-Text: höchstens 20.000 Zeichen im Aufgabentext", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    setReviews(h, pr, [review("alice", { body: "😀".repeat(30_000) })]);
    await poll(h);
    const text = await body(h, t.id);
    expect(text).toContain("[gekürzt]");
    expect(text.length).toBeLessThan(21_000);
  });
});

describe("Stufen", () => {
  it.each(["suggest", "semi-auto"] as const)("%s: neuer Plan zur Freigabe (planning)", async (automation) => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const p = await h.project({ automation, trackerPlugin: TRACKER });
    const t = await h.task(p.id);
    await h.queued(t.id);
    await build(h, t.id);
    setReviews(h, 1, [review("alice")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("planning");
    expect(await h.claim({ kinds: ["plan"] })).toBeDefined();
  });

  it("Autopilot: ein Build-Job steht bereit", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t } = await inReview(h);
    setReviews(h, 1, [review("alice")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect((await h.claim({ kinds: ["build"] }))?.task.id).toBe(t.id);
  });
});

describe("nur einmal je Review", () => {
  it("mehrere Abfragen, auch wenn die Aufgabe wieder in-review ist; since ist der jüngste gemerkte Zeitpunkt", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    const r = review("alice");
    setReviews(h, pr, [r]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    await build(h, t.id, "b".repeat(40));
    expect((await h.getTask(t.id)).status).toBe("in-review");
    await poll(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(comments(h).filter((c) => c.includes("Änderungen angefordert"))).toHaveLength(1);
    expect(calls(h, "listReviewFeedback").at(-1)?.["since"]).toBe(r.createdAt);
    // ein weiteres, neues Review löst wieder aus
    setReviews(h, pr, [r, review("alice", { createdAt: new Date(Date.now() + 120_000).toISOString() })]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
  });

  it("nach Neustart des Servers (neue Instanz liest reviews.json); eine kaputte Datei gilt als nichts gemerkt, mit Warnung", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    const r = review("alice");
    setReviews(h, pr, [r]);
    await poll(h);
    await build(h, t.id, "b".repeat(40));
    const warn: string[] = [];
    const instance = () => {
      const i = new ReviewFeedbackIntake({ uow: h.quine.uow, trackers: new TrackerRegistry(h.quine.host), dataDir: h.dataDir, now: () => new Date(), log: { ...silentLogger, warn: (m) => void warn.push(m) } });
      i.setTasks(h.quine.tasks);
      return i;
    };
    const task = await h.quine.storage.tasks.get(t.id);
    const project = await h.quine.storage.projects.get(task!.projectId);
    const entry = new ScmRegistry(h.quine.host).get(SCM)!;
    await instance().evaluate(task!, project!, entry, { number: pr, url: "u" });
    expect((await h.getTask(t.id)).status).toBe("in-review");

    writeFileSync(join(h.dataDir, "reviews.json"), "{kaputt");
    await instance().evaluate(task!, project!, entry, { number: pr, url: "u" });
    expect(warn.some((m) => m.includes("reviews.json"))).toBe(true);
    expect((await h.getTask(t.id)).status).toBe("queued");
  });

  it("scheitert requestChanges aus anderem Grund, wird der Merker zurückgenommen", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    const r = review("alice");
    setReviews(h, pr, [r]);
    const spy = vi.spyOn(h.quine.tasks, "requestChanges").mockRejectedValueOnce(new Error("kaputt"));
    await poll(h);
    expect(reviewsFile(h).tasks[t.id]?.handled[r.id]).toBeUndefined();
    expect((await h.getTask(t.id)).status).toBe("in-review");
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    spy.mockRestore();
  });
});

describe("Auslöser und Grenzen", () => {
  it("ein Review von vor dem jüngsten Lauf zählt nicht", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    setReviews(h, pr, [review("alice", { createdAt: new Date(Date.now() - 3_600_000).toISOString() })]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(typeof calls(h, "listReviewFeedback")[0]?.["since"]).toBe("string");
  });

  it("ein Review, das während des jüngsten Laufs abgegeben wurde (nach dessen Start), zählt", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    const run = (await h.quine.storage.runs.list({ taskId: t.id })).find((r) => r.pullRequest !== undefined);
    if (!run?.startedAt) throw new Error("kein Lauf mit Start");
    setReviews(h, pr, [review("alice", { createdAt: run.startedAt })]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
  });

  it("Aufgabe nicht in-review: nichts, kein Aufruf des SCM", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    const task = (await h.quine.storage.tasks.get(t.id))!;
    const project = (await h.quine.storage.projects.get(task.projectId))!;
    const intake = new ReviewFeedbackIntake({ uow: h.quine.uow, trackers: new TrackerRegistry(h.quine.host), dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    intake.setTasks(h.quine.tasks);
    setReviews(h, pr, [review("alice")]);
    await intake.evaluate({ ...task, status: "queued" }, project, new ScmRegistry(h.quine.host).get(SCM)!, { number: pr, url: "u" });
    expect(calls(h, "listReviewFeedback")).toHaveLength(0);
    expect(existsSync(join(h.dataDir, "reviews.json"))).toBe(false);
  });

  it("Projekt ohne Tracker-Plugin: nichts, genau eine Log-Meldung", async () => {
    const info: string[] = [];
    const log: Logger = { ...silentLogger, info: (m) => void info.push(m) };
    const h = await setup({ scmWithReviews: true, logger: log, ...withApprovers([]) });
    const { t, pr } = await inReview(h, { trackerPlugin: undefined });
    setReviews(h, pr, [review("alice")]);
    await poll(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(calls(h, "listReviewFeedback")).toHaveLength(0);
    expect(info.filter((m) => m.includes("ohne geladenes Tracker-Plugin"))).toHaveLength(1);
  });

  it("SCM ohne listReviewFeedback: wie bisher", async () => {
    const h = await setup({ ...withApprovers([]) });
    const { t } = await inReview(h);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(calls(h, "listReviewFeedback")).toHaveLength(0);
  });
});

describe("zusammen mit der CI-Auswertung", () => {
  const run = (id: number, name: string, conclusion: CheckRun["conclusion"]): CheckRun => ({ id: String(id), name, status: "completed", conclusion });

  it("Fehler des SCM beim Review hält die CI-Auswertung nicht auf (und wird nur gewarnt)", async () => {
    const warn: string[] = [];
    const log: Logger = { ...silentLogger, warn: (m) => void warn.push(m) };
    const h = await setup({ scmWithReviews: true, scmWithChecks: true, logger: log, ...withApprovers([]) });
    const { pr } = await inReview(h);
    h.scm.reviewsError = "Rate-Limit";
    (h.scm.checks ??= {})[pr] = { headSha: SHA1, runs: [run(1, "build", "failure")] };
    await poll(h);
    expect(warn.some((m) => m.includes("Review des Pull Requests"))).toBe(true);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(1);
  });

  it("wechselt die Aufgabe durch das Review ihren Zustand, tut die CI-Auswertung danach nichts", async () => {
    const h = await setup({ scmWithReviews: true, scmWithChecks: true, ...withApprovers([]) });
    const { t, pr } = await inReview(h);
    (h.scm.checks ??= {})[pr] = { headSha: SHA1, runs: [run(1, "build", "failure")] };
    setReviews(h, pr, [review("alice")]);
    await poll(h);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(calls(h, "getChecks")).toHaveLength(0);
    expect(calls(h, "rerunFailedChecks")).toHaveLength(0);
  });

  it("mehrere Aufgaben werden unabhängig ausgewertet", async () => {
    const h = await setup({ scmWithReviews: true, ...withApprovers([]) });
    const a = await inReview(h);
    const b = await (async () => {
      const t = await h.task(a.p.id, { title: "Zweite" });
      await h.queued(t.id);
      await build(h, t.id);
      return { t, pr: 2 };
    })();
    setReviews(h, 2, [review("alice")]);
    await poll(h);
    expect((await h.getTask(b.t.id)).status).toBe("queued");
    expect((await h.getTask(a.t.id)).status).toBe("in-review");
  });
});
