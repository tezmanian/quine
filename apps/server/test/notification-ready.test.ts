import { describe, expect, it, vi } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { setup, pushResult, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA = "1".repeat(40);
const green = (id: number): CheckRun => ({ id: String(id), name: `job-${id}`, status: "completed", conclusion: "success" });
const set = async (h: Harness, projectId: string, values: Record<string, unknown>) => expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, values)).status).toBe(200);

/** Aufgabe in `in-review` mit PR, grüner CI und Review ohne Befunde */
async function inReview(over: Record<string, unknown>, runs: CheckRun[] = [green(10)]) {
  const h = await setup({ scmWithMerge: true });
  const p = await h.project({ automation: "autopilot" });
  await set(h, p.id, { "review.agent": "advise", "conflicts.autoResolve": false, ...over });
  const t = await h.task(p.id, { title: "Login bauen" });
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  const r = await h.worker<{ pullRequest: { number: number } }>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(t.id, { summary: "fertig" }) });
  const pr = r.json.pullRequest.number;
  h.scm.checks![pr] = { headSha: SHA, runs };
  h.scm.mergeable ??= {};
  h.scm.mergeable[pr] = true;
  await h.quine.reviewAgent.complete({ runId: `review-${pr}`, taskId: t.id, commit: SHA, result: { findings: [] } });
  const spy = vi.spyOn(h.quine.notifications, "readyToMerge").mockResolvedValue(undefined);
  return { h, t, spy };
}

describe("Benachrichtigung „bereit zum Merge“ (Hook in AutoMerge)", () => {
  it("Auto-Merge aus, CI grün, mergebar: gemeldet", async () => {
    const { h, t, spy } = await inReview({ "merge.auto": false });
    await h.quine.pullRequests.pollOnce();
    expect(spy).toHaveBeenCalled();
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ id: t.id });
    expect(spy.mock.calls[0]?.[2]).toBe(SHA);
  });

  it("Auto-Merge aus, CI noch nicht grün: nichts", async () => {
    const { h, spy } = await inReview({ "merge.auto": false }, [{ id: "1", name: "x", status: "in_progress" }]);
    await h.quine.pullRequests.pollOnce();
    expect(spy).not.toHaveBeenCalled();
  });

  it("Auto-Merge an, aber ein Mensch muss ran (geschützte Datei): gemeldet", async () => {
    const { h, spy } = await inReview({ "merge.auto": true });
    h.scm.files = Object.fromEntries(Object.keys(h.scm.checks ?? {}).map((pr) => [pr, ["docs/decisions/0030-x.md"]]));
    await h.quine.pullRequests.pollOnce();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[2]).toBe(SHA);
  });

  it("Auto-Merge an und alles erfüllt: es wird gemergt, nicht gemeldet", async () => {
    const { h, spy } = await inReview({ "merge.auto": true, "merge.alwaysHuman": "" });
    await h.quine.pullRequests.pollOnce();
    expect(spy).not.toHaveBeenCalled();
  });
});
