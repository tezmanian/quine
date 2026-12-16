import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { upgradeWebSocket } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { formatRunLog, logFileName } from "./run-log-text.js";
import { TASK_STATUSES, SAMPLE_BRANCH_VARS, buildBranchName, validateTemplate } from "@quine/core";
import type { AgentEvent, Task } from "@quine/plugin-sdk";
import { SYSTEM, type Actor } from "./auth.js";
import { createTokenBody } from "./api-tokens.js";
import { DEFAULT_PRIORITY } from "./dependencies.js";
import { AUDIT_BODY_SUPPRESSED, AUDIT_DEFAULT_LIMIT, AUDIT_MAX_LIMIT, AUDIT_RESULTS, AUDIT_SKIPPED_ROUTES, auditActionOf, auditActorOf, auditTargetOf, describeBody, type AuditEntry, type AuditFilter, type AuditResult } from "./audit-log.js";
import { AUDIT_EXPORT_MAX_ROWS, auditCsv } from "./audit-csv.js";
import { VIEW_SCOPES, createViewBody, patchViewBody } from "./saved-views.js";
import { mountTeamsInbound } from "./chat-inbound.js";
import { ApiError, notFound, toHttpError } from "./errors.js";
import type { TicketBinding } from "./tickets.js";
import type { Quine } from "./quine.js";
import { PROJECT_ROLES, RIGHTS, accessFor, effectiveRole, grantCeilingOf, matchRoute, rankOf, resolverOf, uiActions, type ProjectResolver, type ProjectRole, type Right, type Role } from "./roles.js";
import { denial as denialOf } from "./access.js";
import { acknowledgeRoleMigration } from "./role-migration.js";
import { filterTasks, filterViews, isPaged, pageTasks, sortViews, taskListQuery } from "./task-query.js";
import { isSystemTask } from "./learning-system.js";
import { type RunView } from "./views.js";
import { sameSha } from "./build-info.js";
import { mountAgents } from "./agents-api.js";
import { mountAnalyzer } from "./analyzer-api.js";
import { mountAutomations } from "./automations-api.js";
import { mountEvidence, mountEvidenceWorker } from "./evidence-api.js";
import { mountAgentSecrets, mountAgentSecretsWorker } from "./agent-secrets-api.js";
import { checkTransport } from "./agent-secrets.js";
import { mountMcp, mountMcpWorker } from "./mcp-api.js";
import { MAX_EXTRA_REPOS, mainRepoId, ReposProblem } from "./project-repos.js";
import { mountNotifications } from "./notifications-api.js";
import { mountSkills } from "./skills-api.js";
import { STAND } from "./skill-collection.js";
import { SKILL_NAME, effectiveWorkerCapacity } from "./settings.js";
import { aggregateStageStats } from "./stage-stats.js";
import { aggregate, aggregateByAgent, aggregateByRole, attribute, modelNames } from "./run-usage.js";
import { MERGED_WINDOW_MS, buildCockpit, serverTimeZone, startOfDay } from "./cockpit.js";
import { createReadModel } from "./read-model.js";
import { WORKER_ID_MESSAGE, WORKER_ID_PATTERN, workerReportSchema } from "./settings.js";
import { agentEventSchema, completeResultSchema } from "./worker-service.js";
import { learningOverviewSchema } from "./learning.js";
import { DEFAULT_STATS_WEEKS, MAX_STATS_WEEKS, reviewStatsOverviewSchema } from "./review-stats.js";
import { exportRequest, importRequest } from "./transfer/format.js";
import { skillsReportSchema } from "./project-skills.js";

// ---------------------------------------------------------------------------
// Hilfen
// ---------------------------------------------------------------------------

/** Liest den JSON-Body und prüft ihn. Ein leerer Body zählt als `{}`, wenn `allowEmpty` gesetzt ist. */
async function readBody<S extends z.ZodTypeAny>(c: Context, schema: S, allowEmpty = false): Promise<z.infer<S>> {
  const text = await c.req.text();
  if (text.trim() === "") {
    if (allowEmpty) return schema.parse({}) as z.infer<S>;
    throw new ApiError(400, "invalid_json", "Anfrage braucht einen JSON-Body");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Anfrage ist kein gültiges JSON");
  }
  return schema.parse(json) as z.infer<S>;
}

/** Liest einen rohen Body höchstens bis `max` Bytes (Content-Length vorab, beim Lesen erneut); mehr: 413. */
async function readRaw(c: Context, max: number, makeTooLarge?: () => ApiError): Promise<Uint8Array> {
  const tooLarge = makeTooLarge ?? ((): ApiError => new ApiError(413, "patch_too_large", `Der Patch ist größer als ${max} Bytes (QUINE_PATCH_MAX_BYTES)`));
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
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
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function query<S extends z.ZodTypeAny>(c: Context, schema: S): z.infer<S> {
  return schema.parse(c.req.query()) as z.infer<S>;
}

const status = (code: number): ContentfulStatusCode => code as ContentfulStatusCode;

/** Prüft `Authorization: Bearer <token>` in konstanter Zeit. Das Token steht nie in einer URL. */
function bearer(token: string, realm: string): MiddlewareHandler {
  const expected = createHash("sha256").update(token).digest();
  return async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const given = /^Bearer\s+(.+)$/i.exec(header)?.[1];
    const digest = createHash("sha256")
      .update(given ?? "")
      .digest();
    if (given === undefined || !timingSafeEqual(digest, expected)) {
      c.header("WWW-Authenticate", `Bearer realm="${realm}"`);
      return c.json({ error: { code: "unauthorized", message: "Token fehlt oder ist falsch" } }, 401);
    }
    await next();
  };
}

/**
 * Quelle eines Anmeldeversuchs für den Zähler der Fehlversuche. Mit `trustProxy` der erste Wert von `X-Forwarded-For`
 * (leer oder keine IP-Adresse: Socket-Adresse); ohne `trustProxy` nie der Header (er ist fälschbar), sondern die Socket-Adresse.
 */
export function sourceOf(forwardedFor: string | undefined, socketAddress: string | undefined, trustProxy: boolean): string {
  if (trustProxy) {
    const first = forwardedFor?.split(",")[0]?.trim();
    if (first !== undefined && first !== "" && isIP(first) !== 0) return first;
  }
  return socketAddress ?? "-";
}

// ---------------------------------------------------------------------------
// Eingabeformen
// ---------------------------------------------------------------------------

const automation = z.enum(["suggest", "semi-auto", "autopilot"]);
const maxParallel = z.number().int().min(1).max(100);

const newProject = z
  .object({
    name: z.string().trim().min(1),
    repoUrl: z.string().trim().min(1),
    scmPlugin: z.string().trim().min(1),
    trackerPlugin: z.string().trim().min(1).optional(),
    automation: automation.default("suggest"),
    intakeLabel: z.string().trim().min(1).default("quine"),
    maxParallelRuns: maxParallel.default(2),
  })
  .strict();

const projectPatch = z
  .object({
    name: z.string().trim().min(1).optional(),
    automation: automation.optional(),
    intakeLabel: z.string().trim().min(1).optional(),
    trackerPlugin: z.string().trim().min(1).nullable().optional(),
    maxParallelRuns: maxParallel.optional(),
  })
  .strict();

/** Höchstlänge eines Titels; GitHub erlaubt für Pull Requests 256 Zeichen. */
export const MAX_TITLE = 200;

/**
 * Titel ist die erste Zeile. Enthält der Titel Zeilenumbrüche (z. B. ganzer Chat-Text als Titel), wandert der Rest
 * vor die Beschreibung. Ein zu langer Titel wird gekürzt; der volle Text bleibt in der Beschreibung.
 */
export function splitTitle(input: { title: string; body: string }): { title: string; body: string } {
  const lines = input.title.trim().split(/\r?\n/);
  const first = (lines[0] ?? "").replace(/\s+/g, " ").trim();
  const rest = lines.slice(1).join("\n").trim();
  let title = first;
  let body = [rest, input.body.trim()].filter((t) => t !== "").join("\n\n");
  if (title.length > MAX_TITLE) {
    body = [first, body].filter((t) => t !== "").join("\n\n");
    title = `${title.slice(0, MAX_TITLE - 1).trimEnd()}…`;
  }
  return { title, body };
}

const newTask = z
  .object({
    projectId: z.string().min(1),
    title: z.string().trim().min(1),
    body: z.string().default(""),
    priority: z.number().int().min(0).default(DEFAULT_PRIORITY),
    dependsOn: z.array(z.string().min(1)).default([]),
  })
  .strict()
  .transform((t) => ({ ...t, ...splitTitle(t) }));

const taskStatus = z.enum(TASK_STATUSES);
const runStatus = z.enum(["queued", "running", "succeeded", "failed", "cancelled", "limit-paused"]);

/** Tag `JJJJ-MM-TT` (UTC); ein Datum, das es nicht gibt (31.02.), ist ungültig */
const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "JJJJ-MM-TT erwartet").refine((s) => { const t = Date.parse(`${s}T00:00:00Z`); return !Number.isNaN(t) && new Date(t).toISOString().startsWith(s); }, "kein gültiges Datum");
const stageStatsQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) });
const usageRange = z.object({ from: dayString.optional(), to: dayString.optional() });
const reasonBody = z.object({ reason: z.string().optional() }).strict();
/** Antworten auf Rückfragen (Entscheidung 0034): `number` null = freier Text; Länge und Nummern prüft `Clarifications.answerFromWeb` */
const chatBindBody = z.object({ service: z.string().trim().min(1).max(31) }).strict();
const answersBody = z.object({ answers: z.array(z.object({ number: z.number().int().nullable(), text: z.string() }).strict()).max(50) }).strict();
const ignoreDependencyBody = z.object({ dependencyId: z.string().trim().min(1), by: z.string().trim().min(1).default("operator") }).strict();
const approveBody = z.object({ by: z.string().trim().min(1).default("operator"), comment: z.string().optional(), /** Variante der Planer (Entscheidung 0036 C); fehlt: der offene Plan */ variantId: z.string().trim().min(1).max(100).optional() }).strict();
const rejectBody = z
  .object({ by: z.string().trim().min(1).default("operator"), comment: z.string().trim().min(1, "Kommentar ist Pflicht") })
  .strict();
// Abweichung nur für den nächsten Lauf (Wiederholen/Nachbessern); die Prüfung (Muster, Rolle) macht der Dienst mit 400 invalid_override
const overrideBody = z.object({ agentId: z.string().max(40).optional(), model: z.string().max(200).optional(), effort: z.string().max(20).optional() }).strict();
const retryBody = z.object({ override: overrideBody.optional() }).strict();
const mergeBody = z.object({ heads: z.record(z.string().max(100), z.string().max(100)).optional() }).strict();
const requestChangesBody = z.object({ comment: z.string().trim().min(1, "Kommentar ist Pflicht").max(10_000), override: overrideBody.optional() }).strict();
const configBody = z.record(z.unknown());

const authStartBody = z.object({ callbackUrl: z.string().trim().min(1).max(2000) }).strict();
const authCompleteBody = z
  .object({ input: z.record(z.string().max(10_000)).default({}), callbackUrl: z.string().trim().min(1).max(2000) })
  .strict();
