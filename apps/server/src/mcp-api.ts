import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "./auth.js";
import { ApiError, notFound } from "./errors.js";
import { McpProblem, MAX_SERVERS_PER_PROJECT, type McpServer } from "./mcp-servers.js";
import type { Quine } from "./quine.js";
import { AGENTS_SCOPE, GLOBAL_SCOPE, VaultError } from "./secrets-vault.js";

/**
 * API der externen MCP-Server und des Tresors (Entscheidung 0037, Baustein A). Rechte: nur Admin (`settings.manage`, siehe roles.ts);
 * die Markierung `internal` setzt damit nur ein Admin. Werte von Geheimnissen lassen sich nie lesen; Antworten, Logs und Fehlermeldungen
 * enthalten sie nicht.
 */

export async function parse<S extends z.ZodTypeAny>(c: Context, schema: S): Promise<z.infer<S>> {
  const text = await c.req.text();
  if (text.trim() === "") throw new ApiError(400, "invalid_json", "Anfrage braucht einen JSON-Body");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Anfrage ist kein gültiges JSON");
  }
  return schema.parse(json) as z.infer<S>;
}

/** Übersetzt Fehler des Tresors und der MCP-Speicher in API-Fehler (ohne Werte) */
export function translate(error: unknown): never {
  if (error instanceof VaultError) {
    const status = error.code === "invalid" ? 400 : error.code === "not_found" ? 404 : 503;
    throw new ApiError(status, error.code === "no_key" ? "secrets_unavailable" : `secrets_${error.code}`, error.message);
  }
  if (error instanceof McpProblem) {
    const status = error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400;
    throw new ApiError(status, `mcp_${error.code}`, error.message, error.problems.length > 0 ? { problems: error.problems } : undefined);
  }
  throw error;
}

const secretBody = z.object({ value: z.string().min(1).max(8192) }).strict();
const templateBody = z.object({ templateId: z.string().min(1).max(40), id: z.string().min(1).max(40).optional() }).strict();
const idParam = /^[a-z0-9-]{1,40}$/;

