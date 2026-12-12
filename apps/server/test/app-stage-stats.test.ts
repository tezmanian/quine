import { describe, expect, it } from "vitest";
import { setup } from "./helpers.js";

type Stats = { projectId: string; days: number; stages: { stage: string; count: number; succeeded: number; successRate: number | null; costUsd: number | null }[] };
type Err = { error: { code: string } };

describe("GET /projects/:id/stage-stats", () => {
  it("404 für unbekanntes Projekt, 400 für ungültiges days", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("GET", "/api/projects/gibt-es-nicht/stage-stats")).status).toBe(404);
    for (const days of ["0", "91", "abc", "1.5"]) {
      const r = await h.api<Err>("GET", `/api/projects/${p.id}/stage-stats?days=${days}`);
      expect(r.status, days).toBe(400);
    }
  });

  it("Standard 30 Tage, alle Stufen auch ohne Läufe", async () => {
    const h = await setup();
    const p = await h.project();
    const r = await h.api<Stats>("GET", `/api/projects/${p.id}/stage-stats`);
    expect(r.status).toBe(200);
    expect(r.json.days).toBe(30);
    expect(r.json.projectId).toBe(p.id);
    expect(r.json.stages).toHaveLength(7);
    expect(r.json.stages.every((s) => s.count === 0)).toBe(true);
  });

  it("zählt nur Läufe des eigenen Projekts, mit Kosten", async () => {
    const h = await setup();
    const p1 = await h.project();
    const p2 = await h.project({ name: "zwei" });
    const t1 = await h.task(p1.id);
    const t2 = await h.task(p2.id);
    const first = await h.planned(t1.id);
    await h.sendEvents(first.claim, { events: [{ type: "usage", costUsd: 0.5, tokens: 100 }] });
    await h.planned(t2.id);
    const r = await h.api<Stats>("GET", `/api/projects/${p1.id}/stage-stats?days=7`);
    expect(r.json.days).toBe(7);
    const total = r.json.stages.reduce((n, s) => n + s.count, 0);
    expect(total).toBeGreaterThanOrEqual(1);
    const other = await h.api<Stats>("GET", `/api/projects/${p2.id}/stage-stats?days=7`);
    expect(other.json.stages.reduce((n, s) => n + s.count, 0)).toBe(total);
    expect(other.json.stages.every((s) => s.costUsd === null)).toBe(true);
  });
});