const userPatch = z
  .object({
    role: z.enum(["admin", "maintainer", "member", "viewer"]).optional(),
    disabled: z.boolean().optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const newLocalUser = z
  .object({
    login: z.string().trim().min(1).max(200),
    displayName: z.string().trim().min(1).max(200).optional(),
    role: z.enum(["admin", "maintainer", "member", "viewer"]),
  })
  .strict();
const firstAdminBody = z.object({ login: z.string().max(200), password: z.string().max(10_000) }).strict();
const passwordBody = z.object({ oldPassword: z.string().max(10_000), newPassword: z.string().max(10_000) }).strict();

/** Solange `mustChange` gilt (Entscheidung 0023), sind nur diese Routen offen. */
const MUST_CHANGE_ALLOWED = new Set(["POST /api/auth/local/password", "GET /api/me", "POST /api/auth/logout"]);

const claimBody = z
  .object({ kinds: z.array(z.string()).optional(), agent: z.string().trim().min(1).optional(), agents: z.array(z.string().trim().min(1).max(40)).max(20).optional(), workerId: z.string().regex(WORKER_ID_PATTERN, WORKER_ID_MESSAGE).optional() })
  .strict();
const eventsBody = z.union([
  agentEventSchema,
  z.array(agentEventSchema).min(1),
  z.object({ events: z.array(agentEventSchema).min(1) }).strict(),
]);
const completeBody = z
  .object({
    lockToken: z.string().min(1),
    result: completeResultSchema.optional(),
  })
  .strict();
const failBody = z.object({ lockToken: z.string().min(1), error: z.string().min(1), retry: z.boolean().optional() }).strict();
const heartbeatBody = z.object({ lockToken: z.string().min(1) }).strict();

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

/**
 * Baut die HTTP-App: REST (`/api`), Worker-API (`/worker`, nur mit Token),
 * WebSocket (`/events`) und `/health`. Die WebSocket-Verbindung braucht beim
 * Start `serve({ websocket })` (siehe `server.ts`).
 */
export function createApp(quine: Quine): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    const mapped = toHttpError(error);
    if (mapped) return c.json(mapped.body, status(mapped.status));
    if (error instanceof HTTPException) return error.getResponse();
    quine.reportError(error, "api");
    return c.json({ error: { code: "internal", message: "Interner Fehler" } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: `${c.req.method} ${c.req.path} gibt es nicht` } }, 404));

  app.get("/health", (c) => c.json({ ok: true, storage: quine.storage.id, workerApi: quine.config.workerToken !== undefined }));

  const { uiToken, webOrigins } = quine.config;
  // Teams-Eingang: vor dem UI-Token und der Sitzung, denn das Bot-Framework-Token ist kein UI-Token (chat-inbound.ts prüft alles Weitere)
  mountTeamsInbound(app, quine);
  if (uiToken !== undefined) app.use("/api/*", bearer(uiToken, "quine-ui"));

  // Anmeldung und Rollen (Entscheidung 0017): Wer fragt hier? Ohne auth-Plugin ist es immer `system` (alles wie bisher).
  // Mit Plugin zählt `X-Quine-Session`; ohne diesen Header gilt nur das UI-Token als `system` (admin). Eine ungültige Sitzung
  // fällt nie auf `system` zurück. Die Rolle wird bei jedem Aufruf geprüft (roles.ts).
  const actors = new WeakMap<Request, Actor>();
  // Audit-Log: schreibende Routen protokollieren (Zeit, Akteur, Aktion, Ziel, Ergebnis; nie Werte). Die Middleware umschließt die
  // Rechteprüfung, damit auch abgewiesene Versuche (403/404) im Log stehen; ohne Akteur (401) gibt es keinen Eintrag.
  const annotations = new WeakMap<Request, AuditAnnotation>();
  const annotate = (c: Context, note: AuditAnnotation): void => void annotations.set(c.req.raw, { ...annotations.get(c.req.raw), ...note });
  app.use("/api/*", async (c, next) => {
    const method = c.req.method.toUpperCase();
    const matched = method === "GET" || method === "HEAD" || method === "OPTIONS" ? undefined : matchRoute(method, c.req.path);
    if (!matched || matched.right === "public" || AUDIT_SKIPPED_ROUTES.has(matched.key)) return next();
    let scope: { projectId?: string } = {};
    try {
      scope = await auditProject(quine, matched.key, c);
    } catch (error) {
      quine.reportError(error, "audit");
    }
    await next();
    try {
      const actor = actors.get(c.req.raw);
      if (!actor) return;
      const note = annotations.get(c.req.raw);
      const status = c.res.status;
      const result: AuditResult = status < 400 ? "ok" : status === 401 || status === 403 || status === 404 ? "denied" : "failed";
      const projectId = note?.projectId ?? scope.projectId;
      await quine.audit.record({
        actor: auditActorOf(actor),
        action: note?.action ?? auditActionOf(matched.key),
        ...(projectId === undefined ? {} : { projectId }),
        target: note?.target ?? auditTargetOf(matched.key, c.req.path),
        result,
        status,
        ...(result === "ok" ? {} : { code: await errorCodeOf(c.res) }),
        ...(note?.detail !== undefined ? { detail: note.detail } : AUDIT_BODY_SUPPRESSED.has(matched.key) ? {} : await bodyDetail(c)),
      });
    } catch (error) {
      quine.reportError(error, "audit");
    }
  });
  app.use("/api/*", async (c, next) => {
    const auth = quine.auth;
    if (!auth) {
      actors.set(c.req.raw, SYSTEM);
      return next();
    }
    const access = accessFor(c.req.method, c.req.path);
    if (access === "public") return next();
    const header = c.req.header("x-quine-session");
    let actor: Actor | undefined;
    if (header !== undefined) actor = await auth.authenticate(header.trim()); // auch ein leerer Header fällt nicht auf system zurück
    else if (uiToken !== undefined) actor = SYSTEM; // der Bearer-Test oben ist bestanden
    if (!actor) {
      return c.json({ error: { code: "unauthorized", message: "Sitzung fehlt, ist ungültig oder abgelaufen" } }, 401);
    }
    if (actor.mustChange === true && !MUST_CHANGE_ALLOWED.has(`${c.req.method.toUpperCase()} ${c.req.path.replace(/\/+$/, "")}`)) {
      return c.json({ error: { code: "password_change_required", message: "Das Passwort muss zuerst geändert werden" } }, 403);
    }
    actors.set(c.req.raw, actor); // vor der Prüfung, damit das Audit-Log auch abgewiesene Versuche dem Akteur zuordnet
    await authorize(quine, actor, c);
    return next();
  });

  // WebSocket /events (Entscheidung 0013, Punkt 2): Browser schicken `Origin`; nur die Web-UI darf verbinden
  // (Schutz davor, dass eine fremde Webseite im Browser des Betreibers mitlauscht). Clients ohne `Origin` (Skripte, Tests)
  // sind keine Browser. Mit UI-Token braucht die Verbindung ein einmaliges Ticket (`POST /api/events-ticket`) oder den Bearer-Header.
  const bindings = new WeakMap<Request, TicketBinding>();
  const bearerForEvents = uiToken === undefined ? undefined : bearer(uiToken, "quine-ui");
  app.use("/events", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && !webOrigins.includes(origin.toLowerCase())) {
      return c.json({ error: { code: "origin_not_allowed", message: "Dieser Ursprung darf sich nicht mit /events verbinden (QUINE_WEB_ORIGIN)" } }, 403);
    }
    if (bearerForEvents === undefined) return next();
    if (/^Bearer\s+/i.test(c.req.header("authorization") ?? "")) return bearerForEvents(c, next);
    const binding = quine.tickets.consume(c.req.query("ticket"));
    if (binding !== undefined) {
      // Wer sein Passwort ändern muss, darf auch mit einem älteren Ticket nicht mitlauschen.
      if (binding.userId !== undefined && (await quine.credentials?.mustChange(binding.userId)) === true) {
        return c.json({ error: { code: "password_change_required", message: "Das Passwort muss zuerst geändert werden" } }, 403);
      }
      bindings.set(c.req.raw, binding);
      return next();
    }
    c.header("WWW-Authenticate", 'Bearer realm="quine-ui"');
    return c.json({ error: { code: "unauthorized", message: "Ticket fehlt, ist abgelaufen oder wurde schon benutzt" } }, 401);
  });
  mountApi(app, quine, (c) => actors.get(c.req.raw) ?? SYSTEM, annotate);
  if (quine.config.workerToken !== undefined) mountWorker(app, quine, quine.config.workerToken);
  else quine.log.warn("QUINE_WORKER_TOKEN ist nicht gesetzt: Die Worker-API ist abgeschaltet");

  app.get(
    "/events",
    upgradeWebSocket((c) => {
      let off: (() => void) | undefined;
      const binding = bindings.get(c.req.raw) ?? {};
      return {
        onOpen: (_event, ws) => {
          off = quine.hub.add({
            send: (message) => ws.send(message),
            close: (code, reason) => ws.close(code, reason),
            ...(binding.sessionId === undefined ? {} : { sessionId: binding.sessionId }),
            ...(binding.userId === undefined ? {} : { userId: binding.userId }),
            // Sichtbarkeit (Entscheidung 0038): Die Rolle wird bei jeder Nachricht neu gelesen, Änderungen gelten ab dem nächsten Ereignis.
            ...(binding.userId === undefined || !quine.auth ? {} : { canSee: eventAccess(quine, binding.userId) }),
          });
        },
        onClose: () => off?.(),
        onError: () => off?.(),
      };
    }),
  );

  return app;
}

/** Darf der Benutzer einer Live-Verbindung Nachrichten dieses Projekts sehen? Ohne Projekt (`server.error`) nur Admins. */
function eventAccess(quine: Quine, userId: string): (projectId: string | undefined) => Promise<boolean> {
  return async (projectId) => {
    const user = await quine.storage.auth?.users.get(userId);
    if (!user || user.disabled) return false;
    const actor = { id: userId, role: user.role as Role };
    return projectId === undefined ? actor.role === "admin" : quine.access.canSee(actor, projectId);
  };
}

const forbidden = (): ApiError => new ApiError(403, "forbidden", "Dafür fehlt die Rolle");

/** Das Projekt, auf das sich eine Anfrage bezieht (`projectId` fehlt: unbekannte Ressource oder keine), und was gefunden werden sollte. */
async function resolveProject(quine: Quine, resolver: ProjectResolver, c: Context): Promise<{ projectId?: string; what: string; id: string }> {
  const parts = c.req.path.split("/").filter((p) => p !== "");
  let id = parts[2] ?? "";
  try {
    id = decodeURIComponent(id);
  } catch {
    // bleibt roh: wird nicht gefunden
  }
  const { storage } = quine;
  const ofTask = async (taskId: string): Promise<string | undefined> => (await storage.tasks.get(taskId))?.projectId;
  switch (resolver) {
    case "project":
      return { projectId: (await storage.projects.get(id))?.id, what: "Projekt", id };
    case "task":
      return { projectId: await ofTask(id), what: "Aufgabe", id };
    case "plan": {
      const plan = await storage.plans.get(id);
      return { projectId: plan ? await ofTask(plan.taskId) : undefined, what: "Plan", id };
    }
    case "run": {
      const run = await storage.runs.get(id);
      return { projectId: run ? await ofTask(run.taskId) : undefined, what: "Lauf", id };
    }
    case "evidence": {
      const record = await storage.evidence.get(id);
      return { projectId: record?.projectId, what: "Nachweis", id };
    }
    case "body": {
      let projectId: string | undefined;
      try {
        const body: unknown = JSON.parse(await c.req.text());
        const value = typeof body === "object" && body !== null ? (body as { projectId?: unknown }).projectId : undefined;
        if (typeof value === "string") projectId = (await storage.projects.get(value))?.id;
      } catch {
        // kein gültiges JSON: die Route meldet es
      }
      return { projectId, what: "Projekt", id };
    }
    default:
      return { what: "Projekt", id };
  }
}

/**
 * Prüft das Recht der Route (Entscheidung 0038): globale Rechte mit der globalen Rolle, Rechte je Projekt mit der wirksamen Rolle
 * im Projekt der Ressource. Ohne Zugang zum Projekt ist es 404 (das Projekt ist unsichtbar), mit Zugang aber fehlendem Recht 403.
 * Listen und Sammelaktionen haben kein festes Projekt: Sie filtern bzw. prüfen je Eintrag im Handler.
 */
