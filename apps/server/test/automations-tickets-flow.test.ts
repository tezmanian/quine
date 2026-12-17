import { describe, expect, it, vi } from "vitest";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const TRACKER = "@quine/plugin-tracker-fake";
const REPO = "https://example.test/acme/widgets";
const auditEntries = async (h: Harness, action: string) => (await h.quine.audit.list({ action }, { limit: 50 })).entries;

/** Bericht im Format npm-audit (älteres Format von pnpm) */
const report = (...items: [string, string, string][]): string =>
  JSON.stringify({ advisories: Object.fromEntries(items.map(([ghsa, severity, pkg], i) => [String(i), { id: i, module_name: pkg, severity, title: `Problem in ${pkg}`, github_advisory_id: ghsa, patched_versions: ">=2.0.0", findings: [{ version: "1.0.0", paths: ["a>b"] }] }])), metadata: {} });

async function until<T>(fn: () => Promise<T | undefined>, tries = 400): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Zeitüberschreitung");
}

async function prepare(h: Harness, settings: Record<string, unknown>) {
  const p = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
  const patched = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "automations.enabled": true, ...settings });
  expect(patched.status).toBe(200);
  const created = await h.api<{ id: string }>("POST", `/api/projects/${p.id}/automations`, { name: "Audit", type: "audit", trigger: { kind: "schedule", every: "daily" }, command: "pnpm audit --json", format: "npm-audit", enabled: true });
  expect(created.status).toBe(201);
  return { projectId: p.id, id: created.json.id };
}

async function runOnce(h: Harness, projectId: string, id: string, output: string, extra: Record<string, unknown> = {}) {
  const before = (await h.api<{ runs: unknown[] }>("GET", `/api/projects/${projectId}/automations/${id}/runs`)).json.runs.length;
  expect((await h.api("POST", `/api/projects/${projectId}/automations/${id}/run`)).status).toBe(202);
  const claim = await until(async () => (await h.claim({ kinds: ["automation"] })) ?? undefined);
  const reply = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { summary: "fertig", automation: { output, exitCode: 1, durationMs: 10, hints: [], truncated: false, ...extra } } });
  expect(reply.status).toBe(200);
  return until(async () => {
    const runs = (await h.api<{ runs: Record<string, unknown>[] }>("GET", `/api/projects/${projectId}/automations/${id}/runs`)).json.runs;
    return runs.length > before ? runs[0] : undefined;
  });
}

describe("Automatisierung audit: Tickets über die Verdrahtung (Server, Registry, Hülle des Trackers)", () => {
  it("Standard aus: der Lauf protokolliert die Befunde und legt kein Ticket an; die Einstellungen haben die Standardwerte", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const { projectId, id } = await prepare(h, {});
    const entries = (await h.api<{ settings: { key: string; value: unknown }[] }>("GET", `/api/projects/${projectId}/settings`)).json.settings;
    const value = (key: string): unknown => entries.find((e) => e.key === key)?.value;
    expect(value("automations.audit.createTickets")).toBe(false);
    expect(value("automations.audit.minSeverity")).toBe("high");
    expect(value("automations.audit.maxNewTickets")).toBe(5);
    expect(value("automations.audit.grouping")).toBe("finding");
    expect(value("automations.audit.labels")).toBe("");
    expect(value("automations.audit.milestone")).toBe("");
    expect(value("automations.audit.quineLabel")).toBe(false);
    const run = await runOnce(h, projectId, id, report(["GHSA-1111-2222-3333", "critical", "lodash"]));
    expect(run).toMatchObject({ status: "ok", findingCounts: { total: 1 }, ticketsCreated: 0 });
    expect(Array.isArray(run.findings)).toBe(true); // Liste, wie AutomationRunView der Web-UI
    expect(h.tracker.created ?? []).toEqual([]);
  });

  it("mit createTickets: ein Ticket je Befund (ohne quine), Audit ticket.create, zweiter Lauf legt nichts doppelt an", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const { projectId, id } = await prepare(h, { "automations.audit.createTickets": true, "automations.audit.labels": "security, deps" });
    const out = report(["GHSA-1111-2222-3333", "critical", "lodash"], ["GHSA-4444-5555-6666", "low", "left-pad"]);
    const first = await runOnce(h, projectId, id, out);
    expect(first).toMatchObject({ status: "ok", ticketsCreated: 1, skipped: { belowMin: 1, overCap: 0 } });
    const created = h.tracker.created ?? [];
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toBe("lodash: GHSA-1111-2222-3333 (critical)");
    expect(created[0]?.labels).toEqual(["security", "deps"]);
    expect(created[0]?.body).toContain("quine:audit auto=");
    expect((await auditEntries(h, "ticket.create")).length).toBe(1);
    const tickets = await until(async () => ((await auditEntries(h, "automation.tickets")).length > 0 ? true : undefined));
    expect(tickets).toBe(true);
    const second = await runOnce(h, projectId, id, out);
    expect(second).toMatchObject({ status: "ok", ticketsCreated: 0 });
    expect(h.tracker.created ?? []).toHaveLength(1);
  });

  it("das Label quine nur mit automations.audit.quineLabel", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const { projectId, id } = await prepare(h, { "automations.audit.createTickets": true, "automations.audit.quineLabel": true });
    await runOnce(h, projectId, id, report(["GHSA-1111-2222-3333", "high", "lodash"]));
    expect(h.tracker.created?.[0]?.labels).toContain("quine");
  });

  it("Labels mit quine: lehnt die Einstellung ab (400)", async () => {
    const h = await setup({ trackerWithExtensions: true });
    const p = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "automations.audit.labels": "security, quine:vorschlag" })).status).toBe(400);
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "automations.audit.maxNewTickets": 0 })).status).toBe(400);
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "automations.audit.minSeverity": "extrem" })).status).toBe(400);
  });

  it.each([
    ["kaputtes JSON", "kein JSON", {}],
    ["abgeschnittene Ausgabe", "{\"advisories\":{}}", { truncated: true }],
  ])("%s: Fehler, keine Tickets, kein Kommentar „nicht mehr gefunden“", async (_name, output, extra) => {
    const h = await setup({ trackerWithExtensions: true });
    const { projectId, id } = await prepare(h, { "automations.audit.createTickets": true });
    const run = await runOnce(h, projectId, id, output, extra);
    expect(run).toMatchObject({ status: "error" });
    expect(h.tracker.created ?? []).toEqual([]);
    expect(Object.values(h.tracker.comments ?? {}).flat().map((c) => c.body).join("\n")).not.toContain("Nicht mehr gefunden");
    expect(await auditEntries(h, "automation.tickets")).toEqual([]);
  });
});
