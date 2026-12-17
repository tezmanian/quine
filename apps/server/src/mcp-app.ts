import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { buildMcpServer } from "./mcp/server.js";
import { RateLimiter } from "./mcp/limits.js";
import { createReadModel } from "./read-model.js";
import type { Quine } from "./quine.js";
import { REGISTRY, type BoolSettingDef } from "./settings.js";

/** Höchstgröße einer Anfrage (JSON-RPC) in Bytes; die Werkzeuge brauchen nur kleine Eingaben. */
const MAX_REQUEST_BYTES = 64 * 1024;

const enabledDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "mcp.enabled" && e.type === "bool");

const json = (status: number, code: string, message: string, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

/**
 * Die MCP-App (Entscheidung 0032, Baustein A): bedient ausschließlich `/mcp`, alles andere ist 404. Sie läuft nur auf dem eigenen
 * Port `QUINE_MCP_PORT` (`server.ts`), nie in der App mit `/api`, `/worker` und `/events`: So erreicht ein Tunnel auch bei falscher
 * Einrichtung nur `/mcp`.
 *
 * Reihenfolge: `mcp.enabled` aus → 404 (vor der Anmeldung); Anmeldung nur mit persönlichem API-Token (`Authorization: Bearer`;
 * `QUINE_UI_TOKEN`, `QUINE_WORKER_TOKEN` und Sitzungen gelten hier nicht) → 401; Ratenbegrenzung je Token → 429; zustandsloses
 * Streamable HTTP mit JSON-Antworten (nur POST).
 *
 * `now` ist die Uhr des Ratenfensters (Standard: Wanduhr); Tests geben eine Test-Uhr mit, damit das Fenster nicht von der Geschwindigkeit
 * des Runners abhängt.
 */
export function createMcpApp(quine: Quine, now: () => number = () => Date.now()): Hono {
  const app = new Hono();
  const model = createReadModel(quine);
  const limiter = new RateLimiter(quine.config.mcpRateLimit, quine.config.mcpRateWindowMs, now);

  app.notFound((c) => c.json({ error: { code: "not_found", message: "Nicht gefunden" } }, 404));
  app.onError((error, c) => {
    quine.reportError(error, "mcp");
    return c.json({ error: { code: "internal", message: "Interner Fehler" } }, 500);
  });

  app.all("/mcp", async (c) => {
    await quine.settings.load();
    if (!enabledDef || !quine.settings.resolve(enabledDef).value) return json(404, "not_found", "Nicht gefunden");

    const given = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
    const auth = given === undefined || quine.apiTokens === undefined ? undefined : await quine.apiTokens.authenticate(given);
    if (!auth) return json(401, "unauthorized", "API-Token fehlt, ist ungültig, abgelaufen oder widerrufen", { "www-authenticate": 'Bearer realm="quine-mcp"' });

    await quine.projectRoles.load(); // Projektrollen für die Sichtbarkeit (Entscheidung 0038)
    const hit = limiter.hit(auth.token.id);
    if (!hit.ok) return json(429, "rate_limited", "Zu viele Aufrufe; bitte später noch einmal versuchen", { "retry-after": String(hit.retryAfterSec) });

    if (c.req.method !== "POST") return json(405, "method_not_allowed", "Nur POST (zustandsloses Streamable HTTP)", { allow: "POST" });

    const server = buildMcpServer(quine, auth.actor, auth.token.name, model);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: MAX_REQUEST_BYTES });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(c.req.raw);
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    } finally {
      void server.close().catch(() => undefined);
    }
  });

  return app;
}