async function authorize(quine: Quine, actor: Actor, c: Context): Promise<void> {
  const matched = matchRoute(c.req.method, c.req.path);
  const right: Right | "public" = matched?.right ?? "users.manage"; // unbekannte Routen verlangen admin
  if (right === "public") return;
  const { access } = quine;
  if (RIGHTS[right].scope === "global") {
    if (!access.can(actor, right)) throw forbidden();
    return;
  }
  const resolver = matched ? resolverOf(matched.key) : "none";
  const found = await resolveProject(quine, resolver, c);
  if (found.projectId === undefined) {
    if (!(resolver === "bulk" ? access.canAnywhere(actor, right) : access.can(actor, right))) throw forbidden();
    return;
  }
  if (!access.canSee(actor, found.projectId)) throw notFound(found.what, found.id);
  if (!access.can(actor, right, found.projectId)) throw forbidden();
}

/** Was ein Handler dem Audit-Eintrag seiner Anfrage mitgibt (Ziel, Projekt, Beschreibung ohne Werte). */
interface AuditAnnotation {
  action?: string;
  projectId?: string;
  target?: { type: string; id: string };
  detail?: string;
}

/** Das Projekt einer schreibenden Anfrage fürs Audit-Log: über das Verfahren der Route, sonst das Projekt im Pfad `/api/projects/:id/…`. */
async function auditProject(quine: Quine, routeKey: string, c: Context): Promise<{ projectId?: string }> {
  const found = await resolveProject(quine, resolverOf(routeKey), c);
  if (found.projectId !== undefined) return { projectId: found.projectId };
  const inPath = /^\/api\/projects\/([^/]+)/.exec(c.req.path)?.[1];
  if (inPath === undefined) return {};
  let id = inPath;
  try {
    id = decodeURIComponent(inPath);
  } catch {
    // bleibt roh
  }
  return { projectId: (await quine.storage.projects.get(id))?.id };
}

