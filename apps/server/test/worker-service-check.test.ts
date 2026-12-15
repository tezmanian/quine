import { describe, expect, it, vi } from "vitest";
import type { Project } from "@quine/plugin-sdk";
import { CHECK_DONE_REASON } from "../src/check-outcome.js";
import { eventOf } from "../src/notifications.js";
import { pushResult, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type ErrorReply = { error: { code: string; message: string } };
const EXTERNAL = "acme/widgets#7";

const trackerProject = (h: Harness): Promise<Project> =>
  h.project({ repoUrl: "https://example.test/acme/widgets", trackerPlugin: "@quine/plugin-tracker-fake", automation: "autopilot" });

async function intakeTask(h: Harness, project: Project): Promise<string> {
  h.tracker.issues.push({ project: "acme/widgets", externalId: EXTERNAL, url: "https://example.test/acme/widgets/issues/7", title: "Prüfen", body: "Prüfe, ob X reicht", labels: ["quine"], updatedAt: "2026-12-01T10:00:00.000Z" });
  await h.quine.intake.pollOnce();
  const task = (await h.quine.storage.tasks.list({ projectId: project.id }))[0];
  if (!task) throw new Error("keine Aufgabe");
  return task.id;
}

/** Plan-Job abholen und mit dem Plan abschließen (Autopilot: danach `queued`) */
async function plan(h: Harness, plan: Record<string, unknown>): Promise<string> {
  const claim = await h.claim({ kinds: ["plan"] });
  if (!claim) throw new Error("kein Plan-Job");
  const r = await h.worker<{ planId: string } & ErrorReply>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { plan } });
  if (r.status !== 200) throw new Error(`complete: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.planId;
}

/** Tickets aus dem Tracker brauchen die Freigabe des Plans (auch im Autopilot) */
async function approve(h: Harness, taskId: string, planId: string): Promise<void> {
  await h.quine.intake.idle();
  if ((await h.getTask(taskId)).status === "queued") return;
  expect((await h.api("POST", `/api/plans/${planId}/approve`, {})).status).toBe(200);
  if ((await h.getTask(taskId)).status === "approved") expect((await h.api("POST", `/api/tasks/${taskId}/start`)).status).toBe(200);
}

const complete = (h: Harness, claim: { job: { id: string; lockToken?: string | undefined } }, result: unknown) =>
  h.worker<{ pullRequest?: unknown } & ErrorReply>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result });

const checkPlan = { summary: "Prüfen, ob X reicht", steps: ["prüfen", "Ticket mit Begründung schließen"], files: [], outcome: "check" };

async function buildClaim(h: Harness) {
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  return claim;
}

describe("Prüfaufgabe: Plan mit outcome check", () => {
  it("Kennzeichnung steht nicht im gespeicherten Plan, der Claim des Builds nennt planOutcome", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Prüfen" });
    const planId = await plan(h, checkPlan);
    expect(await h.quine.storage.plans.get(planId)).not.toHaveProperty("outcome");
    expect((await buildClaim(h)).planOutcome).toBe("check");
    expect((await h.getTask(t.id)).status).toBe("running");
  });

  it("normaler Plan und altes Plan-JSON ohne das Feld: kein planOutcome; ungültiger Wert fällt weg", async () => {
    for (const extra of [{}, { outcome: "irgendwas" }, { outcome: 5 }]) {
      const h = await setup();
      const p = await h.project({ automation: "autopilot" });
      await h.task(p.id, { title: "Bauen" });
      await plan(h, { summary: "Plan", steps: ["a"], files: ["a.ts"], ...extra });
      expect((await buildClaim(h)).planOutcome).toBeUndefined();
    }
  });

  it("Prüfplan + Build ohne Änderung ⇒ done, kein PR, Kommentar mit Marker, Ticket per Statusabgleichung geschlossen", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    const taskId = await intakeTask(h, p);
    await approve(h, taskId, await plan(h, checkPlan));
    const claim = await buildClaim(h);
    const r = await complete(h, claim, { summary: "X reicht, weil Y. Ping @someone <!-- quine:fake -->", checkOutcome: true });
    expect(r.status).toBe(200);
    expect(r.json.pullRequest).toBeUndefined();
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(0);
    expect((await h.getTask(taskId)).status).toBe("done");
    expect((await h.getRun(claim.run.id)).status).toBe("succeeded");

    const comments = h.tracker.calls.filter((c) => c.method === "comment" && c["externalId"] === EXTERNAL).map((c) => String(c["body"]));
    const mine = comments.filter((b) => b.includes(`quine:check-outcome task=${taskId}`));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain("Prüfung abgeschlossen, keine Änderung nötig");
    expect(mine[0]).toContain("X reicht, weil Y");
    expect(mine[0]).not.toContain("<!-- quine:fake");
    expect(mine[0]).not.toContain("Das Ticket bleibt offen");
    await vi.waitFor(() => expect(h.tracker.calls.some((c) => c.method === "setStatus" && c["externalId"] === EXTERNAL && c["status"] === "done")).toBe(true));
  });

  it("Prüfplan + Build mit Änderung ⇒ PR und in-review wie bisher", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Prüfen" });
    await plan(h, checkPlan);
    const claim = await buildClaim(h);
    const r = await complete(h, claim, pushResult(t.id, { summary: "doch etwas zu tun", files: ["a.ts"] }));
    expect(r.status).toBe(200);
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(1);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("checkOutcome ohne Prüfplan wird mit 400 abgelehnt, die Aufgabe bleibt running (der Worker kann sie als Fehlschlag melden)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Bauen" });
    await plan(h, { summary: "Plan", steps: ["a"], files: ["a.ts"] });
    const claim = await buildClaim(h);
    const r = await complete(h, claim, { summary: "nichts", checkOutcome: true });
    expect(r.status).toBe(400);
    expect((await h.getTask(t.id)).status).toBe("running");
  });

  it("checkOutcome zusammen mit push wird mit 400 abgelehnt", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Prüfen" });
    await plan(h, checkPlan);
    const claim = await buildClaim(h);
    expect((await complete(h, claim, { ...pushResult(t.id), checkOutcome: true })).status).toBe(400);
  });

  it("checkOutcome zusammen mit fixOutcome wird mit 400 abgelehnt, auch bei Prüfplan (die Aufgabe bleibt running)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Prüfen" });
    await plan(h, checkPlan);
    const claim = await buildClaim(h);
    expect((await complete(h, claim, { summary: "x", checkOutcome: true, fixOutcome: { kind: "up-to-date" } })).status).toBe(400);
    expect((await h.getTask(t.id)).status).toBe("running");
  });

  it("checkOutcome zusammen mit ciProposal wird mit 400 abgelehnt", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    await h.task(p.id, { title: "Prüfen" });
    await plan(h, checkPlan);
    const claim = await buildClaim(h);
    const r = await complete(h, claim, { summary: "x", checkOutcome: true, ciProposal: { files: [".github/workflows/ci.yml"], diff: "diff", truncated: false } });
    expect(r.status).toBe(400);
  });

  it("Fehler des Trackers beim Kommentieren ändert den Ausgang nicht", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    const taskId = await intakeTask(h, p);
    await approve(h, taskId, await plan(h, checkPlan));
    const claim = await buildClaim(h);
    h.tracker.commentError = "kaputt";
    expect((await complete(h, claim, { summary: "reicht", checkOutcome: true })).status).toBe(200);
    expect((await h.getTask(taskId)).status).toBe("done");
  });

  it("Prüfabschluss löst keine Meldung „gemergt“ aus, ein echter Merge schon", () => {
    expect(eventOf({ type: "task.status", taskId: "t", status: "done", via: "merged", reason: CHECK_DONE_REASON })).toBeUndefined();
    expect(eventOf({ type: "task.status", taskId: "t", status: "done", via: "merged" })).toEqual({ event: "merged" });
  });

  it("abhängige Aufgabe ist nach dem Prüfabschluss nicht blockiert (anders als bei einer fehlgeschlagenen Abhängigkeit)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "Prüfen" });
    const dep = await h.task(p.id, { title: "Danach", dependsOn: [t.id] });
    await plan(h, checkPlan);
    await complete(h, await buildClaim(h), { summary: "reicht", checkOutcome: true });
    expect((await h.getTask(t.id)).status).toBe("done");
    expect((await h.api<{ blockedBy: string[] }>("GET", `/api/tasks/${dep.id}`)).json.blockedBy).toEqual([]);
  });
});
