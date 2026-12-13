import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { TOKEN, pushResult, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA = (c: string): string => c.repeat(40);
const green = (id: number): CheckRun => ({ id: String(id), name: `job-${id}`, status: "completed", conclusion: "success", url: `https://ci.example/${id}` });
const poll = (h: Harness) => h.quine.pullRequests.pollOnce();
const comments = (h: Harness) => h.scm.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"]));
const merges = (h: Harness) => h.scm.calls.filter((c) => c["method"] === "mergePullRequest");
const set = async (h: Harness, projectId: string, values: Record<string, unknown>) => {
  expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, values)).status).toBe(200);
};
/** Scorecard eines Jobs melden; `lock: null` lässt den Header weg */
const report = (h: Harness, jobId: string, body: unknown, lock: string | null) =>
  h.request<{ accepted: number }>("POST", `/worker/jobs/${jobId}/scorecard`, body, { authorization: `Bearer ${TOKEN}`, ...(lock === null ? {} : { "x-quine-lock-token": lock }) });
const lint = (n: number) => ({ id: "lint", state: "ok", value: n });

/** Build-Job abarbeiten; `checks` (falls gegeben) gehen vor `complete` als Scorecard an den Server. */
async function build(h: Harness, p: { id: string }, head: string, title: string, checks?: unknown[], token?: string | null) {
  const t = await h.task(p.id, { title });
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  let scorecard;
  if (checks) scorecard = await report(h, claim.job.id, { headSha: head, checks }, token === undefined ? claim.job.lockToken ?? null : token);
  const r = await h.worker<{ pullRequest: { number: number } }>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(t.id, { summary: "fertig" }) });
  if (r.status !== 200) throw new Error(`complete: ${r.status}`);
  const pr = r.json.pullRequest.number;
  h.scm.checks![pr] = { headSha: head, runs: [green(pr * 10)] };
  h.scm.mergeable ??= {};
  h.scm.mergeable[pr] = true;
  await h.quine.reviewAgent.complete({ runId: `review-${pr}`, taskId: t.id, commit: head, result: { findings: [] } });
  return { t, pr, scorecard };
}

async function ready(values: Record<string, unknown> = {}) {
  const h = await setup({ scmWithMerge: true });
  const p = await h.project({ automation: "autopilot" });
  await set(h, p.id, { "merge.auto": true, "review.agent": "advise", "conflicts.autoResolve": false, ...values });
  return { h, p };
}

