import { describe, expect, it, vi } from "vitest";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const plan = (summary: string, extra: Record<string, unknown> = {}) => ({ plan: { summary, steps: ["a"], files: ["src/a.ts"], tests: ["test/a.test.ts"], risks: ["x"], ...extra } });

async function complete(h: Harness, result: unknown) {
  const claim = await h.claim({ kinds: ["plan"] });
  if (!claim) throw new Error("kein Plan-Job");
  await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result });
  return claim;
}

describe("Ticket-Typ im WorkerService", () => {
  it("ein Planer: afterPlan nach dem ersten Plan (vor der Freigabe) mit kind und kindReason", async () => {
    const h = await setup();
    const spy = vi.spyOn(h.quine.ticketKinds, "afterPlan").mockResolvedValue(undefined);
    const p = await h.project({ automation: "semi-auto" });
    const t = await h.task(p.id);
    await complete(h, plan("Plan", { kind: "bug", kindReason: "Fehler" }));
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ id: t.id });
    expect(spy.mock.calls[0]?.[1]).toEqual({ kind: "bug", kindReason: "Fehler" });
    // kind gehört nicht zum gespeicherten Plan
    expect(Object.keys((await h.quine.storage.plans.list({ taskId: t.id }))[0] ?? {})).not.toContain("kind");
  });

  it("Planer-Varianten: der erste Vorschlag aller Varianten gilt, nicht der der letzten", async () => {
    const h = await setup();
    const spy = vi.spyOn(h.quine.ticketKinds, "afterPlan").mockResolvedValue(undefined);
    const p = await h.project({ automation: "semi-auto" });
    const put = await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner-a", role: "planner", focus: "A" }, { id: "planner-b", role: "planner", focus: "B" }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }] });
    expect(put.status).toBe(200);
    const t = await h.task(p.id);
    await complete(h, plan("A", { kind: "feature", kindReason: "neu" }));
    expect(spy).not.toHaveBeenCalled();
    await complete(h, plan("B", { kind: "bug" }));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ id: t.id });
    expect(spy.mock.calls[0]?.[1]).toEqual({ kind: "feature", kindReason: "neu" });
  });
});