/** Fehlercode einer Fehlerantwort (`error.code`), ohne die Antwort zu verbrauchen */
async function errorCodeOf(res: Response): Promise<string | undefined> {
  try {
    const body: unknown = await res.clone().json();
    const code = typeof body === "object" && body !== null ? (body as { error?: { code?: unknown } }).error?.code : undefined;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Die Felder des JSON-Bodys als Beschreibung (nur Namen, nie Werte); ohne JSON-Body leer. */
async function bodyDetail(c: Context): Promise<{ detail?: string }> {
  try {
    if (!(c.req.header("content-type") ?? "").includes("json")) return {};
    if (Number(c.req.header("content-length") ?? "0") > 1_000_000) return {};
    const detail = describeBody(await c.req.json());
    return detail === undefined ? {} : { detail };
  } catch {
    return {};
  }
}

/** Bereich für den Filter: ein Tag `JJJJ-MM-TT` (UTC, bei `to` bis Tagesende) oder eine ISO-Zeit */
const auditTime = (end: boolean) =>
  z
    .string()
    .trim()
    .transform((v, ctx) => {
      const full = /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T${end ? "23:59:59.999" : "00:00:00.000"}Z` : v;
      if (Number.isNaN(Date.parse(full))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Zeit oder Tag (JJJJ-MM-TT) erwartet" });
        return z.NEVER;
      }
      return new Date(full).toISOString();
    });
const auditQuery = z.object({
  from: auditTime(false).optional(),
  to: auditTime(true).optional(),
  actor: z.string().trim().max(200).optional(),
  projectId: z.string().trim().max(200).optional(),
  action: z.string().trim().max(80).optional(),
  result: z.enum(AUDIT_RESULTS as [AuditResult, ...AuditResult[]]).optional(),
  limit: z.coerce.number().int().min(1).max(AUDIT_MAX_LIMIT).default(AUDIT_DEFAULT_LIMIT),
  cursor: z.string().max(40).optional(),
});

/** Obergrenze für die Sammelaktionen Archivieren/Zurückholen */
const MAX_BULK_IDS = 200;

function mountApi(app: Hono, quine: Quine, actorOf: (c: Context) => Actor, annotate: (c: Context, note: AuditAnnotation) => void): void {
  const { storage, tasks, plugins } = quine;
  const { taskView, taskViews, withRunUsage, project: projectDetail, projectSettings, queue } = createReadModel(quine);
  const api = new Hono();
  // Wer legt an bzw. entscheidet? Mit auth-Plugin zählt die Sitzung (das Feld `by` im Body wird ignoriert, niemand
  // unterschreibt für andere); ohne Plugin bleibt `by` aus dem Body, und Aufgaben bekommen `createdBy: "system"`.
  const createdByOf = (c: Context): string => actorOf(c).id;
  const deciderOf = (c: Context, bodyBy: string): string => (quine.auth ? actorOf(c).id : bodyBy);
  const { access } = quine;
  // Sichtbarkeit (Entscheidung 0038): Listen zeigen nur Projekte mit Zugang. Admins sehen alles (kein Umweg über Aufgaben nötig).
  const seesAll = (actor: Actor): boolean => (actor.userRole ?? actor.role) === "admin" && actor.tokenMax === undefined;
  const taskProjects = async (): Promise<Map<string, string>> => new Map((await storage.tasks.list({})).map((t) => [t.id, t.projectId]));
  /** Filter für Pläne und Läufe: nur die von Aufgaben in Projekten mit Zugang */
  const taskFilter = async (actor: Actor): Promise<(taskId: string) => boolean> => {
    if (seesAll(actor)) return () => true;
    const map = await taskProjects();
    return (taskId) => {
      const projectId = map.get(taskId);
      return projectId !== undefined && access.canSee(actor, projectId);
    };
  };
  /** Fehler, wenn der Benutzer in dem Projekt das Recht nicht hat (404 ohne Zugang, 403 sonst); `undefined`: erlaubt */
  const denial = (actor: Actor, right: Right, projectId: string, what: string, id: string): ApiError | undefined => denialOf(access, actor, right, projectId, what, id);

  // ---- WebSocket-Ticket (die Web-UI holt es über ihren Server, der das UI-Token kennt)
  // Mit Sitzung hängt das Ticket (und die Verbindung) an ihr: Abmelden, Sperre oder Ablauf schließen die Verbindung.
  api.post("/events-ticket", (c) => {
    const actor = actorOf(c);
    return c.json(quine.tickets.issue(actor.sessionId === undefined ? {} : { sessionId: actor.sessionId, userId: actor.id }));
  });

  // ---- Anmeldung, Benutzer (Entscheidung 0017)
  const authService = (): NonNullable<Quine["auth"]> => {
    if (!quine.auth) throw new ApiError(404, "auth_disabled", "Es ist kein auth-Plugin aktiv");
    return quine.auth;
  };
  api.get("/auth/providers", async (c) => c.json(quine.auth ? quine.auth.providers() : []));
  api.post("/auth/:provider/start", async (c) => {
    const { callbackUrl } = await readBody(c, authStartBody);
    return c.json(await authService().start(c.req.param("provider"), callbackUrl));
  });
  api.post("/auth/:provider/complete", async (c) => {
    const { input, callbackUrl } = await readBody(c, authCompleteBody);
    let socket: string | undefined;
    try {
      socket = getConnInfo(c).remote.address;
    } catch {
      // ohne Socket (z. B. Tests über app.request): Quelle unbekannt
    }
    const source = sourceOf(c.req.header("x-forwarded-for"), socket, quine.config.trustProxy);
    return c.json(await authService().complete(c.req.param("provider"), input, callbackUrl, source));
  });
  api.get("/me", async (c) => {
    const actor = actorOf(c);
    const { actions, required } = uiActions(quine.auth ? actor.role : undefined);
    // Rechte je Projekt (Entscheidung 0038): nur Projekte mit Zugang; `actions`/`requiredRoles` bleiben für die Web-UI wie bisher global
    const projects: Record<string, { role: ProjectRole; rights: Right[]; actions: Record<string, boolean> }> = {};
    for (const p of await storage.projects.list()) {
      const role = access.roleIn(actor, p.id);
      if (role === "none") continue;
      projects[p.id] = { role, rights: access.rightsIn(actor, p.id), actions: uiActions(quine.auth ? role : undefined).actions };
    }
    const notice = actor.role === "admin" && quine.projectRoles.migration()?.notice === true;
    return c.json({
      ...(quine.auth ? await quine.auth.me(actor) : { ...actor }),
      actions,
      requiredRoles: required,
      projects,
      globalRights: access.globalRights(actor),
      ...(notice ? { roleMigrationNotice: true } : {}),
    });
  });
  api.post("/auth/logout", async (c) => {
    const token = c.req.header("x-quine-session")?.trim();
    if (quine.auth && token) await quine.auth.logout(token);
    return c.body(null, 204);
  });
  api.get("/users", async (c) => c.json(await authService().listUsers()));
  // Ohne auth-Plugin leer (alle Aufrufer sind `system`). Schlanke Liste für die Anzeige von `createdBy`/`approval.by`.
  api.get("/users/names", async (c) => c.json(quine.auth ? await quine.auth.userNames() : []));
  // Lokale Benutzer (Entscheidung 0023): Einmalpasswörter stehen nur in dieser einen Antwort, nie im Log.
  const localService = (): NonNullable<Quine["credentials"]> => {
    if (!quine.auth || !quine.credentials) throw new ApiError(404, "local_disabled", "Das Plugin auth-local ist nicht aktiv");
    return quine.credentials;
  };
  api.post("/users", async (c) => {
    const body = await readBody(c, newLocalUser);
    const { user, oneTimePassword } = await localService().createUser(body);
    annotate(c, { target: { type: "user", id: user.id }, detail: `Rolle ${user.role}` }); // nie das Einmalpasswort
    c.header("Cache-Control", "no-store");
    return c.json({ user: { id: user.id, login: body.login.trim().toLowerCase(), displayName: user.displayName, role: user.role, disabled: user.disabled, createdAt: user.createdAt }, oneTimePassword, mustChange: true }, 201);
  });
  api.post("/users/:id/password-reset", async (c) => {
    const { oneTimePassword } = await localService().resetPassword(c.req.param("id"));
    c.header("Cache-Control", "no-store");
    return c.json({ oneTimePassword, mustChange: true });
  });
  api.post("/auth/local/password", async (c) => {
    const { oldPassword, newPassword } = await readBody(c, passwordBody);
    const actor = actorOf(c);
    await localService().changePassword(actor.id, oldPassword, newPassword, actor.sessionId);
    c.header("Cache-Control", "no-store");
    return c.body(null, 204);
  });
  api.patch("/users/:id", async (c) => c.json(await authService().updateUser(c.req.param("id"), await readBody(c, userPatch))));
  // Hinweis zur einmaligen Übernahme member → maintainer (Entscheidung 0038, Abschnitt 6) quittieren
  api.post("/role-migration/ack", async (c) => {
    await acknowledgeRoleMigration(quine.projectRoles);
    return c.body(null, 204);
  });

  // ---- API-Tokens (Entscheidung 0032): eigene Tokens; `admin` sieht und widerruft alle. Das Token steht nur in der Antwort von POST.
  const tokenStore = (): NonNullable<Quine["apiTokens"]> => {
    if (!quine.apiTokens) throw new ApiError(404, "auth_disabled", "API-Tokens gibt es nur mit einem auth-Plugin");
    return quine.apiTokens;
  };
  api.get("/api-tokens", async (c) => c.json(await tokenStore().list(actorOf(c))));
  api.post("/api-tokens", async (c) => {
    const created = await tokenStore().create(actorOf(c), await readBody(c, createTokenBody));
    annotate(c, { target: { type: "token", id: created.info.id }, detail: `Höchstrolle ${created.info.role}` }); // die Token-ID, nie das Token
    c.header("Cache-Control", "no-store");
    return c.json({ token: created.token, info: created.info }, 201);
  });
  api.delete("/api-tokens/:id", async (c) => {
    await tokenStore().revoke(actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  // ---- Chat-Konten (Entscheidung 0042): eigene Konten; der Einmalcode steht nur in der Antwort von POST und gilt 10 Minuten, einmal
  const chatAccounts = (): NonNullable<Quine["chatAccounts"]> => {
    if (!quine.auth || !quine.chatAccounts.available) throw new ApiError(404, "auth_disabled", "Chat-Konten gibt es nur mit einem auth-Plugin");
    return quine.chatAccounts;
  };
  api.get("/chat/accounts", async (c) => c.json(await chatAccounts().list(actorOf(c).id)));
  api.post("/chat/bind-code", async (c) => {
    // Ein API-Token mit eingeschränkter Höchstrolle darf keinen Code ausgeben: Das gebundene Chat-Konto handelt mit der vollen Benutzerrolle.
    if (actorOf(c).tokenMax !== undefined) throw forbidden();
    const { service } = await readBody(c, chatBindBody);
    const issued = await chatAccounts().issueCode(actorOf(c).id, service);
    annotate(c, { target: { type: "chat-account", id: service }, detail: `Dienst ${service}` }); // nie der Code
    c.header("Cache-Control", "no-store");
    return c.json({ service, code: issued.code, expiresAt: issued.expiresAt }, 201);
  });
  api.delete("/chat/accounts/:id", async (c) => {
    const actor = actorOf(c);
    const removed = await chatAccounts().unbind(actor.id, c.req.param("id"), (actor.userRole ?? actor.role) === "admin" && actor.tokenMax === undefined);
    annotate(c, { target: { type: "chat-account", id: removed.id }, detail: `Dienst ${removed.service}` });
    return c.body(null, 204);
  });

  // ---- Audit-Log: Admins sehen alles, alle anderen mit dem Recht `audit.view` nur Einträge ihrer Projekte; Einträge ohne Projekt nur Admins
  const auditVisible = (actor: Actor): ((entry: AuditEntry) => boolean) => (entry) =>
    entry.projectId === undefined ? actor.role === "admin" : access.can(actor, "audit.view", entry.projectId);
  const auditFilter = (q: z.infer<typeof auditQuery>): AuditFilter => ({
    ...(q.from === undefined ? {} : { from: q.from }),
    ...(q.to === undefined ? {} : { to: q.to }),
    ...(q.actor ? { actor: q.actor } : {}),
    ...(q.projectId ? { projectId: q.projectId } : {}),
    ...(q.action ? { action: q.action } : {}),
    ...(q.result === undefined ? {} : { result: q.result }),
  });
  api.get("/audit", async (c) => {
    const q = query(c, auditQuery);
    const page = await quine.audit.list(auditFilter(q), { limit: q.limit, ...(q.cursor === undefined ? {} : { cursor: q.cursor }), visible: auditVisible(actorOf(c)) });
    return c.json(page);
  });
  // CSV-Export mit denselben Filtern: höchstens AUDIT_EXPORT_MAX_ROWS Zeilen (Kopfzeile X-Audit-Truncated bei Kürzung); der Export selbst wird protokolliert
  api.get("/audit/export", async (c) => {
    const actor = actorOf(c);
    const q = query(c, auditQuery);
    const filter = auditFilter(q);
    const rows: AuditEntry[] = [];
    let truncated = false;
    for await (const { entry } of quine.audit.scan(filter, auditVisible(actor))) {
      if (rows.length >= AUDIT_EXPORT_MAX_ROWS) {
        truncated = true;
        break;
      }
      rows.push(entry);
    }
    await quine.audit.record({ actor: auditActorOf(actor), action: "audit.export", target: { type: "audit", id: "" }, result: "ok", status: 200, detail: `${rows.length} Zeilen${truncated ? " (gekürzt)" : ""}${describeBody(filter) ? `; Filter: ${describeBody(filter)}` : ""}` });
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="audit-log-${quine.now().toISOString().slice(0, 10)}.csv"`);
    c.header("Cache-Control", "no-store");
    if (truncated) c.header("X-Audit-Truncated", "true");
    return c.body(auditCsv(rows));
  });

  // ---- Gespeicherte Ansichten (Board, Archiv): immer nur die eigenen; ohne auth-Plugin gibt es sie nicht (404)
  const viewStore = (): NonNullable<Quine["savedViews"]> => {
    if (!quine.savedViews) throw new ApiError(404, "auth_disabled", "Gespeicherte Ansichten gibt es nur mit einem auth-Plugin");
    return quine.savedViews;
  };
  api.get("/views/saved", async (c) => {
    const scope = c.req.query("scope");
    if (scope !== undefined && !(VIEW_SCOPES as readonly string[]).includes(scope)) throw new ApiError(400, "invalid_scope", "scope: board oder archive");
    return c.json(await viewStore().list(actorOf(c), scope as (typeof VIEW_SCOPES)[number] | undefined));
  });
  api.post("/views/saved", async (c) => c.json(await viewStore().create(actorOf(c), await readBody(c, createViewBody)), 201));
  api.patch("/views/saved/:id", async (c) => c.json(await viewStore().update(actorOf(c), c.req.param("id"), await readBody(c, patchViewBody))));
  api.delete("/views/saved/:id", async (c) => {
    await viewStore().remove(actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  // ---- Agenten (Entscheidung 0036, Baustein A)
  mountAgents(api, quine, actorOf);
  mountEvidence(api, quine, actorOf, { readBody, annotate });
  mountAnalyzer(api, quine, actorOf, { annotate });
  mountAutomations(api, quine, actorOf, { readBody, annotate });
  mountMcp(api, quine, actorOf);
  mountAgentSecrets(api, quine, actorOf, { annotate });
  // Weitere Repos des Projekts (Entscheidung 0039, Baustein A); nur Admin, die Web-UI folgt mit Baustein C
  api.get("/projects/:id/repos", async (c) => {
    const id = c.req.param("id");
    const project = await storage.projects.get(id);
    if (!project) throw notFound("Projekt", id);
    return c.json({ projectId: id, mainRepoId: mainRepoId(project.repoUrl), repos: await quine.repos.list(id), limit: MAX_EXTRA_REPOS });
  });
  api.put("/projects/:id/repos", async (c) => {
    const id = c.req.param("id");
    const project = await storage.projects.get(id);
    if (!project) throw notFound("Projekt", id);
    const body = await readBody(c, z.object({ repos: z.array(z.record(z.unknown())) }).strict());
    try {
      const repos = await quine.repos.replace(project, body.repos);
      quine.log.info("Weitere Repos gespeichert", { projectId: id, count: repos.length, by: actorOf(c).id });
      return c.json({ projectId: id, mainRepoId: mainRepoId(project.repoUrl), repos, limit: MAX_EXTRA_REPOS });
    } catch (error) {
      if (error instanceof ReposProblem) throw new ApiError(400, "repos_invalid", error.message, { problems: error.problems });
      throw error;
    }
  });
  // Verbindungstest (Baustein C): rein lesend, ein Ergebnis je Repo; `id` prüft nur dieses Repo, ohne `id` alle (Haupt-Repo zuerst)
  api.post("/projects/:id/repos/check", async (c) => {
    const id = c.req.param("id");
    const project = await storage.projects.get(id);
    if (!project) throw notFound("Projekt", id);
    const body = await readBody(c, z.object({ id: z.string().max(100).optional() }).strict(), true);
    const mainId = mainRepoId(project.repoUrl);
    const all = [{ id: mainId, repoUrl: project.repoUrl, scmPlugin: project.scmPlugin }, ...(await quine.repos.list(id)).map((r) => ({ id: r.id, repoUrl: r.repoUrl, scmPlugin: r.scmPlugin, base: r.base }))];
    const wanted = body.id === undefined ? all : all.filter((r) => r.id === body.id);
    if (wanted.length === 0) throw new ApiError(400, "unknown_repo", `Repo ${body.id ?? ""} gehört nicht zum Projekt`);
    const results = await Promise.all(wanted.map((r) => quine.checkRepo(r)));
    return c.json({ projectId: id, results });
  });
  mountNotifications(api, quine, actorOf);
  mountSkills(api, quine, actorOf);

  // ---- Projekte
  api.get("/projects", async (c) => c.json((await storage.projects.list()).filter((p) => access.canSee(actorOf(c), p.id))));
  api.post("/projects", async (c) => {
    const created = await tasks.createProject(await readBody(c, newProject));
    annotate(c, { target: { type: "project", id: created.id }, projectId: created.id });
    return c.json(created, 201);
  });
  api.get("/projects/:id", async (c) => c.json(await projectDetail(c.req.param("id"))));
  api.patch("/projects/:id", async (c) => c.json(await tasks.updateProject(c.req.param("id"), await readBody(c, projectPatch))));

  api.get("/projects/:id/settings", async (c) => c.json(await projectSettings(c.req.param("id"))));
  // Bekannte Wackler des Projekts (flaky.json): Name, erstes/letztes Auftreten, Zähler; nur lesend
  api.get("/projects/:id/flaky-tests", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    return c.json({ projectId: id, entries: await quine.flaky.list(id) });
  });
  // Kosten (Entscheidung 0035): Übersicht nach Tag, Stufe und Modell; Tage JJJJ-MM-TT in UTC, `to` schließt den Tag ein
  api.get("/projects/:id/usage", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    const range = query(c, usageRange);
    if (range.from !== undefined && range.to !== undefined && range.from > range.to) throw new ApiError(400, "invalid_request", "from liegt nach to");
    const records = await quine.runUsage.list({ projectId: id });
    const usage = aggregate(records, range);
    const runAgents = quine.runAgents.entries();
    const attributed = attribute(records, (runId) => runAgents[runId]);
    const agentUsage = aggregateByAgent(attributed, range);
    const byRole = aggregateByRole(attributed, range);
    const topTasks = await Promise.all(usage.topTasks.map(async (t) => ({ ...t, title: (await storage.tasks.get(t.taskId))?.title ?? null })));
    return c.json({ projectId: id, ...usage, topTasks, byRole, ...agentUsage });
  });
  // Statistik je Stufe: Anzahl, Erfolgsquote, Median/p90-Dauer und Kosten der beendeten Läufe der letzten `days` Tage (gleitendes Fenster)
  api.get("/projects/:id/stage-stats", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    const { days } = query(c, stageStatsQuery);
    const baselineDays = days < 30 ? 30 : undefined;
    const projectTasks = await storage.tasks.list({ projectId: id });
    const runs = (await Promise.all(projectTasks.map((t) => storage.runs.list({ taskId: t.id })))).flat();
    const usage = await quine.runUsage.list({ projectId: id });
    const stages = aggregateStageStats(runs, usage, { now: new Date(), days, ...(baselineDays === undefined ? {} : { baselineDays }) });
    return c.json({ projectId: id, days, stages });
  });
  // Qualitäts-Scorecard: Gesundheitswert je Tag der letzten 30 Tage (aus: `enabled: false`, nichts gelesen)
  api.get("/projects/:id/quality", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    await quine.settings.load();
    return c.json({ projectId: id, ...(await quine.quality.projectHistory(id)) });
  });
  // Projektwissen (Entscheidung 0033, Baustein B): aktive Regeln mit Wirkung (Treffer davor/danach), nur lesend
  api.get("/projects/:id/learning", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    return c.json(learningOverviewSchema.parse(await quine.learning.overview(id)));
  });
  // Trefferquote der Reviews (Entscheidung 0033/0036): Kennzahlen je Woche und je Reviewer-Agent, nur lesend
  api.get("/projects/:id/review-stats", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    const raw = c.req.query("weeks");
    const parsed = raw === undefined ? DEFAULT_STATS_WEEKS : Number(raw);
    const weeks = Number.isInteger(parsed) ? Math.min(MAX_STATS_WEEKS, Math.max(1, parsed)) : DEFAULT_STATS_WEEKS;
    const names = new Map(quine.agents.effectiveCached(id).map((a) => [a.id, a.name] as const));
    return c.json(reviewStatsOverviewSchema.parse({ projectId: id, ...(await quine.reviewStats.overview(id, weeks, (agentId) => names.get(agentId) ?? agentId)) }));
  });
  // Verlauf der Änderungen an prompts.* (wer, wann; nie der Text), neueste zuerst
  api.get("/projects/:id/settings/history", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    return c.json({ projectId: id, entries: await quine.settings.historyOf(id) });
  });
  // `planning.split = suggest` nur, wenn der Tracker des Projekts Teil-Tickets anlegen kann (Entscheidung 0040): sonst 400 mit Hinweis
  const assertSplitCanBeEnabled = async (projectId: string, values: Record<string, unknown>): Promise<void> => {
    if (values["planning.split"] !== "suggest") return;
    const project = await storage.projects.get(projectId);
    if (project) await quine.taskSplits.assertCanEnable(project);
  };
  api.patch("/projects/:id/settings", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    const body = await readBody(c, z.record(z.unknown()));
    // Alles oder nichts: erst beide Teile vollständig prüfen, dann schreiben (Projektfelder, danach settings.json).
    const fieldKeys = Object.keys(projectPatch.shape);
    const fields = projectPatch.parse(Object.fromEntries(Object.entries(body).filter(([k]) => fieldKeys.includes(k))));
    const values = quine.settings.parseProjectValues(Object.fromEntries(Object.entries(body).filter(([k]) => !fieldKeys.includes(k))));
    tasks.checkProjectPatch(fields);
    await assertSplitCanBeEnabled(id, values);
    if (Object.keys(fields).length > 0) await tasks.updateProject(id, fields);
    if (Object.keys(values).length > 0) await quine.settings.updateProjectValues(id, values, actorOf(c));
    return c.json(await projectSettings(id));
  });

  // Vorschau der Branch-Vorlage mit einem Beispiel-Ticket (noch nicht gespeichertes Template); Fehler als Text, nicht als HTTP-Fehler
  api.post("/projects/:id/branch-preview", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    const { template } = await readBody(c, z.object({ template: z.string().max(1000) }));
    const error = validateTemplate(template, SAMPLE_BRANCH_VARS as unknown as Record<string, unknown>);
    if (error) return c.json({ ok: false, error });
    const result = buildBranchName({ template, vars: SAMPLE_BRANCH_VARS, taskId: SAMPLE_BRANCH_VARS.task.id });
    return c.json({ ok: true, branch: result.name, ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}) });
  });

  // ---- Projektrollen (Entscheidung 0038, Abschnitt 2): Maintainer vergeben bis maintainer, Admins alles; Verlauf lesbar
  const memberRows = async (projectId: string): Promise<Record<string, unknown>[]> => {
    const users = await authService().userRoles();
    return users.map((u) => {
      const projectRole = quine.projectRoles.roleOf(u.id, projectId) ?? null;
      return { userId: u.id, displayName: u.displayName, disabled: u.disabled, globalRole: u.role, projectRole, effectiveRole: effectiveRole({ id: u.id, role: u.role }, projectRole ?? undefined) };
    });
  };
  const roleBody = z.object({ role: z.enum(PROJECT_ROLES as [ProjectRole, ...ProjectRole[]]) }).strict();
  const memberTarget = async (projectId: string, userId: string): Promise<{ id: string; displayName: string; role: Role }> => {
    const user = (await authService().userRoles()).find((u) => u.id === userId);
    if (!user) throw notFound("Benutzer", userId);
    // Ein Admin ist überall Admin: Eine Projektrolle für ihn hätte keine Wirkung (und ein Maintainer soll ihn nicht anfassen)
    if (user.role === "admin") throw new ApiError(409, "admin_has_all_rights", "Ein Admin ist in jedem Projekt Admin: Für ihn gibt es keine Projektrolle");
    return user;
  };
  api.get("/projects/:id/members", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    return c.json({ projectId: id, members: await memberRows(id) });
  });
  api.get("/projects/:id/members/history", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    const names = new Map((await authService().userRoles()).map((u) => [u.id, u.displayName]));
    return c.json({ projectId: id, entries: quine.projectRoles.history(id).map((e) => ({ ...e, userName: names.get(e.userId) ?? e.userId })) });
  });
  api.put("/projects/:id/members/:userId", async (c) => {
    const id = c.req.param("id");
    const actor = actorOf(c);
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    const { role } = await readBody(c, roleBody);
    // Obergrenze: ein Maintainer vergibt höchstens maintainer; die Grenze gilt für die wirksame Rolle im Projekt (Token-Grenze eingerechnet)
    const ceiling = access.roleIn(actor, id) === "admin" ? "admin" : (grantCeilingOf("members.manage") ?? "maintainer");
    if (rankOf(role) > rankOf(ceiling)) throw new ApiError(403, "role_too_high", `Ein Maintainer vergibt höchstens die Rolle ${ceiling}`);
    const target = await memberTarget(id, c.req.param("userId"));
    const change = await quine.projectRoles.set(id, target.id, role, actor);
    if (change) quine.log.info("Projektrolle geändert", { project: id, user: target.id, from: change.from, to: change.to, by: actor.id });
    return c.json((await memberRows(id)).find((r) => r["userId"] === target.id));
  });
  api.delete("/projects/:id/members/:userId", async (c) => {
    const id = c.req.param("id");
    const actor = actorOf(c);
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
    const target = await memberTarget(id, c.req.param("userId"));
    const change = await quine.projectRoles.remove(id, target.id, actor);
    if (change) quine.log.info("Projektrolle entfernt", { project: id, user: target.id, from: change.from, by: actor.id });
    return c.body(null, 204);
  });

  // ---- Aufgaben
  api.get("/tasks", async (c) => {
    const q = query(c, taskListQuery);
    // Die System-Aufgabe des Lernlaufs (Entscheidung 0033) ist nie sichtbar
    const actor = actorOf(c);
    const list = filterTasks((await storage.tasks.list(q.projectId ? { projectId: q.projectId } : {})).filter((t) => !isSystemTask(t) && access.canSee(actor, t.projectId)), q);
    // Views (Läufe, Einstellungen) erst für die vorgefilterte Menge.
    let views = filterViews(await taskViews(storage, list), q);
    // Ohne Seiten und Sortierung bleibt die Reihenfolge des Speichers wie bisher.
    if (isPaged(q) || q.sort !== undefined || q.dir !== undefined) {
      const names = q.sort === "project" ? new Map((await storage.projects.list()).map((p) => [p.id, p.name])) : undefined; // nur Namen für die Sortierung
      views = sortViews(views, q, (id) => names?.get(id) ?? id);
    }
    return c.json(isPaged(q) ? pageTasks(views, q) : views);
  });
  api.post("/tasks", async (c) => {
    const created = await tasks.createTask(await readBody(c, newTask), createdByOf(c));
    annotate(c, { target: { type: "task", id: created.id }, projectId: created.projectId });
    return c.json(await taskView(storage, created), 201);
  });
  api.get("/tasks/:id", async (c) => {
    const task = await storage.tasks.get(c.req.param("id"));
    if (!task || isSystemTask(task)) throw notFound("Aufgabe", c.req.param("id"));
    const view = await taskView(storage, task);
    // Zuständigkeit aus CODEOWNERS: nur bei `owners.mode` ≠ off (sonst fehlt das Feld ganz)
    const owners = await quine.owners.viewFor(task).catch(() => undefined);
    return c.json(owners === undefined ? view : { ...view, owners });
  });
  // Herkunft aus dem Chat (Entscheidung 0042, Baustein F): nur Dienst, Kanal, direct; liest nur
  api.get("/tasks/:id/chat", async (c) => {
    const task = await storage.tasks.get(c.req.param("id"));
    if (!task || isSystemTask(task)) throw notFound("Aufgabe", c.req.param("id"));
    return c.json({ origin: (await quine.chat.originOf(task.id)) ?? null });
  });
  api.post("/tasks/:id/cancel", async (c) =>
    c.json(await taskView(storage, await tasks.cancelTask(c.req.param("id"), (await readBody(c, reasonBody, true)).reason))),
  );
  api.post("/tasks/:id/retry", async (c) => {
    const { override } = await readBody(c, retryBody, true);
    return c.json(await taskView(storage, await tasks.retryTask(c.req.param("id"), undefined, override)));
  });
  api.post("/tasks/:id/request-changes", async (c) => {
    const { comment, override } = await readBody(c, requestChangesBody);
    const { task, prCommented } = await tasks.requestChanges(c.req.param("id"), comment, undefined, override);
    return c.json({ task: await taskView(storage, task), prCommented });
  });
  // Reiter „Änderungen“: Diff, Befunde an der Zeile, CI (siehe review-diff.ts)
  api.get("/tasks/:id/changes", async (c) => {
    const task = await storage.tasks.get(c.req.param("id"));
    if (!task || isSystemTask(task)) throw notFound("Aufgabe", c.req.param("id"));
    return c.json(await quine.changes.view(task));
  });
  // Mergen in Quine (Recht pr.merge): dieselben Prüfungen wie beim Auto-Merge; `by` ist immer die Sitzung
  api.post("/tasks/:id/merge", async (c) => {
    const { heads } = await readBody(c, mergeBody, true);
    const task = await storage.tasks.get(c.req.param("id"));
    if (!task || isSystemTask(task)) throw notFound("Aufgabe", c.req.param("id"));
    const result = await quine.changes.merge(task, actorOf(c).id, heads);
    annotate(c, { target: { type: "task", id: task.id }, detail: result.kind === "merged" ? `PR ${result.merged.map((m) => `#${m.number}`).join(", ")}` : `abgelehnt: ${result.code}` });
    if (result.kind === "blocked") {
      const link = result.pullRequest === undefined ? "" : ` Pull Request: ${result.pullRequest.url}`;
      throw new ApiError(409, "merge_blocked", `${result.text}${link}`);
    }
    return c.json({ merged: result.merged, task: await taskView(storage, (await storage.tasks.get(task.id)) ?? task) });
  });
  // Abhängigkeit ignorieren (Entscheidung 0028): Recht wie Freigeben, `by` aus der Sitzung
  api.post("/tasks/:id/ignore-dependency", async (c) => {
    const body = await readBody(c, ignoreDependencyBody);
    const before = await storage.tasks.get(c.req.param("id"));
    const task = await tasks.ignoreDependency(c.req.param("id"), body.dependencyId, deciderOf(c, body.by));
    // Neu ignoriert nach dem Plan: wie beim Schließen eines Blockers prüfen, ob der Plan veraltet ist (Regel 4 der Entscheidung 0028).
    // Ein Fehler hier macht das gespeicherte Ignorieren nicht rückgängig: melden, trotzdem antworten.
    if (!(before?.ignoredDependencies ?? []).includes(body.dependencyId)) {
      try {
        await quine.intake.checkStalePlan(task, [body.dependencyId]);
      } catch (error) {
        quine.reportError(error, "api");
      }
    }
    return c.json(await taskView(storage, (await storage.tasks.get(task.id)) ?? task));
  });
  api.post("/tasks/:id/start", async (c) => c.json(await taskView(storage, await tasks.startTask(c.req.param("id")))));
  // Klärung im Ticket (Entscheidung 0034): dieselbe Prüfung wie im Ticket läuft im Dienst (Status, Runde, Nummern, Längen, Entschärfung).
  // Berechtigung: In der Web-UI entscheidet das Recht task.answer (roles.ts, Middleware). Im Ticket gilt für Logins mit Konto dasselbe Recht
  // (ticket-identity.ts, Entscheidung 0038 Baustein C); für Logins ohne Konto die Liste requesters ∪ approvers.
  api.get("/tasks/:id/clarification", async (c) => {
    const task = await storage.tasks.get(c.req.param("id"));
    if (!task) throw notFound("Aufgabe", c.req.param("id"));
    const view = await quine.clarifications.view(task);
    if (!view) return c.json(null);
    // canAnswer ist nur ein Anzeigehinweis für die Web-UI (Antwortfeld und Schaltflächen); die Rolle der Antwort-Routen gilt serverseitig weiter
    const canAnswer = access.can(actorOf(c), "task.answer", task.projectId);
    return c.json({ ...view, canAnswer });
  });
  // Folge-Ticket für offene Review-Befunde (`review.followUps`): Entwurf lesen, anlegen, verwerfen. `canDecide` ist nur ein Anzeigehinweis.
  const followUpTask = async (id: string): Promise<Task> => {
    const task = await storage.tasks.get(id);
    if (!task || isSystemTask(task)) throw notFound("Aufgabe", id);
    return task;
  };
  api.get("/tasks/:id/follow-up", async (c) => {
    const task = await followUpTask(c.req.param("id"));
    const entry = await quine.reviewFollowUps.view(task.id);
    return c.json(entry === undefined ? null : { ...entry, canDecide: access.can(actorOf(c), "plan.approve", task.projectId) });
  });
  api.post("/tasks/:id/follow-up/create", async (c) => {
    const task = await followUpTask(c.req.param("id"));
    const entry = await quine.reviewFollowUps.create(task.id, auditActorOf(actorOf(c)));
    annotate(c, { target: { type: "task", id: task.id }, detail: entry.ticket === undefined ? "" : `Folge-Ticket ${entry.ticket.externalId}` });
    return c.json(entry);
  });
  api.post("/tasks/:id/follow-up/dismiss", async (c) => {
    const task = await followUpTask(c.req.param("id"));
    const entry = await quine.reviewFollowUps.dismiss(task.id, auditActorOf(actorOf(c)));
    annotate(c, { target: { type: "task", id: task.id }, detail: "Folge-Ticket verworfen" });
    return c.json(entry);
  });
  api.post("/tasks/:id/answers", async (c) => {
    const { answers } = await readBody(c, answersBody);
    const id = c.req.param("id");
    await requireTask(quine, id);
    await quine.clarifications.answerFromWeb(id, { answers, by: actorOf(c).displayName });
    return c.json(await taskView(storage, (await storage.tasks.get(id)) as Task));
  });
  api.post("/tasks/:id/proceed", async (c) => {
    const id = c.req.param("id");
    await requireTask(quine, id);
    await quine.clarifications.proceedFromWeb(id, actorOf(c).displayName);
    return c.json(await taskView(storage, (await storage.tasks.get(id)) as Task));
  });
  api.post("/tasks/:id/abort", async (c) => {
    const id = c.req.param("id");
    const task = await storage.tasks.get(id);
    if (!task) throw notFound("Aufgabe", id);
    if (task.status !== "waiting-for-info") throw new ApiError(409, "invalid_state", `Die Aufgabe ist im Status ${task.status}: Abbrechen der Rückfrage geht nur in „Rückfrage“`);
    return c.json(await taskView(storage, await tasks.cancelTask(id, `abgebrochen in der Web-UI (${actorOf(c).displayName})`)));
  });
  api.post("/tasks/:id/pause", async (c) => {
    await tasks.pauseTask(c.req.param("id"), actorOf(c).displayName);
    return c.json(await taskView(storage, (await storage.tasks.get(c.req.param("id"))) as Task));
  });
  api.post("/tasks/:id/resume", async (c) => {
    await tasks.resumeTask(c.req.param("id"));
    return c.json(await taskView(storage, (await storage.tasks.get(c.req.param("id"))) as Task));
  });
  api.post("/tasks/:id/archive", async (c) => {
    await tasks.archiveTask(c.req.param("id"), actorOf(c).displayName);
    return c.json(await taskView(storage, (await storage.tasks.get(c.req.param("id"))) as Task));
  });
  api.post("/tasks/:id/unarchive", async (c) => {
    await tasks.restoreTask(c.req.param("id"), actorOf(c).displayName);
    return c.json(await taskView(storage, (await storage.tasks.get(c.req.param("id"))) as Task));
  });
  // Sammelaktionen: Teilerfolg, kein Alles-oder-nichts; je ID `ok` oder Fehler
  const bulk = (action: "archive" | "unarchive") => async (c: Context): Promise<Response> => {
    const body = await readBody(c, z.object({ ids: z.array(z.string().min(1)).min(1).max(MAX_BULK_IDS) }));
    const by = actorOf(c).displayName;
    const results: { id: string; ok: boolean; error?: { code: string; message: string } }[] = [];
    for (const id of [...new Set(body.ids)]) {
      try {
        const task = await storage.tasks.get(id);
        const denied = task ? denial(actorOf(c), "task.manage", task.projectId, "Aufgabe", id) : undefined;
        if (denied) throw denied;
        await (action === "archive" ? tasks.archiveTask(id, by) : tasks.restoreTask(id, by));
        results.push({ id, ok: true });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        results.push({ id, ok: false, error: { code: error.code, message: error.message } });
      }
    }
    return c.json({ results });
  };
  api.post("/tasks/archive", bulk("archive"));
  api.post("/tasks/unarchive", bulk("unarchive"));
  api.get("/tasks/:id/plans", async (c) => {
    await requireTask(quine, c.req.param("id"));
    return c.json(await storage.plans.list({ taskId: c.req.param("id") }));
  });
  api.get("/tasks/:id/runs", async (c) => {
    await requireTask(quine, c.req.param("id"));
    // build-Läufe tragen die Zusammenfassung der Artefakte (Anzahl, Summe) bzw. den Marker „gelöscht“ für die Laufkarte
    const runs = await Promise.all(
      (await storage.runs.list({ taskId: c.req.param("id") })).map(async (run) => {
        const base = { ...run, ...quine.runAgents.get(run.id) };
        if (run.phase !== "build") return base;
        const artifacts = await quine.artifacts.usage(run.id);
        return { ...base, ...(artifacts ? { artifacts } : quine.pruned.get(run.id)?.artifacts ? { artifactsDeleted: true } : {}) };
      }),
    );
    return c.json(await withRunUsage(runs));
  });

  // ---- Pläne
  api.get("/plans", async (c) => {
    const q = query(c, z.object({ taskId: z.string().optional() }));
    const sees = await taskFilter(actorOf(c));
    return c.json((await storage.plans.list(q.taskId ? { taskId: q.taskId } : {})).filter((p) => sees(p.taskId)));
  });
  api.get("/plans/:id", async (c) => {
    const plan = await storage.plans.get(c.req.param("id"));
    if (!plan) throw notFound("Plan", c.req.param("id"));
    return c.json(plan);
  });
  // Bewertungen der Prüfer (Entscheidung 0029, Baustein C); `review` fehlt, wenn die Aufgabe keine Planprüfung hatte
  api.get("/plans/:id/reviews", async (c) => {
    const plan = await storage.plans.get(c.req.param("id"));
    if (!plan) throw notFound("Plan", c.req.param("id"));
    const review = await quine.planReviews.viewOf(plan.taskId);
    // `variants`: nur im Variantenmodus (mehrere Planer); `collecting`: Stand der Planer, solange sie noch planen
    return c.json({ review, variants: review?.variants ?? [], collecting: (await quine.planVariants.view(plan.taskId)) ?? null });
  });
  api.post("/plans/:id/approve", async (c) => {
    const body = await readBody(c, approveBody, true);
    const { variantId, ...rest } = body;
    const decision = { ...rest, by: deciderOf(c, body.by) };
    const { plan, task } = variantId === undefined ? await tasks.approvePlan(c.req.param("id"), decision) : await tasks.approveVariant(c.req.param("id"), variantId, decision);
    return c.json({ plan, task: await taskView(storage, task) });
  });
  api.post("/plans/:id/reject", async (c) => {
    const body = await readBody(c, rejectBody);
    const { plan, task } = await tasks.rejectPlan(c.req.param("id"), { ...body, by: deciderOf(c, body.by) });
    return c.json({ plan, task: await taskView(storage, task) });
  });

  // ---- Läufe
  api.get("/runs", async (c) => {
    const q = query(c, z.object({ taskId: z.string().optional(), status: runStatus.optional() }));
    const sees = await taskFilter(actorOf(c));
    return c.json((await storage.runs.list({ ...(q.taskId ? { taskId: q.taskId } : {}), ...(q.status ? { status: q.status } : {}) })).filter((run) => sees(run.taskId)).map((run) => ({ ...run, ...quine.runAgents.get(run.id) })));
  });
  api.get("/runs/:id/events", async (c) => {
    const id = c.req.param("id");
    if (!(await storage.runs.get(id))) throw notFound("Lauf", id);
    const history = await quine.history.read(id);
    // `deleted`/`historyDeleted` nur, wenn die Aufbewahrung den Verlauf gelöscht hat
    return c.json(history.deleted ? { events: history.events, truncated: history.truncated, deleted: true, historyDeleted: true } : { events: history.events, truncated: history.truncated });
  });
  // Log eines Laufs als Textdatei (der Verlauf ist schon maskiert)
  api.get("/runs/:id/log", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const history = await quine.history.read(run.id);
    return new Response(formatRunLog(run, history.events, history.truncated, history.deleted), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${logFileName(run.taskId, run.id)}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  });
  api.get("/runs/:id", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const usage = (await quine.runUsage.get(run.id)) ?? null;
    const models = usage === null ? [] : modelNames(usage);
    const view: RunView = { ...run, ...quine.runAgents.get(run.id), usage, ...(models.length > 0 ? { models } : {}), patch: await quine.patches.info(run.id) };
    const artifacts = await quine.artifacts.usage(run.id);
    if (artifacts) view.artifacts = artifacts;
    if (!view.patch && quine.pruned.get(run.id)?.patch) view.patchDeleted = true;
    if (!artifacts && quine.pruned.get(run.id)?.artifacts) view.artifactsDeleted = true;
    return c.json(view);
  });
  // Ergebnis eines Review-Laufs (Entscheidung 0022, Baustein C): Befunde oder Hinweis, liegt in review-agent.json
  api.get("/runs/:id/review", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const result = await quine.reviewAgent.resultOf(run.id);
    if (!result) throw notFound("Review", run.id);
    return c.json({ runId: run.id, taskId: run.taskId, commit: result.commit, at: result.at, findings: result.findings, checked: result.checked ?? null, notice: result.notice ?? null, fix: result.fix ?? null });
  });
  // Patch eines gescheiterten Laufs (Entscheidung 0019, Baustein A): liegt als Datei im Datenordner, nicht in der Datenbank.
  api.get("/runs/:id/patch", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const info = await quine.patches.info(run.id);
    if (!info) throw notFound("Patch", run.id);
    const stream = Readable.toWeb(quine.patches.read(run.id)) as unknown as ReadableStream<Uint8Array>;
    return new Response(stream, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(info.bytes),
        "content-disposition": `attachment; filename="quine-${run.taskId}-${run.id}.patch"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  });
  api.delete("/runs/:id/patch", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    await quine.patches.delete(run.id);
    return c.body(null, 204);
  });

  // Artefakte eines Laufs (Playwright-Berichte, Screenshots, Coverage): Dateien im Datenordner. Immer nur als Download, nie inline:
  // attachment, octet-stream, nosniff, CSP sandbox – auch für HTML und SVG. Der Pfad steht im Query, nie im Routenpfad.
  const artifactHeaders = (disposition: string, type: string, length?: number): Record<string, string> => ({
    "content-type": type,
    ...(length === undefined ? {} : { "content-length": String(length) }),
    "content-disposition": disposition,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "content-security-policy": "sandbox",
  });
  api.get("/runs/:id/artifacts", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const listing = await quine.artifacts.list(run.id);
    if (!listing) throw notFound("Artefakte", run.id);
    return c.json(listing);
  });
  api.get("/runs/:id/artifacts/file", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const path = c.req.query("path");
    if (path === undefined || path === "") throw new ApiError(400, "invalid_artifact_path", "Der Query-Parameter path ist Pflicht");
    const opened = await quine.artifacts.read(run.id, path); // 400 bei ungültigem Pfad
    if (!opened) throw notFound("Artefakt", path.slice(0, 80));
    const base = path.split("/").pop() ?? "artifact";
    const ascii = base.replace(/[^A-Za-z0-9._-]/g, "_");
    const disposition = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
    return new Response(Readable.toWeb(opened.stream) as unknown as ReadableStream<Uint8Array>, { headers: artifactHeaders(disposition, "application/octet-stream", opened.bytes) });
  });
  api.get("/runs/:id/artifacts.zip", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const zip = await quine.artifacts.zip(run.id);
    if (!zip) throw notFound("Artefakte", run.id);
    return new Response(Readable.toWeb(zip.stream) as unknown as ReadableStream<Uint8Array>, { headers: artifactHeaders(`attachment; filename="quine-${run.taskId}-${run.id}-artifacts.zip"`, "application/zip") });
  });
  // Vorschau je PR: Manifest und Bilder aus dem Satz der Artefakte. Bilder dürfen inline erscheinen, weil der Server nur PNG ausliefert
  // (Pfad unter preview/, Signatur geprüft); trotzdem nosniff, CSP sandbox, no-store.
  api.get("/runs/:id/preview", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const preview = await quine.artifacts.preview(run.id);
    if (!preview) throw notFound("Vorschau", run.id);
    return c.json(preview);
  });
  api.get("/runs/:id/preview/image", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    const path = c.req.query("path");
    if (path === undefined || path === "") throw new ApiError(400, "invalid_artifact_path", "Der Query-Parameter path ist Pflicht");
    const data = await quine.artifacts.previewImage(run.id, path);
    if (!data) throw notFound("Vorschau-Bild", path.slice(0, 80));
    return new Response(new Uint8Array(data), { headers: { "content-type": "image/png", "content-length": String(data.length), "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "sandbox" } });
  });
  api.delete("/runs/:id/artifacts", async (c) => {
    const run = await storage.runs.get(c.req.param("id"));
    if (!run) throw notFound("Lauf", c.req.param("id"));
    await quine.artifacts.delete(run.id);
    return c.body(null, 204);
  });

  // ---- Einstellungen (Entscheidung 0019, Baustein B): nur die in der UI gesetzten Werte; `null` setzt zurück
  api.get("/settings", async (c) => c.json(await quine.settings.view()));
  // Warteschlange: Worker (Plätze, belegt), laufende und wartende Aufgaben in Reihenfolge des Schedulers, je mit Grund; nur lesend
  api.get("/queue", async (c) => {
    // Sichtbarkeit (Entscheidung 0038): nur Aufgaben und Jobs aus Projekten mit Zugang
    const actor = actorOf(c);
    const view = await queue();
    if (seesAll(actor)) return c.json(view);
    const visible = await taskFilter(actor);
    const sees = (e: { projectId: string }): boolean => access.canSee(actor, e.projectId);
    return c.json({
      ...view,
      workers: view.workers.map((w) => ({ ...w, jobs: w.jobs.filter((j) => visible(j.taskId)) })),
      running: view.running.filter(sees),
      waiting: view.waiting.filter(sees),
    });
  });
  // Cockpit (Startseite): alles, was jetzt wichtig ist, in einer Antwort; Sichtbarkeit wie bei /tasks und /queue (Entscheidung 0038)
  api.get("/cockpit", async (c) => {
    const q = query(c, z.object({ projectId: z.string().min(1).optional() }));
    const actor = actorOf(c);
    if (q.projectId !== undefined && !access.canSee(actor, q.projectId)) throw notFound("Projekt", q.projectId);
    const now = new Date();
    const timeZone = serverTimeZone();
    // Done nur im Fenster (heute bzw. 24 h); Zustände vor der Planung und ohne Handlungsbedarf bleiben draußen
    const since = Math.min(now.getTime() - MERGED_WINDOW_MS, startOfDay(now, timeZone));
    const skipped = new Set<string>(["new", "triage", "approved", "rejected", "cancelled"]);
    const shown = (await storage.tasks.list(q.projectId ? { projectId: q.projectId } : {})).filter((t) => !isSystemTask(t) && access.canSee(actor, t.projectId));
    const relevant = shown.filter((t) => (t.status === "done" ? Date.parse(t.updatedAt) >= since : !skipped.has(t.status)));
    const views = await taskViews(storage, relevant);
    const runs = new Map(await Promise.all(views.filter((v) => v.status === "running").map(async (v) => [v.id, await storage.runs.list({ taskId: v.id })] as const)));
    const openQuestions = new Map(await Promise.all(views.filter((v) => v.status === "waiting-for-info").map(async (v) => [v.id, (await quine.clarifications.openNumbers(v.id)).length] as const)));
    const usage = (await quine.runUsage.list(q.projectId ? { projectId: q.projectId } : {})).filter((u) => access.canSee(actor, u.projectId));
    // Worker-Auslastung: Plätze der erreichbaren Worker, belegt nur durch Jobs sichtbarer Aufgaben (und des Projektfilters)
    const inScope = new Set(shown.map((t) => t.id));
    const workers = quine.settings.workerReports().map((w) => ({
      workerId: w.workerId,
      reachable: w.reachable,
      capacity: effectiveWorkerCapacity(w),
      jobs: w.jobs.filter((j) => inScope.has(j.taskId)).map((j) => ({ taskId: j.taskId })),
    }));
    // Modell je laufendem Lauf: gemeldete Nutzung, sonst das gesetzte Modell aus run-agent.json
    const runModels = new Map<string, string[]>();
    for (const list of runs.values()) {
      for (const r of list) {
        if (r.status !== "running") continue;
        const reported = (await quine.runUsage.get(r.id))?.models;
        const set = reported !== undefined && reported.length > 0 ? [...new Set(reported.map((m) => m.model))].sort() : [];
        const configured = quine.runAgents.get(r.id)?.model;
        const names = set.length > 0 ? set : configured ? [configured] : [];
        if (names.length > 0) runModels.set(r.id, names);
      }
    }
    // Prüfaufgaben ohne Änderung (done ohne PR, freigegebener Plan als Prüfung gekennzeichnet) sind nicht „gemergt“
    const checkOnly = new Set<string>();
    for (const v of views) {
      if (v.status !== "done" || v.pullRequest) continue;
      const plans = await storage.plans.list({ taskId: v.id });
      const plan = [...plans].reverse().find((p) => p.approval?.decision === "approved") ?? plans.at(-1);
      if (plan && (await quine.planOutcomes.isCheck(v.id, plan.id).catch(() => false))) checkOnly.add(v.id);
    }
    return c.json(buildCockpit({ now, timeZone, tasks: views, runs, openQuestions, usage, workers, runModels, checkOnly }));
  });
  api.patch("/settings", async (c) => {
    const body = await readBody(c, z.unknown());
    const projects = (body as { projects?: Record<string, Record<string, unknown>> } | null)?.projects;
    if (projects !== null && typeof projects === "object") for (const [id, values] of Object.entries(projects)) if (values !== null && typeof values === "object") await assertSplitCanBeEnabled(id, values);
    return c.json(await quine.settings.update(body, actorOf(c)));
  });
  // Kapazität (gleichzeitige Jobs) je Worker: nur im Server unter workers.<id>; null setzt zurück
  api.patch("/workers/:id/settings", async (c) => c.json(await quine.settings.setWorkerConcurrency(c.req.param("id"), await readBody(c, z.unknown()))));

  // Selbsttest des Sandbox-Netzes auf Knopfdruck: die Worker holen die Anforderung mit ihrer nächsten Abfrage (bis 60 s)
  api.post("/workers/net-check", (c) => c.json({ requestedAt: quine.settings.requestSelfTest() }, 202));

  // ---- Export (Entscheidung 0024): fertige, auf Secrets geprüfte Datei als Download; die Temp-Datei verschwindet danach, auch bei Abbruch
  api.post("/export", async (c) => {
    const result = await quine.exporter.run(await readBody(c, exportRequest), actorOf(c));
    const file = createReadStream(result.file);
    file.once("close", () => void result.remove());
    return new Response(Readable.toWeb(file) as unknown as ReadableStream<Uint8Array>, {
      headers: {
        "content-type": "application/gzip",
        "content-length": String(result.bytes),
        "content-disposition": `attachment; filename="${result.name}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        // Skills der Sammlung, die der Export wegen der Prüfung ausgelassen hat (Namen sind `[a-z0-9-]`)
        ...(result.skippedSkills.length > 0 ? { "x-quine-skipped-skills": result.skippedSkills.map((k) => k.name).join(",") } : {}),
      },
    });
  });

  // ---- Import (Entscheidung 0024): Schritt 1 nimmt die rohe gzip-Datei als Strom (kein multipart, nie als Ganzes im Speicher
  // und ohne globale Body-Grenze), Schritt 2 die Entscheidungen als JSON.
  api.post("/import/preview", async (c) => {
    if ((c.req.header("content-type") ?? "").toLowerCase().startsWith("multipart/")) {
      throw new ApiError(400, "invalid_upload", "Die Datei muss roh gesendet werden (Content-Type application/gzip), nicht als multipart-Formular");
    }
    const raw = c.req.raw.body;
    const length = c.req.header("content-length");
    const body = raw ? Readable.fromWeb(raw as unknown as import("node:stream/web").ReadableStream<Uint8Array>) : undefined;
    return c.json(await quine.importer.preview(body, length === undefined ? undefined : Number(length), actorOf(c)));
  });
  api.post("/import", async (c) => c.json(await quine.importer.apply(await readBody(c, importRequest), actorOf(c))));

  // Globale Pause (nur admin): keine neuen Jobs, laufende laufen fertig. Lesen darf jede Rolle (Banner auf allen Seiten).
  const pauseView = (): { paused: boolean; at?: string; by?: string; reason?: string } => {
    const p = quine.systemPause.get();
    return p ? { paused: true, ...p } : { paused: false };
  };
  api.get("/system/pause", (c) => c.json(pauseView()));
  api.post("/system/pause", async (c) => {
    const body = await readBody(c, z.object({ reason: z.string().trim().max(300).optional() }).strict(), true);
    const { changed } = await quine.systemPause.pause(actorOf(c).displayName, body.reason || undefined);
    if (changed) quine.hub.broadcast({ type: "system.pause", paused: true });
    return c.json(pauseView());
  });
  api.post("/system/resume", async (c) => {
    if (await quine.systemPause.resume()) quine.hub.broadcast({ type: "system.pause", paused: false });
    return c.json(pauseView());
  });
  // Verlauf der Last der Worker (24 h) für die Seite Worker; lesbar für jede Rolle wie `GET /api/settings`
  api.get("/workers/metrics", (c) => c.json({ workers: quine.workerMetrics.history() }));
  // ---- Plugins (Namen enthalten "/", deshalb Pfad von Hand zerlegen; %2F wird ebenfalls verstanden)
  // Hinweis auf neue Version (nur admin, roles.ts): Stand von Server und Workern, Vergleich mit main des Quine-Repos (höchstens alle 15 min)
  api.get("/system/version", async (c) => {
    const serverSha = quine.buildSha;
    const workers = (await quine.settings.view()).workers.map((w) => ({
      workerId: w.workerId,
      sha: w.buildSha ?? null,
      // Ältere Worker melden keinen Stand: unbekannt (null), nicht abweichend
      matchesServer: w.buildSha === undefined || serverSha === undefined ? null : sameSha(w.buildSha, serverSha),
    }));
    return c.json({ server: { sha: serverSha ?? null }, workers, update: await quine.updateCheck.check() });
  });
  api.get("/plugins", (c) => c.json(plugins.list()));
  // Letzte Änderungen eines Plugins aus dem Audit-Log (nur admin, roles.ts); Einträge enthalten nie Werte (`describeBody`)
  // (Hono-Platzhalter in der Mitte passen nur auf einen Pfadteil, Plugin-Namen enthalten „/“: eine Route, Unterscheidung am Ende des Pfads)
  api.get("/plugins/*", async (c) => {
    if (!/\/history\/?$/.test(c.req.path)) return c.json(plugins.getConfig(pluginNameFromPath(c.req.path)));
    if (actorOf(c).role !== "admin") throw new ApiError(403, "forbidden", "Der Verlauf ist nur für admin sichtbar");
    const name = pluginNameFromPath(c.req.path, "history");
    plugins.getConfig(name); // 404 bei unbekanntem Plugin
    const limit = Math.min(Math.max(1, Number.parseInt(c.req.query("limit") ?? "", 10) || 10), 50);
    const out: AuditEntry[] = [];
    for await (const { entry } of quine.audit.scan({ targetType: "plugin", targetId: name }, auditVisible(actorOf(c)))) {
      if (entry.action !== "plugin.configure" && entry.action !== "plugin.first-admin") continue;
      out.push(entry);
      if (out.length >= limit) break;
    }
    return c.json(out);
  });
  // Erster Admin (Aussperr-Schutz): nur ohne wirksames auth-Plugin (dann gilt UI-Token/QUINE_WEB_PASSWORD als Sitzung) und nur ohne Benutzer.
  api.post("/plugins/@quine/plugin-auth-local/first-admin", async (c) => {
    const { login, password } = await readBody(c, firstAdminBody);
    if (quine.auth) throw new ApiError(409, "auth_active", "Ein auth-Plugin ist schon wirksam");
    const created = await quine.firstAdmin(login, password);
    c.header("Cache-Control", "no-store");
    return c.json({ login: created.login, restartRequired: true }, 201);
  });
  // Verbindungstest eines Plugins (Gitea, GitLab; Entscheidung 0041, Baustein E): rein lesend; der Body ist leer, nur der Name im Pfad zählt
  api.post("/plugins/*", async (c) => {
    const name = pluginNameFromPath(c.req.path, "check");
    annotate(c, { target: { type: "plugin", id: name } });
    return c.json(await plugins.checkPlugin(name));
  });
  api.put("/plugins/*", async (c) => c.json(plugins.setConfig(pluginNameFromPath(c.req.path), await readBody(c, configBody))));

  app.route("/api", api);
}