describe("Scorecard: Worker-Route", () => {
  it("aus (Standard): 200 mit accepted 0, keine Datei, kein Feld in der Aufgabe", async () => {
    const { h, p } = await ready();
    const { t, scorecard } = await build(h, p, SHA("1"), "A", [lint(3)]);
    expect(scorecard?.status).toBe(200);
    expect(scorecard?.json).toEqual({ accepted: 0 });
    expect(existsSync(join(h.dataDir, "quality.json"))).toBe(false);
    const view = await h.api("GET", `/api/tasks/${t.id}`);
    expect((view.json as { quality?: unknown }).quality).toBeUndefined();
  });

  it("falscher Sperr-Token und fehlender Header werden abgelehnt, ein ungültiger Body ebenfalls", async () => {
    const { h, p } = await ready({ "quality.scorecard": true });
    const t = await h.task(p.id, { title: "B" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein Build-Job");
    expect((await report(h, claim.job.id, { headSha: SHA("1"), checks: [] }, "falsch")).status).toBe(409);
    expect((await report(h, claim.job.id, { headSha: SHA("1"), checks: [] }, null)).status).toBe(400);
    expect((await report(h, claim.job.id, { headSha: "kein sha!", checks: [] }, claim.job.lockToken ?? null)).status).toBe(400);
    expect((await report(h, claim.job.id, { checks: "x" }, claim.job.lockToken ?? null)).status).toBe(400);
  });

  it("unbekannte Prüfungen werden ausgelassen, bekannte gespeichert (alte und neue Worker)", async () => {
    const { h, p } = await ready({ "quality.scorecard": true });
    const { scorecard } = await build(h, p, SHA("1"), "C", [lint(2), { id: "zukunft", state: "ok" }]);
    expect(scorecard?.json).toEqual({ accepted: 1 });
    const file = JSON.parse(readFileSync(join(h.dataDir, "quality.json"), "utf8")) as { results: Record<string, unknown> };
    expect(Object.keys(file.results)).toHaveLength(1);
  });
});

describe("Scorecard: Merge-Sperre, Kommentar, Rechte", () => {
  it("Stufe block rot ⇒ quality-block und kein Merge; Kommentar genau einmal je Kopf", async () => {
    const { h, p } = await ready({ "quality.scorecard": true, "quality.lint.level": "block" });
    // erster PR gemergt (kein Basiswert, Prüfung übersprungen) bucht die Basis 5 Warnungen
    const a = await build(h, p, SHA("1"), "Erste", [lint(5)]);
    await poll(h);
    expect(merges(h)).toHaveLength(1);
    expect((await h.quine.autoMerge.blockerOf(a.t.id))).toBeUndefined();
    // zweiter PR: mehr Warnungen als main
    const b = await build(h, p, SHA("2"), "Zweite", [lint(9)]);
    await poll(h);
    await poll(h);
    expect(merges(h)).toHaveLength(1);
    expect((await h.quine.autoMerge.blockerOf(b.t.id))?.code).toBe("quality-block");
    const view = (await h.api("GET", `/api/tasks/${b.t.id}`)).json as { quality?: { checks: { status: string; value: number; previous: number }[] } };
    expect(view.quality?.checks[0]).toMatchObject({ status: "red", value: 9, previous: 5 });
    const mine = comments(h).filter((c) => c.includes(`quine:quality task=${b.t.id}`));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain("5 → 9");
  });

  it("Stufe warn rot blockiert nicht", async () => {
    const { h, p } = await ready({ "quality.scorecard": true, "quality.lint.level": "warn" });
    await build(h, p, SHA("1"), "Erste", [lint(5)]);
    await poll(h);
    const b = await build(h, p, SHA("2"), "Zweite", [lint(9)]);
    await poll(h);
    // Rot, aber nur warn: Der Grund ist nie die Scorecard (hier hält der laufende erste Merge auf, `other-merge`)
    const code = (await h.quine.autoMerge.blockerOf(b.t.id))?.code;
    expect(code).toBe("other-merge");
    const view = (await h.api("GET", `/api/tasks/${b.t.id}`)).json as { quality?: { checks: { status: string }[] } };
    expect(view.quality?.checks[0]?.status).toBe("red");
  });

  it("Ergebnis fehlt ⇒ quality-missing (Messung läuft noch)", async () => {
    const { h, p } = await ready({ "quality.scorecard": true });
    const a = await build(h, p, SHA("1"), "Ohne Messung");
    await poll(h);
    expect(merges(h)).toHaveLength(0);
    expect((await h.quine.autoMerge.blockerOf(a.t.id))?.code).toBe("quality-missing");
  });

  it("Einstellung aus ⇒ kein Zugriff auf den Speicher, Merge geht durch", async () => {
    const { h, p } = await ready();
    await build(h, p, SHA("1"), "Normal");
    await poll(h);
    expect(merges(h)).toHaveLength(1);
    expect(existsSync(join(h.dataDir, "quality.json"))).toBe(false);
  });

  it("GET /api/projects/:id/quality: aus = enabled false; an = Verlauf", async () => {
    const { h, p } = await ready();
    const off = await h.api("GET", `/api/projects/${p.id}/quality`);
    expect(off.status).toBe(200);
    expect(off.json).toMatchObject({ enabled: false, days: [] });
    await set(h, p.id, { "quality.scorecard": true });
    await build(h, p, SHA("1"), "Messung", [lint(1), { id: "docs", state: "ok", value: 1, items: ["apps/web"] }]);
    const on = (await h.api("GET", `/api/projects/${p.id}/quality`)).json as { enabled: boolean; days: { health: number }[]; current?: number };
    expect(on.enabled).toBe(true);
    expect(on.days).toHaveLength(1);
    expect(on.current).toBe(100);
    expect((await h.api("GET", "/api/projects/gibt-es-nicht/quality")).status).toBe(404);
  });
});
