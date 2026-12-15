import { describe, expect, it } from "vitest";
import { setup, type Harness } from "./helpers.js";
import { roleSetup } from "./roles-helpers.js";

const PLUGIN = "@quine/plugin-analyzer-fake";
type ErrorReply = { error: { code: string; message: string } };
type Proposal = { id: string; title: string; body: string; status: string; taskId?: string; evidenceIds: string[]; priority: number };
type Listing = { enabled: boolean; running: boolean; mode: string; proposals: Proposal[]; evidence: { id: string; kind: string; claim: string }[] };
type Claimed = NonNullable<Awaited<ReturnType<Harness["claim"]>>> & { analyzer?: { mode: string; maxProposals: number; mcpServer: { command: string; args?: string[] } } };

const ghToken = (): string => ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const analysis = {
  evidence: [
    { key: "e1", claim: "Der Export ignoriert leere Felder", confidence: 0.8, coverage: "alle Exporte", limits: "nur gelesen", text: `Beschreibung mit ${ghToken()}` },
    { key: "snip", kind: "snippet", claim: "Code", text: "x" },
  ],
  proposals: [
    { title: "Export prüfen", body: "Leere Felder prüfen", priority: 2, evidence: ["e1"] },
    { title: "Zweiter Vorschlag", body: "Mehr", evidence: [] },
    { title: "Mit Ausschnitt", evidence: ["snip"] },
  ],
};

async function enabled(h: Harness, projectId: string): Promise<void> {
  expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, { "analyzer.enabled": true, "analyzer.provider": PLUGIN })).status).toBe(200);
}
const modes = (): string[] => (globalThis as unknown as { __fakeAnalyzerModes: string[] }).__fakeAnalyzerModes;
const setupWith = (): Promise<Harness> => setup({ extraPlugins: ["analyzer-fake"] });

async function started(h: Harness): Promise<{ projectId: string; claim: Claimed }> {
  const p = await h.project();
  await enabled(h, p.id);
  expect((await h.api("POST", `/api/projects/${p.id}/analyze`)).status).toBe(202);
  const claim = (await h.claim({ kinds: ["analyze"] })) as Claimed | undefined;
  if (!claim) throw new Error("kein analyze-Job");
  return { projectId: p.id, claim };
}

describe("Analyzer-Lauf: Start", () => {
  it("Standard aus: Start wird abgelehnt, nichts wird vergeben", async () => {
    const h = await setupWith();
    const p = await h.project();
    const r = await h.api<ErrorReply>("POST", `/api/projects/${p.id}/analyze`);
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("analyzer_disabled");
    expect(await h.claim({ kinds: ["analyze"] })).toBeUndefined();
    const view = await h.api<Listing>("GET", `/api/projects/${p.id}/proposals`);
    expect(view.json).toMatchObject({ enabled: false, running: false, mode: "clean-room", proposals: [] });
  });

  it("eingeschaltet, aber ohne (geladenes) Analyzer-Plugin: 409; falsche Art von Plugin zählt nicht", async () => {
    const h = await setupWith();
    const p = await h.project();
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "analyzer.enabled": true })).status).toBe(200);
    expect((await h.api<ErrorReply>("POST", `/api/projects/${p.id}/analyze`)).json.error.code).toBe("analyzer_unavailable");
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "analyzer.provider": "@quine/plugin-scm-fake" });
    expect((await h.api<ErrorReply>("POST", `/api/projects/${p.id}/analyze`)).status).toBe(409);
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "analyzer.provider": "gibt-es-nicht" });
    expect((await h.api<ErrorReply>("POST", `/api/projects/${p.id}/analyze`)).status).toBe(409);
    expect((await h.api("POST", "/api/projects/00000000-0000-7000-8000-000000000009/analyze")).status).toBe(404);
  });

  it("nie automatisch: ohne Start gibt es auch bei eingeschalteter Analyse keinen Job", async () => {
    const h = await setupWith();
    const p = await h.project();
    await enabled(h, p.id);
    expect(await h.claim({ kinds: ["analyze"] })).toBeUndefined();
    expect(await h.claim()).toBeUndefined();
  });

  it("zweiter Start während eines Laufs: 409", async () => {
    const h = await setupWith();
    const { projectId } = await started(h);
    expect((await h.api<ErrorReply>("POST", `/api/projects/${projectId}/analyze`)).json.error.code).toBe("analysis_running");
    expect((await h.api<Listing>("GET", `/api/projects/${projectId}/proposals`)).json.running).toBe(true);
  });
});

