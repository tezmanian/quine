import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Plan, Project, Task } from "@quine/plugin-sdk";
import { setup, type FakeIssue, type Harness } from "./helpers.js";
import type { PlanReviewResult } from "../src/plan-review.js";
import { ROUTE_ACCESS } from "../src/roles.js";
import { childMarker } from "../src/task-split.js";

vi.setConfig({ testTimeout: 30_000 });

const TRACKER = "@quine/plugin-tracker-fake";
const REPO = "https://example.test/acme/widgets";
const issue = (n: number, over: Partial<FakeIssue> = {}): FakeIssue => ({ project: "acme/widgets", externalId: `acme/widgets#${n}`, url: `https://example.test/acme/widgets/issues/${n}`, title: `Titel ${n}`, body: `Text ${n}`, labels: ["quine"], updatedAt: "2026-12-01T10:00:00.000Z", ...over });
const part = (over: Record<string, unknown> = {}) => ({ title: "server: Teil", goal: "Ziel", scope: "Umfang", acceptance: "Tests", files: ["apps/server/src/a.ts"], dependsOn: [] as number[], ...over });
const SPLIT = { reason: "Zu groß für einen PR", sharedContext: "Kontext", parts: [part({ title: "core: Basis" }), part({ title: "web: Anzeige", dependsOn: [1] }), part({ title: "docs: Doku", dependsOn: [1, 2] })] };

async function patch(h: Harness, projectId: string, values: Record<string, unknown>) {
  return h.api<{ error?: { message?: string } }>("PATCH", `/api/projects/${projectId}/settings`, values);
}
async function splitProject(h: Harness, settings: Record<string, unknown> = {}, automation = "semi-auto"): Promise<Project> {
  const p = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER, automation });
  const r = await patch(h, p.id, { "planning.split": "suggest", ...settings });
  if (r.status !== 200) throw new Error(`Einstellung: ${r.status} ${JSON.stringify(r.json)}`);
  return p;
}
async function intake(h: Harness, p: Project, over: Partial<FakeIssue> = {}): Promise<Task> {
  h.tracker.issues.push(issue(1, over));
  await h.quine.intake.pollOnce();
  const task = (await h.quine.storage.tasks.list({ projectId: p.id }))[0];
  if (!task) throw new Error("keine Aufgabe");
  return task;
}
/** Plan-Job abholen und mit `plan` abschließen */
async function planJob(h: Harness, plan: Record<string, unknown>) {
  const claim = await h.claim({ kinds: ["plan"] });
  if (!claim) throw new Error("kein plan-Job");
  const reply = await h.worker<{ planId?: string; error?: { message?: string; details?: string[] } }>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { plan } });
  return { claim, reply };
}
const splitPlan = (split: unknown = SPLIT) => ({ summary: "Zu groß", split });
const children = (h: Harness) => h.tracker.created ?? [];

describe("Einstellung planning.split", () => {
  it("Standard aus, maxChildren 6, Grenzen 2 bis 10", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
    const entries = (await h.api<{ settings: { key: string; value: unknown }[] }>("GET", `/api/projects/${p.id}/settings`)).json.settings;
    expect(entries.find((e) => e.key === "planning.split")?.value).toBe("off");
    expect(entries.find((e) => e.key === "planning.split.maxChildren")?.value).toBe(6);
    expect((await patch(h, p.id, { "planning.split.maxChildren": 1 })).status).toBe(400);
    expect((await patch(h, p.id, { "planning.split.maxChildren": 11 })).status).toBe(400);
    expect((await patch(h, p.id, { "planning.split.maxChildren": 10 })).status).toBe(200);
    expect((await patch(h, p.id, { "planning.split": "immer" })).status).toBe(400);
  });

  it("suggest lässt sich mit einem Tracker, der es kann, einschalten", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
    expect((await patch(h, p.id, { "planning.split": "suggest" })).status).toBe(200);
  });

  it("Tracker ohne die Methoden: 400 mit Hinweis, nichts gespeichert", async () => {
    const h = await setup();
    const p = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
    const r = await patch(h, p.id, { "planning.split": "suggest" });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.json)).toMatch(/planning\.split lässt sich nicht einschalten/);
    const entries = (await h.api<{ settings: { key: string; value: unknown }[] }>("GET", `/api/projects/${p.id}/settings`)).json.settings;
    expect(entries.find((e) => e.key === "planning.split")?.value).toBe("off");
    // aus ausschalten geht immer
    expect((await patch(h, p.id, { "planning.split": "off" })).status).toBe(200);
  });

  it("Projekt ohne Ticketsystem und Tracker ohne Fähigkeit: 400; auch über PATCH /api/settings", async () => {
    const h = await setup({ trackerWithExtensions: true });
    h.tracker.extensionCaps = { subIssues: false };
    const p = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
    expect((await patch(h, p.id, { "planning.split": "suggest" })).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", { projects: { [p.id]: { "planning.split": "suggest" } } })).status).toBe(400);
    const none = await h.project({});
    expect((await patch(h, none.id, { "planning.split": "suggest" })).status).toBe(400);
  });
});

