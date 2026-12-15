import { describe, expect, it, vi } from "vitest";
import type { CheckRun, Plan, Task } from "@quine/plugin-sdk";
import { planCheckSection, planCheckView, type PlanCheck } from "../src/plan-check.js";
import { pullRequestBody } from "../src/pull-requests.js";
import { pushResult, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type ErrorReply = { error: { code: string; message: string } };
// Beispiel-Token nur zur Laufzeit zusammengesetzt
const token = (): string => ["ghp", "_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
const plan = { steps: ["a", "b"], tests: ["test/a.test.ts"] };
const check: PlanCheck = {
  items: [
    { item: "S1", status: "done", where: ["src/a.ts"] },
    { item: "S2", status: "skipped", reason: "nicht nötig" },
    { item: "T1", status: "done", where: ["test/a.test.ts"] },
  ],
  gaps: [],
};

const set = (h: Harness, projectId: string, value: unknown) => h.api<ErrorReply>("PATCH", `/api/projects/${projectId}/settings`, { "build.planCheck": value });
const prBody = (h: Harness): string => (h.scm.calls.find((c) => c["method"] === "openPullRequest")?.["input"] as { body: string }).body;
async function queuedBuild(h: Harness, mode?: "on") {
  const p = await h.project({ automation: "autopilot" });
  if (mode) expect((await set(h, p.id, mode)).status).toBe(200);
  const t = await h.task(p.id, { title: "Bauen" });
  await h.queued(t.id);
  return { p, t };
}
async function complete(h: Harness, taskId: string, extra: Record<string, unknown>) {
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  return { claim, reply: await h.worker<ErrorReply>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { ...pushResult(taskId, { summary: "fertig", files: ["a.ts"] }), ...extra } }) };
}

describe("Einstellung build.planCheck", () => {
  it("Standard aus, nimmt on und off, lehnt andere Werte ab", async () => {
    const h = await setup();
    const p = await h.project();
    const view = await h.api<{ settings: { key: string; default?: unknown; effective?: unknown }[] }>("GET", `/api/projects/${p.id}/settings`);
    expect(view.json.settings.find((s) => s.key === "build.planCheck")).toMatchObject({ default: "off" });
    expect((await set(h, p.id, "vielleicht")).status).toBe(400);
    expect((await set(h, p.id, "on")).status).toBe(200);
    expect((await set(h, p.id, "off")).status).toBe(200);
  });
});

describe("claim: planCheck", () => {
  it("nur bei build-Jobs und eingeschalteter Einstellung", async () => {
    const h = await setup();
    await queuedBuild(h);
    expect((await h.claim({ kinds: ["build"] }))?.planCheck).toBeUndefined();
    const h2 = await setup();
    await queuedBuild(h2, "on");
    expect((await h2.claim({ kinds: ["build"] }))?.planCheck).toEqual({ enabled: true });
  });

  it("nicht bei Prüfaufgaben (Plan mit outcome check), auch nicht mit eingeschalteter Einstellung", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    await set(h, p.id, "on");
    await h.task(p.id, { title: "Prüfen" });
    const planClaim = await h.claim({ kinds: ["plan"] });
    if (!planClaim) throw new Error("kein Plan-Job");
    const done = await h.worker<ErrorReply>(`/jobs/${planClaim.job.id}/complete`, { lockToken: planClaim.job.lockToken, result: { plan: { summary: "Prüfen", steps: ["prüfen"], files: [], outcome: "check" } } });
    expect(done.status).toBe(200);
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.planOutcome).toBe("check");
    expect(claim?.planCheck).toBeUndefined();
  });

  it("nicht bei plan-Jobs, auch nicht mit eingeschalteter Einstellung", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    await set(h, p.id, "on");
    await h.task(p.id, { title: "Plan" });
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.run.phase).toBe("plan");
    expect(claim?.planCheck).toBeUndefined();
  });
});

