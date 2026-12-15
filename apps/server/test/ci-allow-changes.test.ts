import { describe, expect, it, vi } from "vitest";
import type { CheckRun, Project, Task } from "@quine/plugin-sdk";
import { CI_DIFF_MAX, CiHoldReports, ciHeldSection, fenceFor } from "../src/ci-hold.js";
import { silentLogger } from "../src/log.js";
import { pullRequestBody } from "../src/pull-requests.js";
import { pushResult, setup, type Harness } from "./helpers.js";
import { roleSetup } from "./roles-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type ErrorReply = { error: { code: string; message: string } };
const set = (h: Harness, projectId: string, value: unknown) => h.api<ErrorReply>("PATCH", `/api/projects/${projectId}/settings`, { "ci.allowChanges": value });
const complete = (h: Harness, claim: { job: { id: string; lockToken?: string | undefined } }, result: unknown) =>
  h.worker<{ pullRequest?: unknown } & ErrorReply>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result });

describe("Einstellung ci.allowChanges (Entscheidung 0045)", () => {
  it("Standard off, nimmt on und off, lehnt andere Werte ab", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await set(h, p.id, "maybe")).status).toBe(400);
    expect((await set(h, p.id, "on")).status).toBe(200);
    expect((await set(h, p.id, "off")).status).toBe(200);
  });

  it("nur mit dem Recht für Projekteinstellungen; die Änderung steht im Audit-Log", async () => {
    const r = await roleSetup();
    const p = await r.h.project();
    expect((await r.as.member("PATCH", `/api/projects/${p.id}/settings`, { "ci.allowChanges": "on" })).status).toBe(403);
    expect((await r.as.viewer("PATCH", `/api/projects/${p.id}/settings`, { "ci.allowChanges": "on" })).status).toBe(403);
    expect((await r.as.maintainer("PATCH", `/api/projects/${p.id}/settings`, { "ci.allowChanges": "on" })).status).toBe(200);
    const page = await r.h.quine.audit.list({}, { limit: 50 });
    const entry = page.entries.find((e) => e.action === "project.settings");
    expect(entry?.detail).toContain("ci.allowChanges");
  });
});

describe("claim: ci und Fähigkeit ci-hold", () => {
  async function queuedBuild(h: Harness, allow?: "on") {
    const p = await h.project({ automation: "autopilot" });
    if (allow) await set(h, p.id, allow);
    const t = await h.task(p.id, { title: "Bauen" });
    await h.queued(t.id);
    return { p, t };
  }

  it("liefert den wirksamen Wert (Standard off, mit on: on)", async () => {
    const h = await setup();
    await queuedBuild(h);
    expect((await h.claim({ kinds: ["build"] }))?.ci).toEqual({ allowChanges: "off" });
    const h2 = await setup();
    await queuedBuild(h2, "on");
    expect((await h2.claim({ kinds: ["build"] }))?.ci).toEqual({ allowChanges: "on" });
  });

  it("ältere Worker ohne Fähigkeit bekommen bei off keinen Build-Job, ohne Kreiseln und ohne Versuch (der Job bleibt für einen aktuellen Worker in der Warteschlange)", async () => {
    const h = await setup();
    const { t } = await queuedBuild(h);
    expect(await h.claim({ kinds: ["build"] }, null)).toBeUndefined();
    expect(await h.claim({ kinds: ["build"] }, null)).toBeUndefined();
    expect(await h.claim({ kinds: ["build"] }, "andere")).toBeUndefined();
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined(); // zurückgestellt: erst nach der Frist wieder fällig (5 s)
    const run = (await h.api<{ id: string; status: string }[]>("GET", `/api/tasks/${t.id}/runs`)).json.at(-1);
    expect(run?.status).toBe("queued");
  });

  it("bei on bekommt auch ein älterer Worker den Job; Plan-Jobs gehen immer an ältere Worker", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    await h.task(p.id, { title: "Plan" });
    expect((await h.claim({ kinds: ["plan"] }, null))?.run.phase).toBe("plan");
    const h2 = await setup();
    await queuedBuild(h2, "on");
    expect((await h2.claim({ kinds: ["build"] }, null))?.run.phase).toBe("build");
  });
});