describe("Planer-Job: Angebot und Ergebnis", () => {
  it("claim nennt das Angebot nur mit suggest (maxChildren aus der Einstellung)", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h, { "planning.split.maxChildren": 4 });
    await intake(h, p);
    const claim = await h.claim({ kinds: ["plan"] });
    expect((claim as unknown as { split?: unknown }).split).toEqual({ maxChildren: 4, child: false, epic: false });

    const h2 = await setup({ trackerWithExtensions: true });
    const q = await h2.project({ repoUrl: REPO, trackerPlugin: TRACKER });
    await intake(h2, q);
    expect((await h2.claim({ kinds: ["plan"] }) as unknown as { split?: unknown }).split).toBeUndefined();
  });

  it("Label quine:epic am Ticket wird im Angebot gemeldet", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    await intake(h, p, { labels: ["quine", "quine:epic"] });
    expect((await h.claim({ kinds: ["plan"] }) as unknown as { split?: { epic: boolean } }).split?.epic).toBe(true);
  });

  it("split bei planning.split = off wird abgelehnt (normaler Plan verlangt), nichts gespeichert", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
    const task = await intake(h, p);
    const { reply } = await planJob(h, splitPlan());
    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.json)).toMatch(/Zerlegung ist für diese Aufgabe nicht erlaubt/);
    expect(await h.quine.storage.plans.list({ taskId: task.id })).toHaveLength(0);
  });

  it("ungültige Zerlegungen (Kreis, zu viele Teile, ein Teil) werden mit Gründen abgelehnt", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h, { "planning.split.maxChildren": 2 });
    await intake(h, p);
    const cycle = { ...SPLIT, parts: [part({ dependsOn: [2] }), part({ dependsOn: [1] })] };
    const claim = await h.claim({ kinds: ["plan"] });
    const send = (split: unknown) => h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: splitPlan(split) } });
    const a = await send(cycle);
    expect(a.status).toBe(400);
    expect(JSON.stringify(a.json)).toMatch(/schleife/i);
    expect(JSON.stringify((await send(SPLIT)).json)).toMatch(/höchstens 2 Teile/);
    expect(JSON.stringify((await send({ ...SPLIT, parts: [part()] })).json)).toMatch(/mindestens 2/);
  });

  it("Aufgabe aus dem Chat: kein Angebot, split abgelehnt", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    expect((claim as unknown as { split?: unknown }).split).toBeUndefined();
    const reply = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: splitPlan() } });
    expect(reply.status).toBe(400);
  });

  it("Teil-Ticket (Marker im Text): kein split-Angebot für Teile, Zerlegung abgelehnt (Tiefe 1)", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    await intake(h, p, { body: `Text\n\n<!-- ${childMarker("acme/widgets#9", 2)} -->` });
    const claim = await h.claim({ kinds: ["plan"] });
    expect((claim as unknown as { split?: unknown }).split).toMatchObject({ child: true });
    const reply = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: splitPlan() } });
    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.json)).toMatch(/nicht erlaubt/);
  });
});