describe("Analyzer-Lauf: Claim und Ergebnis", () => {
  it("Claim nennt Phase analyze, nur Modus clean-room und den MCP-Server des Plugins", async () => {
    const h = await setupWith();
    const { claim } = await started(h);
    expect(claim.run.phase).toBe("analyze");
    expect(claim.analyzer).toEqual({ mode: "clean-room", maxProposals: 10, mcpServer: { command: "analyzer-fake-mcp", args: ["--mode", "clean-room"] } });
    expect(new Set(modes())).toEqual(new Set(["clean-room"]));
    // die System-Aufgabe erscheint nicht in der Liste
    expect((await h.api<unknown[]>("GET", "/api/tasks")).json).toEqual([]);
  });

  it("complete legt Nachweise und proposed-Vorschläge an, aber nie Aufgaben; Snippets werden abgelehnt, Secrets geschwärzt", async () => {
    const h = await setupWith();
    const { projectId, claim } = await started(h);
    const done = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { summary: "fertig", analysis } });
    expect(done.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect((await h.api<unknown[]>("GET", "/api/tasks")).json).toEqual([]);
    const view = (await h.api<Listing>("GET", `/api/projects/${projectId}/proposals`)).json;
    expect(view.running).toBe(false);
    expect(view.proposals.map((p) => [p.title, p.status]).sort()).toEqual([["Export prüfen", "proposed"], ["Zweiter Vorschlag", "proposed"]]);
    expect(view.evidence).toHaveLength(1);
    expect(view.evidence[0]).toMatchObject({ kind: "note", claim: "Der Export ignoriert leere Felder" });
    expect(JSON.stringify(view)).not.toContain(ghToken());
    const stored = (await h.api<{ id: string }[]>("GET", `/api/projects/${projectId}/evidence`)).json;
    expect(stored).toHaveLength(1);
    const filtered = (await h.api<Proposal[]>("GET", `/api/projects/${projectId}/proposals?status=confirmed`)).json;
    expect((filtered as unknown as Listing).proposals).toEqual([]);
    expect((await h.api<ErrorReply>("GET", `/api/projects/${projectId}/proposals?status=x`)).status).toBe(400);
    // Lauf ist beendet, die System-Aufgabe unverändert; ein neuer Start ist möglich
    expect((await h.getRun(claim.run.id)).status).toBe("succeeded");
    expect((await h.api("POST", `/api/projects/${projectId}/analyze`)).status).toBe(202);
  });

  it("ohne Ergebnis (kein analysis): Lauf gelingt, es entsteht nichts", async () => {
    const h = await setupWith();
    const { projectId, claim } = await started(h);
    expect((await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { summary: "leer" } })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect((await h.api<Listing>("GET", `/api/projects/${projectId}/proposals`)).json).toMatchObject({ proposals: [], running: false });
  });

  it("Fehlschlag des Jobs gibt den Start frei und legt nichts an", async () => {
    const h = await setupWith();
    const { projectId, claim } = await started(h);
    expect((await h.worker(`/jobs/${claim.job.id}/fail`, { lockToken: claim.job.lockToken, error: "kaputt", retry: false })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect((await h.api<Listing>("GET", `/api/projects/${projectId}/proposals`)).json).toMatchObject({ proposals: [], running: false });
    expect((await h.api("POST", `/api/projects/${projectId}/analyze`)).status).toBe(202);
  });

  it("wird die Einstellung vor dem Claim ausgeschaltet, wird der Job verworfen", async () => {
    const h = await setupWith();
    const p = await h.project();
    await enabled(h, p.id);
    await h.api("POST", `/api/projects/${p.id}/analyze`);
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "analyzer.enabled": false });
    expect(await h.claim({ kinds: ["analyze"] })).toBeUndefined();
    expect((await h.api<Listing>("GET", `/api/projects/${p.id}/proposals`)).json.running).toBe(false);
  });
});