export function mountMcp(api: Hono, quine: Quine, actorOf: (c: Context) => Actor): void {
  const { storage, vault, mcp, mcpTests, agents, notificationStore } = quine;
  /** Verwendung eines Geheimnisses durch MCP-Server und Benachrichtigungsziele */
  const usageOf = async (scope: string): Promise<Record<string, string[]>> => {
    const out: Record<string, string[]> = await mcp.usage(scope);
    for (const [name, users] of Object.entries(await notificationStore.usage(scope))) out[name] = [...(out[name] ?? []), ...users];
    return out;
  };
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      return translate(error);
    }
  };
  const requireProject = async (id: string): Promise<void> => {
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
  };
  /** Zugangsdaten der Agenten gehen nur über `/api/agent-secrets` (Prüfung und Audit): nie über die allgemeine Tresor-Route */
  const rejectAgentSecret = (scope: string, name: string): void => {
    if (scope === AGENTS_SCOPE || quine.agentSecrets.isDeclared(name)) {
      throw new ApiError(400, "use_agent_secrets", "Zugangsdaten der Agenten werden über /api/agent-secrets gesetzt und gelöscht");
    }
  };
  const requireScope = async (scope: string): Promise<void> => {
    if (scope !== GLOBAL_SCOPE) await requireProject(scope);
  };
  /** Ohne Geheimnisse sichtbare Form (die Datei enthält ohnehin nur Verweise) */
  const view = (s: McpServer) => s;

  // ---- Tresor
  api.get("/secrets", async (c) =>
    guard(async () => {
      const metas = await vault.list();
      const scopes = [...new Set(metas.map((m) => m.scope))];
      const usage: Record<string, Record<string, string[]>> = {};
      for (const s of scopes) usage[s] = await usageOf(s);
      return c.json({
        /** false: kein gültiger QUINE_SECRETS_KEY, Geheimnisse lassen sich nicht anlegen */
        available: vault.available(),
        secrets: metas.map((m) => ({ ...m, usedBy: usage[m.scope]?.[m.name] ?? [] })),
      });
    }),
  );
  api.put("/secrets/:scope/:name", async (c) =>
    guard(async () => {
      const scope = c.req.param("scope");
      rejectAgentSecret(scope, c.req.param("name"));
      await requireScope(scope);
      const body = await parse(c, secretBody);
      const meta = await vault.set(scope, c.req.param("name"), body.value, actorOf(c).id);
      quine.log.info("Geheimnis gesetzt", { scope, name: meta.name, by: actorOf(c).id });
      return c.json(meta);
    }),
  );
  api.delete("/secrets/:scope/:name", async (c) =>
    guard(async () => {
      const scope = c.req.param("scope");
      const name = c.req.param("name");
      rejectAgentSecret(scope, name);
      const used = (await usageOf(scope))[name] ?? [];
      if (used.length > 0) throw new ApiError(409, "secret_in_use", `Das Geheimnis wird noch verwendet: ${used.join(", ")}`);
      await vault.delete(scope, name);
      quine.log.info("Geheimnis gelöscht", { scope, name, by: actorOf(c).id });
      return c.body(null, 204);
    }),
  );

  // ---- Vorlagen (global)
  api.get("/mcp-templates", async (c) => c.json({ templates: (await mcp.templates()).map(view) }));
  api.put("/mcp-templates/:tid", async (c) =>
    guard(async () => {
      const body = await parse(c, z.record(z.unknown()));
      const server = await mcp.putTemplate({ ...body, id: c.req.param("tid") });
      quine.log.info("MCP-Vorlage gespeichert", { template: server.id, by: actorOf(c).id });
      return c.json(view(server));
    }),
  );
  api.delete("/mcp-templates/:tid", async (c) =>
    guard(async () => {
      await mcp.removeTemplate(c.req.param("tid"));
      return c.body(null, 204);
    }),
  );

  // ---- je Projekt
  api.get("/projects/:id/mcp-servers", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    return c.json({ projectId: id, servers: (await mcp.list(id)).map(view), limit: MAX_SERVERS_PER_PROJECT });
  });
  api.put("/projects/:id/mcp-servers/:sid", async (c) =>
    guard(async () => {
      const id = c.req.param("id");
      await requireProject(id);
      const body = await parse(c, z.record(z.unknown()));
      const server = await mcp.put(id, { ...body, id: c.req.param("sid") });
      quine.log.info("MCP-Server gespeichert", { projectId: id, server: server.id, enabled: server.enabled, by: actorOf(c).id });
      return c.json(view(server));
    }),
  );
  api.delete("/projects/:id/mcp-servers/:sid", async (c) =>
    guard(async () => {
      const id = c.req.param("id");
      const sid = c.req.param("sid");
      await requireProject(id);
      // Zugeordnet: ablehnen, solange ein Agent ihn benutzt
      const assigned = (await agents.effective(id)).filter((a) => a.mcpServers.includes(sid)).map((a) => a.id);
      await mcp.remove(id, sid, assigned);
      quine.log.info("MCP-Server gelöscht", { projectId: id, server: sid, by: actorOf(c).id });
      return c.body(null, 204);
    }),
  );
  api.post("/projects/:id/mcp-servers/from-template", async (c) =>
    guard(async () => {
      const id = c.req.param("id");
      await requireProject(id);
      const body = await parse(c, templateBody);
      const out = await mcp.adoptTemplate(id, body.templateId, body.id);
      quine.log.info("MCP-Vorlage übernommen", { projectId: id, server: out.server.id, template: body.templateId, by: actorOf(c).id });
      return c.json({ server: view(out.server), missingSecrets: out.missingSecrets }, 201);
    }),
  );

  // ---- Testaufruf („Verbindung testen“): ein Worker holt den Auftrag und meldet die Werkzeugliste
  api.post("/projects/:id/mcp-servers/:sid/test", async (c) => {
    const id = c.req.param("id");
    const sid = c.req.param("sid");
    await requireProject(id);
    if (!idParam.test(sid) || !(await mcp.list(id)).some((s) => s.id === sid)) throw notFound("MCP-Server", sid);
    const req = mcpTests.request(id, sid);
    return c.json({ id: req.id, status: req.status, requestedAt: req.requestedAt }, 202);
  });
  api.get("/projects/:id/mcp-servers/:sid/test", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    const last = mcpTests.last(id, c.req.param("sid"));
    return c.json(last === undefined ? { status: "none" } : { id: last.id, status: last.status, requestedAt: last.requestedAt, ...(last.result === undefined ? {} : { result: last.result }) });
  });
}

const lockBody = z.object({ lockToken: z.string().min(1) }).strict();
const testResultBody = z
  .object({
    ok: z.boolean(),
    tools: z.array(z.object({ name: z.string().max(200), readOnly: z.boolean() }).strict()).max(500).optional(),
    error: z.string().max(1000).optional(),
    warnings: z.array(z.string().max(500)).max(20).optional(),
  })
  .strict();

/** Worker-Routen (Job-Token = Bearer des Workers plus Sperr-Token des Jobs) */
export function mountMcpWorker(api: Hono, quine: Quine, readBody: <S extends z.ZodTypeAny>(c: Context, schema: S) => Promise<z.infer<S>>): void {
  api.post("/jobs/:id/mcp", async (c) => {
    const { lockToken } = await readBody(c, lockBody);
    const jobId = c.req.param("id");
    await quine.worker.verifyJob(jobId, lockToken);
    try {
      c.header("Cache-Control", "no-store");
      return c.json({ servers: await quine.mcpRuns.handout(jobId) });
    } catch (error) {
      return translate(error);
    }
  });
  api.post("/mcp-tests/claim", async (c) => {
    const next = await quine.mcpTests.claim();
    c.header("Cache-Control", "no-store");
    return next ? c.json(next) : c.body(null, 204);
  });
  api.post("/mcp-tests/:id/result", async (c) => {
    const body = await readBody(c, testResultBody);
    if (!quine.mcpTests.complete(c.req.param("id"), body)) throw notFound("Testaufruf", c.req.param("id"));
    return c.body(null, 204);
  });
}
