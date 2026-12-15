import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "./auth.js";
import { PROPOSAL_STATUSES } from "./analyzer.js";
import { notFound } from "./errors.js";
import type { Quine } from "./quine.js";

/**
 * API des Analyzer-Laufs (Entscheidung 0043, Baustein C). Lesen: Viewer; Starten, Bestätigen, Verwerfen: Mitwirkende (wie Aufgaben anlegen).
 * Den Lauf startet nur ein Mensch; der Worker meldet das Ergebnis über den Job (`complete`), nie über diese Routen. Audit-Einträge nennen
 * Art und ID, nie Inhalt.
 */

const listQuery = z.object({ status: z.enum(PROPOSAL_STATUSES).optional() });

export interface AnalyzerMountHelpers {
  annotate: (c: Context, note: { projectId?: string; target?: { type: string; id: string }; detail?: string }) => void;
}

export function mountAnalyzer(api: Hono, quine: Quine, actorOf: (c: Context) => Actor, helpers: AnalyzerMountHelpers): void {
  const { analyzer } = quine;
  api.get("/projects/:id/proposals", async (c) => {
    const id = c.req.param("id");
    if (!(await quine.storage.projects.get(id))) throw notFound("Projekt", id);
    const q = listQuery.parse(Object.fromEntries(new URL(c.req.url).searchParams));
    const proposals = await analyzer.list(id, q.status);
    const evidence = await analyzer.evidenceOf(id, proposals);
    return c.json({ enabled: analyzer.isEnabled(id), running: await analyzer.running(id), mode: "clean-room", proposals, evidence });
  });
  api.post("/projects/:id/analyze", async (c) => {
    const id = c.req.param("id");
    const started = await analyzer.start(id, actorOf(c).id);
    helpers.annotate(c, { projectId: id, target: { type: "project", id }, detail: "mode=clean-room" });
    return c.json(started, 202);
  });
  api.post("/projects/:id/proposals/:proposalId/confirm", async (c) => {
    const id = c.req.param("id");
    const proposal = await analyzer.confirm(id, c.req.param("proposalId"), actorOf(c).id);
    helpers.annotate(c, { projectId: id, target: { type: "proposal", id: proposal.id }, detail: `task=${proposal.taskId ?? ""}` });
    return c.json(proposal);
  });
  api.post("/projects/:id/proposals/:proposalId/dismiss", async (c) => {
    const id = c.req.param("id");
    const proposal = await analyzer.dismiss(id, c.req.param("proposalId"), actorOf(c).id);
    helpers.annotate(c, { projectId: id, target: { type: "proposal", id: proposal.id } });
    return c.json(proposal);
  });
}