describe("Analyzer-Lauf: Bestätigen und Verwerfen", () => {
  async function withProposals(): Promise<{ h: Harness; projectId: string; proposals: Proposal[] }> {
    const h = await setupWith();
    const { projectId, claim } = await started(h);
    await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { analysis } });
    await new Promise((r) => setTimeout(r, 50));
    const proposals = (await h.api<Listing>("GET", `/api/projects/${projectId}/proposals`)).json.proposals;
    return { h, projectId, proposals };
  }

  it("confirm legt genau eine Aufgabe an (auch bei Wiederholung), Nachweise stehen im Text", async () => {
    const { h, projectId, proposals } = await withProposals();
    const first = proposals.find((p) => p.title === "Export prüfen") as Proposal;
    const a = await h.api<Proposal>("POST", `/api/projects/${projectId}/proposals/${first.id}/confirm`);
    const b = await h.api<Proposal>("POST", `/api/projects/${projectId}/proposals/${first.id}/confirm`);
    expect(a.status).toBe(200);
    expect(b.json.taskId).toBe(a.json.taskId);
    const tasks = (await h.api<{ id: string; title: string; body: string; status: string; priority: number }[]>("GET", "/api/tasks")).json;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: a.json.taskId, title: "Export prüfen", priority: 2 });
    expect(tasks[0]?.body).toContain(`[E:${first.evidenceIds[0]?.slice(0, 8)}]`);
    expect((await h.api<Listing>("GET", `/api/projects/${projectId}/proposals?status=confirmed`)).json.proposals).toHaveLength(1);
    expect((await h.api<ErrorReply>("POST", `/api/projects/${projectId}/proposals/${first.id}/dismiss`)).status).toBe(409);
  });

  it("dismiss verwirft ohne Aufgabe; danach ist confirm gesperrt; fremde IDs sind 404", async () => {
    const { h, projectId, proposals } = await withProposals();
    const second = proposals.find((p) => p.title === "Zweiter Vorschlag") as Proposal;
    expect((await h.api<Proposal>("POST", `/api/projects/${projectId}/proposals/${second.id}/dismiss`)).json.status).toBe("dismissed");
    expect((await h.api<ErrorReply>("POST", `/api/projects/${projectId}/proposals/${second.id}/confirm`)).status).toBe(409);
    expect((await h.api<unknown[]>("GET", "/api/tasks")).json).toEqual([]);
    expect((await h.api("POST", `/api/projects/${projectId}/proposals/gibt-es-nicht/confirm`)).status).toBe(404);
    const other = await h.project({ name: "Anderes" });
    expect((await h.api("POST", `/api/projects/${other.id}/proposals/${second.id}/confirm`)).status).toBe(404);
  });

  it("Audit nennt Art und ID, nie Inhalt", async () => {
    const { h, projectId, proposals } = await withProposals();
    const first = proposals[0] as Proposal;
    await h.api("POST", `/api/projects/${projectId}/proposals/${first.id}/confirm`);
    const second = proposals[1] as Proposal;
    await h.api("POST", `/api/projects/${projectId}/proposals/${second.id}/dismiss`);
    const audit = JSON.stringify((await h.api<{ entries: unknown[] }>("GET", "/api/audit?limit=100")).json);
    for (const action of ["analyzer.start", "analyzer.result", "analyzer.confirm", "analyzer.dismiss"]) expect(audit).toContain(action);
    expect(audit).toContain(first.id);
    expect(audit).not.toContain("Export prüfen");
    expect(audit).not.toContain("Der Export ignoriert");
  });
});

describe("Analyzer-Lauf: Rollen", () => {
  it("viewer liest nur; member startet, bestätigt und verwirft; ohne Zugang 404", async () => {
    const r = await roleSetup({ extraPlugins: ["analyzer-fake"] });
    const p = await r.h.project();
    await enabled(r.h, p.id);
    expect((await r.as.viewer("GET", `/api/projects/${p.id}/proposals`)).status).toBe(200);
    expect((await r.as.viewer("POST", `/api/projects/${p.id}/analyze`)).status).toBe(403);
    expect((await r.as.viewer("POST", `/api/projects/${p.id}/proposals/x/confirm`)).status).toBe(403);
    expect((await r.as.viewer("POST", `/api/projects/${p.id}/proposals/x/dismiss`)).status).toBe(403);
    expect((await r.as.member("POST", `/api/projects/${p.id}/analyze`)).status).toBe(202);
    expect((await r.as.member("POST", `/api/projects/${p.id}/proposals/x/confirm`)).status).toBe(404);
    expect((await r.as.admin("PUT", `/api/projects/${p.id}/members/${r.ids.member}`, { role: "none" })).status).toBe(200);
    expect((await r.as.member("GET", `/api/projects/${p.id}/proposals`)).status).toBe(404);
  });

  it("kodierte Pfad-ID auf ein Projekt mit Rolle none umgeht die Rollenprüfung nicht", async () => {
    const r = await roleSetup({ extraPlugins: ["analyzer-fake"] });
    const p = await r.h.project();
    expect((await r.as.admin("PUT", `/api/projects/${p.id}/members/${r.ids.member}`, { role: "none" })).status).toBe(200);
    const evil = `x%2F..%2F${p.id}`;
    for (const action of ["confirm", "dismiss"]) {
      expect((await r.as.member("POST", `/api/projects/${evil}/proposals/v/${action}`)).status).toBe(404);
      expect((await r.as.member("POST", `/api/projects/${p.id}/proposals/v/${action}`)).status).toBe(404);
    }
    expect((await r.as.member("POST", `/api/projects/${evil}/analyze`)).status).toBe(404);
  });
});
