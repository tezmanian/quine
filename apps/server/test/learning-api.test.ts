import { describe, expect, it, vi } from "vitest";
import { learningOverviewSchema } from "../src/learning.js";
import { setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

describe("GET /api/projects/:id/learning", () => {
  it("unbekanntes Projekt: 404", async () => {
    const h = await setup();
    const r = await h.api("GET", "/api/projects/gibt-es-nicht/learning");
    expect(r.status).toBe(404);
  });

  it("ohne Regeln: leere Liste, Modus und Schwelle", async () => {
    const h = await setup();
    const p = await h.project();
    const r = await h.api<unknown>("GET", `/api/projects/${p.id}/learning`);
    expect(r.status).toBe(200);
    const body = learningOverviewSchema.parse(r.json);
    expect(body).toMatchObject({ projectId: p.id, rules: [], removeAfterDays: 90 });
  });

  it("liefert die gemessenen Regeln mit Treffern davor und danach", async () => {
    const h = await setup();
    const p = await h.project();
    for (let i = 0; i < 3; i++) await h.quine.learningEvents.record(p.id, { source: "rejection", text: `Ablehnung ${i}` });
    await h.quine.learning.completeAnalysis({
      projectId: p.id,
      toSeq: 3,
      result: { rules: [], active: [{ id: "tests-ergaenzen", since: "2020-01-01", evidence: ["E1", "E2"], roles: ["implementer"] }], matches: [{ event: "E3", rule: "tests-ergaenzen" }] },
    });
    const r = await h.api<unknown>("GET", `/api/projects/${p.id}/learning`);
    const body = learningOverviewSchema.parse(r.json);
    expect(body.rules).toHaveLength(1);
    expect(body.rules[0]).toMatchObject({ id: "tests-ergaenzen", since: "2020-01-01", evidence: 2, hits: { before: 2, after: 1 }, removeSuggested: false });
    expect(body.rules[0]?.ageDays).toBeGreaterThan(90);
  });

  it("Rechte: ein viewer darf lesen (Eintrag in der Rollenzuordnung, siehe roles.test.ts)", async () => {
    const { ROUTE_ACCESS } = await import("../src/roles.js");
    expect(ROUTE_ACCESS["GET /api/projects/:id/learning"]).toBe("viewer");
  });
});

describe("Ergebnis des Lernlaufs über die Worker-Schnittstelle", () => {
  it("nimmt active, matches und remove an; unbekannte Felder bleiben verboten", async () => {
    const { completeResultSchema } = await import("../src/worker-service.js");
    expect(completeResultSchema.safeParse({ learning: { rules: [], active: [], matches: [], remove: [] } }).success).toBe(true);
    expect(completeResultSchema.safeParse({ learning: { rules: [], active: new Array(201).fill({}) } }).success).toBe(false);
    expect(completeResultSchema.safeParse({ learning: { rules: [], sonstiges: 1 } }).success).toBe(false);
  });
});