describe("Zerlegung: Freigabe, kein Bau, Teil-Tickets", () => {
  it("Plan wird gespeichert (lesbar), wartet auf Freigabe; Freigabe legt die Teil-Tickets an und baut nicht", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    h.tracker.milestone = "v2";
    const { reply } = await planJob(h, splitPlan());
    expect(reply.status).toBe(200);
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    expect(plan.summary).toMatch(/Zerlegung in 3 Teil-Tickets/);
    expect(plan.steps).toHaveLength(3);
    expect(plan.steps[1]).toContain("nach Teil 1");
    expect((await h.getTask(task.id)).status).toBe("awaiting-approval");
    expect(children(h)).toHaveLength(0); // vor der Freigabe nichts im Tracker

    const approved = await h.api<{ task: { status: string } }>("POST", `/api/plans/${plan.id}/approve`, { comment: "ok" });
    expect(approved.status).toBe(200);
    expect(approved.json.task.status).toBe("queued");

    expect(children(h).map((c) => c.title)).toEqual(["core: Basis", "web: Anzeige", "docs: Doku"]);
    expect(children(h)[0]).toMatchObject({ project: "acme/widgets", milestone: "v2" });
    expect(children(h)[0]?.labels).toEqual(["quine", "quine-prio:2"]);
    expect(children(h)[0]?.body).toMatch(/<!-- quine:split parent=acme\/widgets#1 plan=\S+ index=1 -->/);
    expect(h.tracker.subIssues).toHaveLength(3);
    expect(h.tracker.subIssues?.[0]).toBe("acme/widgets#1>acme/widgets#100");
    expect(h.tracker.blockLinks).toEqual(["acme/widgets#101<acme/widgets#100", "acme/widgets#102<acme/widgets#100", "acme/widgets#102<acme/widgets#101"]);

    // Kommentar mit der Liste am Eltern-Ticket (einmal)
    await h.quine.intake.idle();
    const lists = h.tracker.calls.filter((c) => c["method"] === "comment" && String(c["body"]).includes("quine:split-list"));
    expect(lists).toHaveLength(1);
    expect(String(lists[0]?.["body"])).toContain("acme/widgets#102");

    // kein Build-Job: „zerlegt“
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    const view = await h.getTask(task.id);
    expect(view.status).toBe("queued");
    expect(view.split).toMatchObject({ approvedBy: expect.any(String), complete: true });
    expect(view.split?.parts).toHaveLength(3);
    expect(view.waitReason).toBeUndefined();
    const queue = await h.api<{ waiting: { taskId: string }[] }>("GET", "/api/queue");
    expect(queue.json.waiting.some((w) => w.taskId === task.id)).toBe(false);
  });

  it("Teil-Tickets werden über die exakte externalId zugeordnet, nicht über die Ticketnummer (andere Repos mit gleicher Nummer)", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    await h.api("POST", `/api/plans/${plan.id}/approve`, {});
    const base = { ...task, status: "done" as const, dependsOn: [] };
    await h.quine.storage.tasks.insert({ ...base, id: "fremd-100", title: "Fremd", source: { kind: "tracker", externalId: "other/repo#100", url: "https://example.test/other/repo/issues/100" } });
    await h.quine.storage.tasks.insert({ ...base, id: "eigen-101", title: "Eigen", source: { kind: "tracker", externalId: "acme/widgets#101", url: "https://example.test/acme/widgets/issues/101" } });
    const view = await h.getTask(task.id);
    expect(view.split?.parts[0]?.taskId).toBeUndefined();
    expect(view.split?.parts[0]?.status).toBeUndefined();
    expect(view.split?.parts[1]).toMatchObject({ taskId: "eigen-101", status: "done" });
    expect(view.split?.progress).toMatchObject({ total: 3, done: 1 });
  });

  it("Audit-Log: plan.split und ticket.* mit Akteur system, das Detail nennt die freigebende Person", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    await h.api("POST", `/api/plans/${plan.id}/approve`, {});
    const list = (await h.quine.audit.list({}, { limit: 500 })).entries;
    const mine = list.filter((e) => e.action === "plan.split" || e.action.startsWith("ticket."));
    expect(mine.map((e) => e.action)).toContain("plan.split");
    expect(mine.filter((e) => e.action === "ticket.create")).toHaveLength(3);
    expect(mine.filter((e) => e.action === "ticket.sub-issue")).toHaveLength(3);
    expect(mine.filter((e) => e.action === "ticket.blocker")).toHaveLength(3);
    expect(mine.every((e) => e.actor.kind === "system" && /durch /.test(e.detail ?? ""))).toBe(true);
  });

  it("Rechte wie bei der Planfreigabe (dieselbe Route, dasselbe Recht)", () => {
    expect(ROUTE_ACCESS["POST /api/plans/:id/approve"]).toBeDefined();
    expect(ROUTE_ACCESS["POST /api/plans/:id/reject"]).toBe(ROUTE_ACCESS["POST /api/plans/:id/approve"]);
  });

  it("Ablehnung: die Aufgabe plant neu (Plan oder neue Zerlegung), nichts wird angelegt", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    const rejected = await h.api("POST", `/api/plans/${plan.id}/reject`, { comment: "bitte in einem PR" });
    expect(rejected.status).toBe(200);
    expect((await h.getTask(task.id)).status).toBe("planning");
    expect(children(h)).toHaveLength(0);
    const again = await planJob(h, { summary: "Ein Plan", steps: ["a"], files: ["src/a.ts"], tests: ["t"] });
    expect(again.reply.status).toBe(200);
    const second = (await h.quine.storage.plans.list({ taskId: task.id })).at(-1) as Plan;
    await h.api("POST", `/api/plans/${second.id}/approve`, {});
    // der normale Plan wird gebaut, die abgelehnte Zerlegung hat keinen Einfluss
    expect((await h.claim({ kinds: ["build"] }))?.task.id).toBe(task.id);
    expect(children(h)).toHaveLength(0);
    expect((await h.getTask(task.id)).split).toBeUndefined();
  });

  it("Autopilot-Projekt ohne Prüfer: eine Zerlegung wird nie automatisch freigegeben", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h, {}, "autopilot");
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    expect((await h.getTask(task.id)).status).toBe("awaiting-approval");
    expect(children(h)).toHaveLength(0);
  });

  it("Mit Prüfern und eingeschalteter automatischer Freigabe: Zerlegung bleibt bei einem Menschen, Grund steht im Zustand; Prüfer bekommen den Text der Zerlegung", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h, { "planning.critics": 1, "planning.autoApprove.semiAuto": true, "planning.autoApprove.autopilot": true }, "semi-auto");
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const claim = await h.claim({ kinds: ["plan-review"] });
    const text = (claim as unknown as { planReview?: { splitText?: string } }).planReview?.splitText ?? "";
    expect(text).toContain("Part 1: core: Basis");
    expect(text).toContain("Depends on: 1, 2");
    const ok: PlanReviewResult = { score: 100 };
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { summary: "geprüft", planReview: ok } });
    expect((await h.getTask(task.id)).status).toBe("awaiting-approval");
    const state = JSON.parse(readFileSync(join(h.dataDir, "plan-review.json"), "utf8")) as { tasks: Record<string, { outcome?: string; humanReasons: string[] }> };
    expect(state.tasks[task.id]?.outcome).toBe("human");
    expect(state.tasks[task.id]?.humanReasons.join()).toMatch(/Zerlegung/);
    expect(children(h)).toHaveLength(0);
    // ein normaler Plan derselben Einstellung wird dagegen automatisch freigegeben
    const claimPlain = await h.claim({ kinds: ["plan-review"] });
    expect(claimPlain).toBeUndefined();
  });

  it("Teilfehler beim Anlegen: Freigabe bleibt gültig, der Fehler steht in der Sicht, Wiederholung legt nichts doppelt an", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    h.tracker.createFailAfter = 1;
    const approved = await h.api("POST", `/api/plans/${plan.id}/approve`, {});
    expect(approved.status).toBe(200);
    expect(children(h)).toHaveLength(1);
    const view = await h.getTask(task.id);
    expect(view.split).toMatchObject({ complete: false });
    expect(view.split?.error).toMatch(/Anlegen kaputt/);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();

    h.tracker.createFailAfter = undefined;
    await h.quine.taskSplits.resume();
    await h.quine.intake.idle();
    expect(children(h).map((c) => c.title)).toEqual(["core: Basis", "web: Anzeige", "docs: Doku"]);
    expect(h.tracker.subIssues).toHaveLength(3);
    expect(h.tracker.blockLinks).toHaveLength(3);
    expect((await h.getTask(task.id)).split).toMatchObject({ complete: true });
  });

  it("Teil-Tickets laufen danach wie jedes Ticket mit Label durch die Annahme und gelten als Tiefe 1", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    await h.api("POST", `/api/plans/${plan.id}/approve`, {});
    // das Ticket aus dem Tracker erscheint mit Label und Marker im Text
    const first = children(h)[0] as NonNullable<typeof h.tracker.created>[number];
    h.tracker.issues.push(issue(100, { externalId: first.externalId, url: first.url, title: first.title, body: first.body, labels: first.labels }));
    await h.quine.intake.pollOnce();
    const childTask = (await h.quine.storage.tasks.list({ projectId: p.id })).find((t) => t.source.externalId === first.externalId);
    expect(childTask).toBeDefined();
    expect(await h.quine.taskSplits.isChild(childTask?.id ?? "")).toBe(true);
    expect((await h.getTask(childTask?.id ?? "")).splitChild).toEqual({ parent: "acme/widgets#1", index: 1 });
  });

  it("Sicht: pendingSplit nur beim offenen Zerlegungsplan (Details der Teile), nach Freigabe weg", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    const open = await h.getTask(task.id);
    expect(open.split).toBeUndefined();
    expect(open.pendingSplit).toMatchObject({ planId: plan.id, reason: "Zu groß für einen PR", sharedContext: "Kontext" });
    expect(open.pendingSplit?.parts).toHaveLength(3);
    expect(open.pendingSplit?.parts[1]).toMatchObject({ index: 2, title: "web: Anzeige", goal: "Ziel", scope: "Umfang", acceptance: "Tests", dependsOn: [1], files: ["apps/server/src/a.ts"] });
    // die Aufgabenliste bleibt schlank
    const list = await h.api<{ id: string; pendingSplit?: unknown }[]>("GET", "/api/tasks");
    expect(list.json.find((x) => x.id === task.id)?.pendingSplit).toBeUndefined();
    await h.api("POST", `/api/plans/${plan.id}/approve`, {});
    expect((await h.getTask(task.id)).pendingSplit).toBeUndefined();
  });

  it("Sicht: pendingSplit entfällt nach Ablehnung und fehlt bei einem normalen Plan", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    await h.api("POST", `/api/plans/${plan.id}/reject`, { comment: "nein" });
    expect((await h.getTask(task.id)).pendingSplit).toBeUndefined();
    await planJob(h, { summary: "Ein Plan", steps: ["a"], files: ["src/a.ts"], tests: ["t"] });
    expect((await h.getTask(task.id)).pendingSplit).toBeUndefined();
  });

  it("Sicht: Fortschritt der Teile über die externalId der übernommenen Aufgaben (done, aktiv, Problem, noch nicht übernommen)", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await splitProject(h);
    const task = await intake(h, p);
    await planJob(h, splitPlan());
    const plan = (await h.quine.storage.plans.list({ taskId: task.id }))[0] as Plan;
    await h.api("POST", `/api/plans/${plan.id}/approve`, {});
    const before = (await h.getTask(task.id)).split;
    expect(before?.progress).toEqual({ total: 3, done: 0, active: 0, open: 3, problem: 0 });
    expect(before?.parts[0]?.status).toBeUndefined();
    for (const c of children(h).slice(0, 2)) h.tracker.issues.push(issue(Number(c.externalId.split("#")[1]), { externalId: c.externalId, url: c.url, title: c.title, body: c.body, labels: c.labels }));
    await h.quine.intake.pollOnce();
    const tasks = await h.quine.storage.tasks.list({ projectId: p.id });
    const byTicket = (n: string) => tasks.find((t) => t.source.externalId === `acme/widgets#${n}`);
    const first = byTicket("100");
    const second = byTicket("101");
    expect(first && second).toBeTruthy();
    await h.quine.storage.tasks.update(first?.id ?? "", { status: "done" });
    await h.quine.storage.tasks.update(second?.id ?? "", { status: "cancelled" });
    const view = (await h.getTask(task.id)).split;
    expect(view?.parts.map((x) => x.status)).toEqual(["done", "cancelled", undefined]);
    expect(view?.parts[0]?.taskId).toBe(first?.id);
    expect(view?.progress).toEqual({ total: 3, done: 1, active: 0, open: 2, problem: 1 });
    await h.quine.storage.tasks.update(second?.id ?? "", { status: "running" });
    expect((await h.getTask(task.id)).split?.progress).toEqual({ total: 3, done: 1, active: 1, open: 1, problem: 0 });
    // in der Liste ebenfalls (ohne pendingSplit)
    const list = await h.api<{ id: string; split?: { progress: unknown } }[]>("GET", "/api/tasks");
    expect(list.json.find((x) => x.id === task.id)?.split?.progress).toEqual({ total: 3, done: 1, active: 1, open: 1, problem: 0 });
  });
});