describe("complete: Ergebnisfeld planCheck", () => {
  it("gültige Liste: Abschnitt „Plan-Abgleich“ im PR-Text, Text des Plans neben der Kennung", async () => {
    const h = await setup();
    const { t } = await queuedBuild(h, "on");
    const { reply } = await complete(h, t.id, { planCheck: check });
    expect(reply.status).toBe(200);
    const body = prBody(h);
    expect(body).toContain("## Plan-Abgleich");
    expect(body).toContain("**S1** a");
    expect(body).toContain("ausgelassen **S2** b – nicht nötig");
    expect(body).toContain("**T1** test/a.test.ts");
    expect(body).toContain("Keine offenen Lücken");
  });

  it("ohne Liste kein Abschnitt (Verhalten wie bisher)", async () => {
    const h = await setup();
    const { t } = await queuedBuild(h, "on");
    expect((await complete(h, t.id, {})).reply.status).toBe(200);
    expect(prBody(h)).not.toContain("Plan-Abgleich");
  });

  it("ungültige Form wird mit 400 abgelehnt (unbekanntes Feld, falscher Status, zu viele Einträge)", async () => {
    for (const bad of [
      { ...check, extra: 1 },
      { items: [{ item: "S1", status: "fertig" }], gaps: [] },
      { items: Array.from({ length: 101 }, () => ({ item: "S1", status: "done" })), gaps: [] },
      { items: [], gaps: [1] },
      "x",
    ]) {
      const h = await setup();
      const { t } = await queuedBuild(h, "on");
      expect((await complete(h, t.id, { planCheck: bad })).reply.status).toBe(400);
    }
  });

  it("Lücken stehen im PR-Text; Text wird entschärft, gekürzt und von Token-Mustern bereinigt", async () => {
    const h = await setup();
    const { t } = await queuedBuild(h, "on");
    const secret = token();
    const list: PlanCheck = {
      items: [{ item: "S1", status: "skipped", reason: `siehe ${secret} <!-- böse --> @alle ${"x".repeat(380)}` }],
      gaps: ["S2 (b): fehlt in der Liste", "T1: ```\nausbruch"],
    };
    expect((await complete(h, t.id, { planCheck: list })).reply.status).toBe(200);
    const body = prBody(h);
    expect(body).toContain("Offene Lücken");
    expect(body).toContain("- S2 (b): fehlt in der Liste");
    expect(body).not.toContain(secret);
    expect(body).not.toContain("<!--");
    expect(body).not.toContain("@alle");
    expect(body.split("\n").filter((l) => l.includes("ausbruch"))).toHaveLength(1); // ein Eintrag, eine Zeile
  });

  it("Nachbesserungs-Job (fix, Reparatur der roten CI): kein Claim-Feld, und result.planCheck wird mit 400 abgelehnt", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t } = await queuedBuild(h, "on");
    const first = await complete(h, t.id, {});
    expect(first.reply.status).toBe(200);
    const number = (first.reply.json as unknown as { pullRequest: { number: number } }).pullRequest.number;
    const sha = "1".repeat(40);
    const red = (id: number, conclusion?: CheckRun["conclusion"]): CheckRun => ({ id: String(id), name: "build", status: conclusion ? "completed" : "in_progress", url: `https://example.test/acme/widgets/actions/runs/${id}`, ...(conclusion ? { conclusion } : {}) });
    (h.scm.checks ??= {})[number] = { headSha: sha, runs: [red(1, "failure")] };
    h.scm.logs = { "1": "FAIL a", "3": "FAIL a" };
    await h.quine.pullRequests.pollOnce(); // Neustart
    h.scm.checks[number] = { headSha: sha, runs: [red(1, "failure"), red(3, "failure")] };
    await h.quine.pullRequests.pollOnce();
    const fix = await h.claim({ kinds: ["build"] });
    expect(fix?.fix?.kind).toBe("ci");
    expect(fix?.planCheck).toBeUndefined();
    const r = await h.worker<ErrorReply>(`/jobs/${fix?.job.id}/complete`, { lockToken: fix?.job.lockToken, result: { ...pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: "2".repeat(40) }, summary: "behoben" }), planCheck: check } });
    expect(r.status).toBe(400);
  });
});

describe("Review: review.planCheck im Claim", () => {
  it("nach einem Build mit Liste trägt der review-Claim die entschärfte Liste; ohne Liste fehlt das Feld", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise", "build.planCheck": "on" });
    const t = await h.task(p.id, { title: "Bauen" });
    await h.queued(t.id);
    const secret = token();
    const list: PlanCheck = { items: [{ item: "S1", status: "done", where: ["src/a.ts"] }, { item: "S2", status: "skipped", reason: `Grund ${secret}` }], gaps: ["T1 (test/a.test.ts): fehlt in der Liste"] };
    expect((await complete(h, t.id, { planCheck: list })).reply.status).toBe(200);
    const claim = await h.claim({ kinds: ["review"] });
    expect(claim?.review?.planCheck).toEqual({
      items: [
        { item: "S1", text: "a", status: "done", where: ["src/a.ts"] },
        { item: "S2", text: "b", status: "skipped", reason: "Grund ***" },
      ],
      gaps: ["T1 (test/a.test.ts): fehlt in der Liste"],
    });

    const h2 = await setup();
    const p2 = await h2.project({ automation: "autopilot" });
    await h2.api("PATCH", `/api/projects/${p2.id}/settings`, { "review.agent": "advise" });
    const t2 = await h2.task(p2.id, { title: "Bauen" });
    await h2.queued(t2.id);
    expect((await complete(h2, t2.id, {})).reply.status).toBe(200);
    const claim2 = await h2.claim({ kinds: ["review"] });
    expect(claim2?.review).toBeDefined();
    expect(claim2?.review?.planCheck).toBeUndefined();
  });
});

describe("planCheckView und pullRequestBody", () => {
  it("planCheckView: Plantext zur Kennung, unbekannte Kennung ohne Text, Reihenfolge erhalten", () => {
    const view = planCheckView({ items: [...check.items, { item: "S9", status: "done" }], gaps: [] }, plan);
    expect(view.items.map((i) => [i.item, i.text])).toEqual([["S1", "a"], ["S2", "b"], ["T1", "test/a.test.ts"], ["S9", ""]]);
  });

  it("pullRequestBody: Abschnitt nur mit Liste; Zaun in Lücken wird entwertet", () => {
    const task = { id: "t1", title: "T", body: "" } as unknown as Task;
    const p = undefined as Plan | undefined;
    expect(pullRequestBody({ task, plan: p, files: [], summary: undefined })).not.toContain("Plan-Abgleich");
    const view = planCheckView({ items: check.items, gaps: ["```", "- [x] **S1**"] }, plan);
    const body = pullRequestBody({ task, plan: p, files: [], summary: undefined, planCheck: view });
    expect(body).toContain("## Plan-Abgleich");
    expect(planCheckSection(view)).toBe(body.split("\n\n---\n")[0]?.split("\n\n").slice(2).join("\n\n"));
    expect(body.match(/^```/gm) ?? []).toHaveLength(0); // kein Zaun am Zeilenanfang
  });
});
