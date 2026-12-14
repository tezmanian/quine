import type { Context, Hono } from "hono";
import { z } from "zod";
import { SYSTEM_AUDIT_ACTOR } from "./audit-log.js";
import type { Actor } from "./auth.js";
import { ApiError, notFound } from "./errors.js";
import { EVIDENCE_KINDS } from "./evidence-payload.js";
import { evidenceInputSchema, EVIDENCE_LIST_MAX, safeName } from "./evidence-store.js";
import type { Quine } from "./quine.js";

/**
 * API der Nachweise (Entscheidung 0043, Baustein A). Web: lesen, Notizen von Menschen anlegen, löschen (Löschmarker). Worker: alle
 * Arten über den Job (Projekt aus dem Job, nie aus dem Body). Dateien gibt es nur als Download. Audit-Einträge nennen Art und ID,
 * nie Inhalt.
 */

const listQuery = z.object({ kind: z.enum(EVIDENCE_KINDS).optional(), limit: z.coerce.number().int().min(1).max(EVIDENCE_LIST_MAX).optional() });

export interface EvidenceMountHelpers {
  readBody: <S extends z.ZodTypeAny>(c: Context, schema: S) => Promise<z.infer<S>>;
  readRaw: (c: Context, max: number, makeTooLarge?: () => ApiError) => Promise<Uint8Array>;
  annotate: (c: Context, note: { projectId?: string; target?: { type: string; id: string }; detail?: string }) => void;
}

export function mountEvidence(api: Hono, quine: Quine, actorOf: (c: Context) => Actor, helpers: Pick<EvidenceMountHelpers, "readBody" | "annotate">): void {
  const { evidence } = quine;
  api.get("/projects/:id/evidence", async (c) => {
    const id = c.req.param("id");
    if (!(await quine.storage.projects.get(id))) throw notFound("Projekt", id);
    const q = listQuery.parse(Object.fromEntries(new URL(c.req.url).searchParams));
    return c.json(await evidence.list(id, { ...(q.kind ? { kind: q.kind } : {}), ...(q.limit ? { limit: q.limit } : {}) }));
  });
  api.get("/evidence/:id", async (c) => c.json(await evidence.require(c.req.param("id"))));
  // Dateien nur als Download, nie inline (auch kein PNG): attachment, octet-stream, nosniff, CSP sandbox
  api.get("/evidence/:id/file", async (c) => {
    const file = await evidence.readFile(c.req.param("id"));
    if (!file) throw notFound("Datei des Nachweises", c.req.param("id"));
    const ascii = file.name.replace(/[^A-Za-z0-9._-]/g, "_");
    return new Response(new Uint8Array(file.bytes), {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(file.bytes.length),
        "content-disposition": `attachment; filename="${ascii}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "content-security-policy": "sandbox",
      },
    });
  });
  // Über die Web-Oberfläche entstehen nur Notizen von Menschen; Ausschnitte, Läufe, Tests und Screenshots liefert der Worker.
  api.post("/projects/:id/evidence", async (c) => {
    actorOf(c);
    const body = await helpers.readBody(c, evidenceInputSchema);
    if (body.kind !== "note") throw new ApiError(400, "invalid_request", "Über die Web-Oberfläche sind nur Notizen möglich");
    const created = await evidence.add(c.req.param("id"), body);
    helpers.annotate(c, { projectId: created.projectId, target: { type: "evidence", id: created.id }, detail: `kind=${created.kind}` });
    return c.json(created, 201);
  });
  api.delete("/evidence/:id", async (c) => {
    await evidence.remove(c.req.param("id"));
    return c.body(null, 204);
  });
}

/** Worker-Routen: Sperr-Token im Header `X-Quine-Lock-Token`, Projekt aus dem Job. */
export function mountEvidenceWorker(api: Hono, quine: Quine, helpers: Pick<EvidenceMountHelpers, "readBody" | "readRaw">): void {
  const { evidence, worker } = quine;
  const lockTokenOf = (c: Context): string => {
    const token = c.req.header("x-quine-lock-token")?.trim();
    if (!token) throw new ApiError(400, "missing_headers", "Der Header X-Quine-Lock-Token ist Pflicht");
    return token;
  };
  const audit = (projectId: string, action: string, id: string, detail: string): Promise<void> =>
    quine.audit.record({ actor: SYSTEM_AUDIT_ACTOR, action, projectId, target: { type: "evidence", id }, result: "ok", detail });
  api.post("/jobs/:id/evidence", async (c) => {
    const scope = await worker.evidenceScope(c.req.param("id"), lockTokenOf(c));
    const body = await helpers.readBody(c, evidenceInputSchema);
    const created = await evidence.add(scope.projectId, body);
    await audit(scope.projectId, "evidence.create", created.id, `kind=${created.kind}; run=${scope.runId}`);
    return c.json(created, 201);
  });
  // Datei (Log als Text oder PNG-Screenshot) als roher Body; Antwort ist der Verweis für `ref.file` bzw. `ref` des Screenshots
  api.post("/jobs/:id/evidence/files", async (c) => {
    const scope = await worker.evidenceScope(c.req.param("id"), lockTokenOf(c));
    const url = new URL(c.req.url);
    const kind = url.searchParams.get("kind") ?? "log";
    if (kind !== "log" && kind !== "screenshot") throw new ApiError(400, "invalid_request", "kind muss log oder screenshot sein");
    const name = safeName(url.searchParams.get("name") ?? "");
    const max = quine.evidence.maxFileBytes;
    const data = await helpers.readRaw(c, max, () => new ApiError(413, "evidence_too_large", `Die Datei ist größer als ${max} Bytes`));
    const ref = await evidence.saveFile(scope.projectId, data, { name, screenshot: kind === "screenshot" });
    await audit(scope.projectId, "evidence.file", ref.sha256.slice(0, 12), `kind=${kind}; bytes=${ref.bytes}`);
    return c.json(ref, 201);
  });
}