describe("Vorschlag im Text des Pull Requests und am Ticket", () => {
  const proposal = { files: [".github/workflows/ci.yml"], diff: "--- a/x\n+++ b/x\n+run: ```echo```\n", truncated: false };

  it("Zaun ist länger als jede Backtick-Folge im Diff, mindestens 3", () => {
    expect(fenceFor("kein Backtick")).toBe("```");
    expect(fenceFor("a ``` b")).toBe("````");
    expect(fenceFor("a `````` b ` c")).toBe("```````");
    const section = ciHeldSection(proposal);
    expect(section).toContain("````diff\n--- a/x");
    expect(section.trimEnd().endsWith("````")).toBe(true);
  });

  it("kürzt auf 20 KB mit Hinweis auf das Lauf-Protokoll", () => {
    const section = ciHeldSection({ files: ["a"], diff: "+".repeat(CI_DIFF_MAX + 500), truncated: false });
    expect(section).toContain("vollständige Diff steht im Lauf-Protokoll");
    expect(section.length).toBeLessThan(CI_DIFF_MAX + 1000);
  });

  it("pullRequestBody: Abschnitt nur mit Vorschlag", () => {
    const task = { id: "t1", title: "T", body: "" } as unknown as Task;
    expect(pullRequestBody({ task, plan: undefined, files: [], summary: undefined })).not.toContain("CI-Dateien zurückgehalten");
    expect(pullRequestBody({ task, plan: undefined, files: [], summary: undefined, ciProposal: proposal })).toContain("## CI-Dateien zurückgehalten");
  });

  it("complete mit ciProposal: neuer PR enthält den Vorschlag", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Bauen" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein Build-Job");
    const r = await complete(h, claim, { ...pushResult(t.id, { summary: "fertig", files: ["a.ts"] }), ciProposal: proposal });
    expect(r.status).toBe(200);
    const body = (h.scm.calls.find((c) => c["method"] === "openPullRequest")?.["input"] as { body: string }).body;
    expect(body).toContain("## CI-Dateien zurückgehalten");
    expect(body).toContain("````diff");
  });

  it("complete nur mit ciProposal (nichts zu pushen): kein PR, Aufgabe endet in failed (nicht in in-review)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Bauen" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein Build-Job");
    const r = await complete(h, claim, { summary: "nur CI", ciProposal: proposal });
    expect(r.status).toBe(200);
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(0);
    expect((await h.api<{ status: string }>("GET", `/api/tasks/${t.id}`)).json.status).toBe("failed");
  });

  it("ungültiger Vorschlag (zu groß) wird abgelehnt", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Bauen" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein Build-Job");
    const r = await complete(h, claim, { ...pushResult(t.id, {}), ciProposal: { files: ["a"], diff: "x".repeat(CI_DIFF_MAX + 1), truncated: true } });
    expect(r.status).toBe(400);
  });
});

