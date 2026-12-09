import { describe, expect, it } from "vitest";
import type { Project } from "@quine/plugin-sdk";
import { pushResult, setup, type Harness } from "./helpers.js";

const setPaused = (h: Harness, projectId: string, paused: boolean | null) => h.api("PATCH", `/api/projects/${projectId}/settings`, { "project.paused": paused });
const trackerProject = (h: Harness, over: Record<string, unknown> = {}): Promise<Project> =>
  h.project({ repoUrl: "https://example.test/acme/widgets", trackerPlugin: "@quine/plugin-tracker-fake", ...over });

describe("Projekt pausieren (project.paused)", () => {
  it("pausiertes Projekt bekommt keinen Job, andere Projekte schon; nach dem Fortsetzen startet der wartende Job", async () => {
    const h = await setup();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    await h.task(a.id, { title: "a1", priority: 0 });
    await h.task(b.id, { title: "b1", priority: 5 });
    expect((await setPaused(h, a.id, true)).status).toBe(200);

    expect((await h.claim())?.task.title).toBe("b1");
    expect(await h.claim()).toBeUndefined();

    await setPaused(h, a.id, false);
    expect((await h.claim())?.task.title).toBe("a1");
  });

  it("bereits eingestellter, fälliger Job wird zurückgestellt, ohne Versuch und ohne den Lauf anzutasten, und danach vergeben", async () => {
    const h = await setup({ config: { resumeDelayMs: 30 } });
    const p = await h.project();
    const t = await h.task(p.id, { title: "wartet" });
    const first = await h.claim();
    expect(first?.task.id).toBe(t.id);
    // Job zurück in die Warteschlange (wie nach abgelaufener Sperre), dann pausieren.
    await h.worker(`/jobs/${first?.job.id}/fail`, { lockToken: first?.job.lockToken, error: "kaputt" });
    await setPaused(h, p.id, true);
    await new Promise((r) => setTimeout(r, 400));
    expect(await h.claim()).toBeUndefined();
    expect((await h.getRun(first?.run.id as string)).status).not.toBe("cancelled");
    expect((await h.getTask(t.id)).status).toBe("planning");

    await setPaused(h, p.id, false);
    await new Promise((r) => setTimeout(r, 100));
    const again = await h.claim();
    expect(again?.task.id).toBe(t.id);
    expect(again?.job.attempts).toBeLessThanOrEqual(2);
  });

  it("ein laufender Job läuft zu Ende (Heartbeat und Abschluss)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    await setPaused(h, p.id, true);
    const hb = await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken });
    expect(hb.status).toBe(200);
    const done = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "Plan" } } });
    expect(done.status).toBe(200);
    expect((await h.getRun(claim?.run.id as string)).status).toBe("succeeded");
    // Der Build ist angesetzt, startet aber erst nach dem Fortsetzen.
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(await h.claim()).toBeUndefined();
    await setPaused(h, p.id, false);
    expect((await h.claim())?.task.id).toBe(t.id);
  });

  it("Ticket-Annahme läuft weiter: neue Tickets werden Aufgaben, warten aber", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    await setPaused(h, p.id, true);
    h.tracker.issues.push({
      project: "acme/widgets",
      externalId: "acme/widgets#1",
      url: "https://example.test/acme/widgets/issues/1",
      title: "Neu",
      body: "Text",
      labels: ["quine"],
      updatedAt: "2026-12-01T10:00:00.000Z",
    });
    await h.quine.intake.pollOnce();
    const tasks = await h.quine.storage.tasks.list({ projectId: p.id });
    expect(tasks).toHaveLength(1);
    expect(await h.claim()).toBeUndefined();
    await setPaused(h, p.id, false);
    expect((await h.claim())?.task.id).toBe(tasks[0]?.id);
  });

  it("PR-Abfrage läuft weiter: Merge → done", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(t.id) });
    await setPaused(h, p.id, true);
    h.scm.prStates[1] = "merged";
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(t.id)).status).toBe("done");
  });
});