function pluginNameFromPath(path: string, suffix: "check" | "config" | "history" = "config"): string {
  const rest = path.slice("/api/plugins/".length).replace(new RegExp(`/${suffix}/?$`), "");
  let name: string;
  try {
    name = decodeURIComponent(rest);
  } catch {
    throw new ApiError(400, "invalid_request", "Plugin-Name ist nicht gültig kodiert");
  }
  if (name === "" || !path.replace(/\/$/, "").endsWith(`/${suffix}`)) {
    throw new ApiError(404, "not_found", `Erwartet /api/plugins/<name>/${suffix}`);
  }
  return name;
}

async function requireTask(quine: Quine, id: string): Promise<void> {
  if (!(await quine.storage.tasks.get(id))) throw notFound("Aufgabe", id);
}

function mountWorker(app: Hono, quine: Quine, token: string): void {
  const { worker } = quine;
  const api = new Hono();
  api.use("*", bearer(token, "quine-worker"));

  api.post("/claim", async (c) => {
    const input = await readBody(c, claimBody, true);
    // Fähigkeiten des Workers (Entscheidung 0045): als Header, nicht im Body: Ältere Server lehnen unbekannte Body-Felder ab, Header ignorieren sie.
    const capabilities = (c.req.header("x-quine-capabilities") ?? "").split(",").map((v) => v.trim()).filter((v) => /^[a-z0-9-]{1,40}$/.test(v)).slice(0, 20);
    // Zugangsdaten der Agenten (Entscheidung 0048): nur über https (hinter trustProxy laut X-Forwarded-Proto) oder an erlaubte Rechner
    const requestUrl = new URL(c.req.url);
    const transport = checkTransport(
      {
        protocol: requestUrl.protocol,
        host: c.req.header("host") ?? requestUrl.host,
        forwardedProto: c.req.header("x-forwarded-proto"),
        forwarded: c.req.header("x-forwarded-for") !== undefined || c.req.header("x-forwarded-proto") !== undefined || c.req.header("forwarded") !== undefined,
        trustProxy: quine.config.trustProxy,
      },
      quine.agentSecrets.allowedHosts(),
    );
    const result = await worker.claim({ ...input, capabilities, transport });
    // Die Antwort kann Zugangsdaten enthalten: nie zwischenspeichern
    c.header("Cache-Control", "no-store");
    return result ? c.json(result) : c.body(null, 204);
  });

  // Der Worker meldet seine wirksamen Werte und bekommt die UI-Werte zurück (Entscheidung 0019, Baustein B).
  api.post("/settings", async (c) => {
    const input = await readBody(c, workerReportSchema);
    if (input.agentSecretsEnv !== undefined) quine.agentSecrets.noteEnv(input.workerId, input.agentSecretsEnv);
    const reply = await quine.settings.report(input);
    await quine.workerMetrics.record(input.workerId, input); // wirft nie
    return c.json({ ...reply, ...(quine.mcpTests.hasPending() ? { mcpTestPending: true } : {}) });
  });

  api.post("/runs/:id/events", async (c) => {
    const parsed = await readBody(c, eventsBody);
    // Die Form ist durch das Schema geprüft; `input` ist dort optional, im SDK-Typ nicht.
    const events = (Array.isArray(parsed) ? parsed : "events" in parsed ? parsed.events : [parsed]) as AgentEvent[];
    // Job-ID und Sperr-Token des Workers sind Pflicht (Entscheidung 0006): Der Server prüft sie mit jobs.extend.
    const jobId = c.req.header("x-quine-job-id")?.trim();
    const lockToken = c.req.header("x-quine-lock-token")?.trim();
    if (!jobId || !lockToken) {
      throw new ApiError(400, "missing_headers", "Die Header X-Quine-Job-Id und X-Quine-Lock-Token sind Pflicht");
    }
    return c.json(await worker.acceptEvents(c.req.param("id"), events, { jobId, lockToken }));
  });

  api.post("/jobs/:id/complete", async (c) => c.json(await worker.complete(c.req.param("id"), await readBody(c, completeBody))));
  api.post("/jobs/:id/heartbeat", async (c) => {
    const { lockToken } = await readBody(c, heartbeatBody);
    return c.json(await worker.heartbeat(c.req.param("id"), lockToken));
  });
  // Patch eines gescheiterten build-Jobs: roher Body (application/octet-stream), Token im Header, kein JSON.
  api.post("/jobs/:id/patch", async (c) => {
    const lockToken = c.req.header("x-quine-lock-token")?.trim();
    if (!lockToken) throw new ApiError(400, "missing_headers", "Der Header X-Quine-Lock-Token ist Pflicht");
    const data = await readRaw(c, quine.patches.maxBytes);
    return c.json(await worker.acceptPatch(c.req.param("id"), lockToken, data));
  });
  // Artefakte eines build-Jobs: ein ZIP als roher Body (application/zip), Token im Header; der Server prüft jeden Eintrag selbst.
  api.post("/jobs/:id/preview-login", async (c) => {
    const { lockToken } = await readBody(c, z.object({ lockToken: z.string().min(1) }));
    const value = await worker.previewLogin(c.req.param("id"), lockToken);
    c.header("Cache-Control", "no-store");
    return value === undefined ? c.body(null, 204) : c.json({ value });
  });
  api.post("/jobs/:id/preview-images", async (c) => {
    const { lockToken } = await readBody(c, z.object({ lockToken: z.string().min(1) }));
    const out = await worker.previewImages(c.req.param("id"), lockToken);
    c.header("Cache-Control", "no-store");
    return out.files.length === 0 && out.routes.length === 0 ? c.body(null, 204) : c.json(out);
  });
  api.post("/jobs/:id/artifacts", async (c) => {
    const lockToken = c.req.header("x-quine-lock-token")?.trim();
    if (!lockToken) throw new ApiError(400, "missing_headers", "Der Header X-Quine-Lock-Token ist Pflicht");
    const max = quine.artifacts.maxUploadBytes;
    const data = await readRaw(c, max, () => new ApiError(413, "artifacts_too_large", `Der Upload ist größer als ${max} Bytes (QUINE_ARTIFACT_MAX_BYTES)`));
    return c.json(await worker.acceptArtifacts(c.req.param("id"), lockToken, data));
  });
  // Qualitäts-Scorecard: Rohwerte eines build-Jobs (JSON, Token im Header); unbekannte Prüfungen werden ausgelassen, nicht abgelehnt.
  api.post("/jobs/:id/scorecard", async (c) => {
    const lockToken = c.req.header("x-quine-lock-token")?.trim();
    if (!lockToken) throw new ApiError(400, "missing_headers", "Der Header X-Quine-Lock-Token ist Pflicht");
    const body = await readBody(c, z.object({ headSha: z.string().regex(/^[0-9a-fA-F]{7,64}$/), checks: z.array(z.unknown()).max(50), baseline: z.object({ sha: z.string().regex(/^[0-9a-fA-F]{7,64}$/), checks: z.array(z.unknown()).max(50) }).optional() }));
    return c.json(await worker.acceptScorecard(c.req.param("id"), lockToken, body));
  });
  // Skill-Sammlung für den Worker (Entscheidung 0036, Baustein D): Stand und Hash prüfen, Dateien holen. Der Worker prüft jeden Hash erneut.
  api.post("/skills/resolve", async (c) => {
    const { skills } = await readBody(c, z.object({ skills: z.array(z.object({ name: z.string().regex(SKILL_NAME), stand: z.string().regex(STAND) }).strict()).max(100) }).strict());
    return c.json({ skills: await Promise.all(skills.map(async (s) => { const m = await quine.skillStore.manifest(s.name, s.stand).catch(() => undefined); return { name: s.name, stand: s.stand, found: m !== undefined, ...(m ? { hash: m.hash, files: m.files.length } : {}) }; })) });
  });
  api.get("/skills/:name/:stand", async (c) => {
    const name = c.req.param("name");
    const stand = c.req.param("stand");
    if (!SKILL_NAME.test(name) || !STAND.test(stand) || !quine.skillStore.has(name, stand)) throw notFound("Skill", name.slice(0, 40));
    let files;
    try {
      files = await quine.skillStore.readTree(name, stand);
    } catch {
      throw new ApiError(409, "skill_corrupt", "Der Stand ist auf dem Server beschädigt");
    }
    const manifest = await quine.skillStore.manifest(name, stand);
    return c.json({ ...manifest, files: files.map((f) => ({ path: f.path, sha256: manifest?.files.find((m) => m.path === f.path)?.sha256, exec: ((f.mode ?? 0) & 0o111) !== 0, data: f.data.toString("base64") })) });
  });
  api.post("/jobs/:id/skills", async (c) => c.json(await worker.acceptSkills(c.req.param("id"), await readBody(c, skillsReportSchema))));
  mountMcpWorker(api, quine, readBody);
  mountAgentSecretsWorker(api, quine, readBody);
  mountEvidenceWorker(api, quine, { readBody, readRaw });
  api.post("/jobs/:id/fail", async (c) => c.json(await worker.fail(c.req.param("id"), await readBody(c, failBody))));

  app.route("/worker", api);
}