describe("Nachbesserung ohne Push mit zurückgehaltenen CI-Dateien", () => {
  const SHA = "1".repeat(40);
  const proposal = { files: [".github/workflows/ci.yml"], diff: "--- a/x\n+++ b/x\n+run: ```echo```\n", truncated: false };
  const heldComments = (h: Harness) => h.scm.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"])).filter((b) => b.includes("quine:ci-held task="));

  async function inReview(h: Harness, over: Record<string, unknown> = {}) {
    const p = await h.project({ automation: "autopilot", ...over });
    const t = await h.task(p.id, { title: "Bauen" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein Build-Job");
    const r = await complete(h, claim, pushResult(t.id, { summary: "fertig" }));
    const pr = (r.json.pullRequest as { number: number }).number;
    (h.scm.checks ??= {})[pr] = { headSha: SHA, runs: [] };
    return { t, pr };
  }

  it("Konflikt-Lauf: up-to-date + ciProposal bleibt in in-review, Vorschlag als Kommentar im bestehenden PR, kein neuer PR", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    (h.scm.mergeable ??= {})[pr] = false;
    await h.quine.pullRequests.pollOnce();
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein Konflikt-Job");
    const r = await complete(h, claim, { fixOutcome: { kind: "up-to-date" }, summary: "nur CI", ciProposal: proposal });
    expect(r.status).toBe(200);
    expect((await h.api<{ status: string }>("GET", `/api/tasks/${t.id}`)).json.status).toBe("in-review");
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(1);
    const held = heldComments(h);
    expect(held).toHaveLength(1);
    expect(held[0]).toContain("## CI-Dateien zurückgehalten");
    expect(held[0]).toContain("````diff");
  });

  it.each(["feedback", "review-agent"] as const)("Reparaturfolge %s: Vorschlag als PR-Kommentar zusätzlich zur Antwort", async (kind) => {
    const h = await setup({ scmWithChecks: true });
    const { t } = await inReview(h);
    const fix = { kind, headSha: SHA, attempt: 1 };
    await h.quine.conflicts.reportOutcome({ taskId: t.id, fix, outcome: { kind: "up-to-date" }, summary: "Nichts zu tun", ciProposal: proposal });
    expect(heldComments(h)).toHaveLength(1);
    const replies = h.scm.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"])).filter((b) => b.includes("keine Änderung nötig"));
    expect(replies).toHaveLength(1);
  });

  /** Rote CI auf dem Kopf `SHA` bis zum Reparatur-Job (erst Neustart, dann wieder rot) */
  async function ciFixClaim(h: Harness, pr: number) {
    const red = (id: number): CheckRun => ({ id: String(id), name: "build", status: "completed", conclusion: "failure", url: `https://example.test/runs/${id}` });
    (h.scm.checks ??= {})[pr] = { headSha: SHA, runs: [red(1)] };
    await h.quine.pullRequests.pollOnce(); // Neustart
    (h.scm.checks ??= {})[pr] = { headSha: SHA, runs: [red(1), red(2)] };
    await h.quine.pullRequests.pollOnce(); // wieder rot: Reparatur
    const claim = await h.claim({ kinds: ["build"] });
    if (claim?.fix?.kind !== "ci") throw new Error("kein CI-Reparatur-Job");
    return claim;
  }

  it("CI-Reparatur über complete: up-to-date + ciProposal bleibt in in-review, Vorschlag als PR-Kommentar, afterNoChange läuft (Kopf schon neu gestartet: Hinweis „bitte ansehen“)", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, pr } = await inReview(h);
    const claim = await ciFixClaim(h, pr);
    const reruns = h.scm.calls.filter((c) => c["method"] === "rerunFailedChecks").length;
    const r = await complete(h, claim, { fixOutcome: { kind: "up-to-date" }, summary: "Ursache liegt in der CI", ciProposal: proposal });
    expect(r.status).toBe(200);
    expect((await h.api<{ status: string }>("GET", `/api/tasks/${t.id}`)).json.status).toBe("in-review");
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(1);
    expect(heldComments(h)).toHaveLength(1);
    // afterNoChange: Der Kopf wurde vor der Reparatur schon einmal neu gestartet, also kein zweiter Neustart, sondern genau ein Hinweis
    await vi.waitFor(() => expect(h.scm.calls.filter((c) => c["method"] === "comment" && String(c["body"]).includes("fand nichts zu ändern")).length).toBe(1));
    expect(h.scm.calls.filter((c) => c["method"] === "rerunFailedChecks").length).toBe(reruns);
  });

  it("am Ticket steht bei offenem PR nur die Kurzmeldung, nicht der Diff (über complete)", async () => {
    const h = await setup({ scmWithChecks: true, trackerWithoutBlockers: true });
    const { t, pr } = await inReview(h, { trackerPlugin: "@quine/plugin-tracker-fake" });
    await h.quine.storage.tasks.update(t.id, { source: { kind: "tracker", externalId: "acme/widgets#5", url: "https://example.test/acme/widgets/issues/5" } });
    const claim = await ciFixClaim(h, pr);
    const r = await complete(h, claim, { fixOutcome: { kind: "up-to-date" }, summary: "Ursache liegt in der CI", ciProposal: proposal });
    expect(r.status).toBe(200);
    await vi.waitFor(() => expect(h.tracker.calls.filter((c) => c["method"] === "comment" && String(c["body"]).includes("quine:ci-held")).length).toBe(1));
    const note = String(h.tracker.calls.find((c) => c["method"] === "comment" && String(c["body"]).includes("quine:ci-held"))?.["body"]);
    expect(note).toContain("Der Vorschlag steht im Pull Request");
    expect(note).not.toContain("```");
    expect(note).not.toContain("+run:");
  });

  it("ohne Vorschlag kein ci-held-Kommentar; ohne offenen PR kein Absturz", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t } = await inReview(h);
    await h.quine.conflicts.reportOutcome({ taskId: t.id, fix: { kind: "feedback", headSha: SHA, attempt: 1 }, outcome: { kind: "up-to-date" } });
    expect(heldComments(h)).toHaveLength(0);
    const p = await h.project({ automation: "autopilot" });
    const t2 = await h.task(p.id, { title: "Ohne PR" });
    await expect(h.quine.conflicts.reportOutcome({ taskId: t2.id, fix: { kind: "feedback", headSha: SHA, attempt: 1 }, outcome: { kind: "up-to-date" }, ciProposal: proposal })).resolves.toBeUndefined();
    expect(heldComments(h)).toHaveLength(0);
  });
});

describe("CiHoldReports: Meldung am Ticket", () => {
  const task = { id: "t1", source: { kind: "tracker", externalId: "42" } } as unknown as Task;
  const project = { id: "p1", trackerPlugin: "fake" } as unknown as Project;
  const proposal = { files: [".gitlab-ci.yml"], diff: "+x\n", truncated: false };

  it("mit PR kurze Meldung, ohne PR der Vorschlag; je Commit nur einmal", async () => {
    const comments: string[] = [];
    const reports = new CiHoldReports({ trackers: { get: () => ({ comment: async (_id: string, text: string) => void comments.push(text) }) as never }, log: silentLogger });
    await reports.report({ task, project, commit: "c1", proposal, hasPullRequest: true });
    await reports.report({ task, project, commit: "c1", proposal, hasPullRequest: true });
    await reports.report({ task, project, commit: "c2", proposal, hasPullRequest: false });
    expect(comments).toHaveLength(2);
    expect(comments[0]).toContain("CI-Dateien zurückgehalten");
    expect(comments[0]).not.toContain("```");
    expect(comments[1]).toContain("```diff");
  });

  it("ein Fehler beim Kommentieren wird nicht als erledigt gemerkt (nächster Versuch kommentiert)", async () => {
    let fail = true;
    const comments: string[] = [];
    const reports = new CiHoldReports({
      trackers: { get: () => ({ comment: async (_id: string, text: string) => { if (fail) throw new Error("down"); comments.push(text); } }) as never },
      log: silentLogger,
    });
    await reports.report({ task, project, commit: "c1", proposal, hasPullRequest: false });
    fail = false;
    await reports.report({ task, project, commit: "c1", proposal, hasPullRequest: false });
    expect(comments).toHaveLength(1);
  });
});
