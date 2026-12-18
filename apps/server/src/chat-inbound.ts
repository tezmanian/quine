import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono, type Context } from "hono";
import { sourceOf } from "./app.js";
import { chatExtensions, hasChatMethod, type ChatIngestResult } from "./chat-extensions.js";
import { RateLimiter } from "./mcp/limits.js";
import type { Quine } from "./quine.js";
import { REGISTRY, type BoolSettingDef } from "./settings.js";

/** Pfad des Teams-Eingangs (fest; der Messaging-Endpunkt der Bot-Registrierung ist `<publicUrl>` + dieser Pfad) */
export const TEAMS_INBOUND_PATH = "/api/chat/teams/messages";
/** Größtes Aktivitäts-JSON in Bytes (Teams-Aktivitäten sind klein; Anhänge kommen nur als Verweis) */
export const MAX_TEAMS_BODY_BYTES = 256 * 1024;

const inboundDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "chat.teams.inbound" && e.type === "bool");

/** Eine Ratenbegrenzung je Server, damit der Hauptport und der eigene Port dasselbe Fenster teilen */
const limiters = new WeakMap<Quine, RateLimiter>();

const reply = (status: 200 | 400 | 401 | 404 | 413 | 429 | 503, code?: string, headers: Record<string, string> = {}): Response =>
  new Response(code === undefined ? null : JSON.stringify({ error: { code } }), {
    status,
    headers: { "cache-control": "no-store", ...(code === undefined ? {} : { "content-type": "application/json" }), ...headers },
  });

/** Liest den Körper höchstens bis `max` Bytes; `undefined` bei Überschreitung. */
async function readLimited(c: Context, max: number): Promise<Uint8Array | undefined> {
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return undefined;
  const body = c.req.raw.body;
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function clientOf(c: Context, quine: Quine): string {
  let socket: string | undefined;
  try {
    socket = getConnInfo(c).remote.address;
  } catch {
    // ohne Socket (z. B. Tests über app.request): Quelle unbekannt
  }
  return sourceOf(c.req.header("x-forwarded-for"), socket, quine.config.trustProxy);
}

/** Das geladene Teams-Plugin mit `ingest`, sonst `undefined` */
function teamsIngest(quine: Quine): ((activity: unknown, authorization: string | undefined) => Promise<ChatIngestResult>) | undefined {
  for (const p of quine.host.list("trigger")) {
    const ext = chatExtensions(p.instance);
    if (ext?.service === "teams" && hasChatMethod(ext, "ingest")) return ext.ingest;
  }
  return undefined;
}

/**
 * Der Teams-Eingang (Entscheidung 0042, Baustein D): `POST /api/chat/teams/messages`, ohne Sitzung und ohne UI-Token. Die Anmeldung ist
 * allein das Bearer-Token der Aktivität, das `TeamsChat.ingest` prüft (fail closed). Reihenfolge: Einstellung `chat.teams.inbound` aus
 * → 404 (nichts wird geladen); Plugin fehlt → 404; Ratenbegrenzung je Client-Adresse → 429 (vor der Token-Prüfung, die Netz braucht);
 * Größenlimit → 413; ungültiges JSON → 400; `unauthorized` → 401 (ohne Grund); Ausnahme des Empfängers → 503 (das Bot Framework stellt
 * erneut zu). Fremdtext (Aktivität, Token, Gründe des Plugins) wird weder ausgegeben noch geloggt.
 */
export async function handleTeamsInbound(c: Context, quine: Quine): Promise<Response> {
  await quine.settings.load();
  if (!inboundDef || !quine.settings.resolve(inboundDef).value) return reply(404, "not_found");
  const ingest = teamsIngest(quine);
  if (!ingest) return reply(404, "not_found");

  let limiter = limiters.get(quine);
  if (!limiter) {
    limiter = new RateLimiter(quine.config.chatInboundRateLimit, quine.config.chatInboundRateWindowMs, () => Date.now());
    limiters.set(quine, limiter);
  }
  const hit = limiter.hit(clientOf(c, quine));
  if (!hit.ok) return reply(429, "rate_limited", { "retry-after": String(hit.retryAfterSec) });

  const raw = await readLimited(c, MAX_TEAMS_BODY_BYTES);
  if (raw === undefined) return reply(413, "payload_too_large");
  let activity: unknown;
  try {
    activity = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return reply(400, "invalid_json");
  }
  if (typeof activity !== "object" || activity === null || Array.isArray(activity)) return reply(400, "invalid_json");

  try {
    const result = await ingest(activity, c.req.header("authorization"));
    return result.status === "unauthorized" ? reply(401, "unauthorized", { "www-authenticate": 'Bearer realm="quine-teams"' }) : reply(200);
  } catch (error) {
    // Nur die Klasse des Fehlers, nie dessen Text (er kann Fremdtext oder ein Token enthalten)
    quine.reportError(new Error(`Teams-Eingang: Empfänger fehlgeschlagen (${error instanceof Error ? error.name : typeof error})`), "chat-inbound");
    return reply(503, "receiver_failed");
  }
}

/** Hängt den Teams-Eingang an die Haupt-App (vor UI-Token und Sitzung) */
export function mountTeamsInbound(app: Hono, quine: Quine): void {
  app.post(TEAMS_INBOUND_PATH, (c) => handleTeamsInbound(c, quine));
}

/** Die App des eigenen Ports (`QUINE_CHAT_INBOUND_PORT`): nur diese Route, alles andere ist 404 */
export function createChatInboundApp(quine: Quine): Hono {
  const app = new Hono();
  app.notFound((c) => c.json({ error: { code: "not_found", message: "Nicht gefunden" } }, 404));
  app.onError((error, c) => {
    quine.reportError(error, "chat-inbound");
    return c.json({ error: { code: "internal", message: "Interner Fehler" } }, 500);
  });
  mountTeamsInbound(app, quine);
  return app;
}
