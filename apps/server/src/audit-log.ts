import { appendFile, mkdir, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "@quine/plugin-sdk";
import type { Actor } from "./auth.js";
import { hasTokenPattern } from "./agents.js";
import { ApiError } from "./errors.js";
import { uuidv7 } from "./ids.js";

/**
 * Audit-Log: wer hat was geändert oder ausgelöst. Jeder schreibende Weg (HTTP-Routen, Label-Entscheidungen im Ticket, automatische
 * Aktionen des Servers) hängt einen Eintrag an: Zeit, Akteur, Aktion, Ziel, Ergebnis. Es steht **nie ein Wert** darin, der ein Geheimnis
 * sein könnte: nur Namen und Längen (`describeBody`), dazu die zentrale Schwärzung in `record` (bekannte Secrets des Servers und
 * Muster von Zugangsdaten). Das Storage-/SDK-Schema bleibt unberührt; das Log liegt als JSON-Zeilen je Tag im Datenordner
 * (`<dataDir>/audit/JJJJ-MM-TT.jsonl`, UTC). Nur der Server schreibt, nacheinander über eine Promise-Kette; ein Schreibfehler wird
 * gemeldet, wirft aber nie. Kaputte Zeilen werden beim Lesen mit Warnung übersprungen.
 */

export type AuditActorKind = "user" | "token" | "ticket" | "chat" | "system";
export type AuditResult = "ok" | "denied" | "failed";
export const AUDIT_RESULTS: readonly AuditResult[] = ["ok", "denied", "failed"];

export interface AuditActor {
  kind: AuditActorKind;
  /** Benutzer-ID, `system`, bei `ticket` der Login (`github:<login>`), bei `chat` der Benutzer oder das Chat-Konto (`telegram:<kennung>`) */
  id: string;
  /** Anzeigename (bei `ticket`: der Login, bei `system`: `system`) */
  name: string;
  /** Nur bei `token`: ID des API-Tokens (nie das Token) */
  tokenId?: string;
}

export interface AuditEntry {
  id: string;
  /** ISO-Zeit (UTC) */
  at: string;
  actor: AuditActor;
  /** Stabiler Schlüssel wie `task.cancel`, `plan.approve`, `settings.update` */
  action: string;
  projectId?: string;
  target: { type: string; id: string };
  result: AuditResult;
  /** HTTP-Status, wenn der Eintrag von einer Route kommt */
  status?: number;
  /** Fehlercode der Antwort (`forbidden`, `not_found` …) */
  code?: string;
  /** Nur Namen von Feldern und Längen, nie Werte */
  detail?: string;
}

export type AuditInput = Omit<AuditEntry, "id" | "at">;

export interface AuditFilter {
  /** Untergrenze (inklusive), ISO-Zeit */
  from?: string;
  /** Obergrenze (inklusive), ISO-Zeit */
  to?: string;
  /** Benutzer-ID genau oder Teil des Namens (ohne Beachtung der Schreibweise) */
  actor?: string;
  projectId?: string;
  /** Präfix: `task` trifft `task.cancel`, `task.retry` … */
  action?: string;
  result?: AuditResult;
  /** Art des Ziels (`plugin`, `task` …) genau */
  targetType?: string;
  /** Ziel genau oder als Pfad darunter (`@quine/x` trifft `@quine/x` und `@quine/x/config`) */
  targetId?: string;
}

export const SYSTEM_AUDIT_ACTOR: AuditActor = { kind: "system", id: "system", name: "system" };

/** Der Akteur einer Anfrage: `system` (nur UI-Token oder kein auth-Plugin), API-Token mit Token-ID oder Benutzer. */
export function auditActorOf(actor: Actor): AuditActor {
  if (actor.id === "system") return SYSTEM_AUDIT_ACTOR;
  if (actor.tokenMax !== undefined || actor.tokenId !== undefined) {
    return { kind: "token", id: actor.id, name: actor.displayName, ...(actor.tokenId === undefined ? {} : { tokenId: actor.tokenId }) };
  }
  return { kind: "user", id: actor.id, name: actor.displayName };
}

/** Der Akteur eines Logins im Ticket (`by` wie bei Entscheidungen: Benutzer-ID oder `github:<login>`). */
export const ticketActor = (login: string, by?: string): AuditActor => ({ kind: "ticket", id: by ?? `github:${login}`, name: login });

/** Der Akteur einer Aktion aus dem Chat: der gebundene Benutzer (`userId`), sonst das Chat-Konto `<dienst>:<kennung>` (nicht gebunden). */
export const chatActor = (service: string, subject: string, name: string, userId?: string): AuditActor => ({ kind: "chat", id: userId ?? `${service}:${subject}`, name: name === "" ? `${service}:${subject}` : name });

// ---------------------------------------------------------------------------
// Schwärzung
// ---------------------------------------------------------------------------

/** Feldnamen, deren Werte vermutlich Geheimnisse sind: nur „geändert“ und Länge, nie der Wert */
const SENSITIVE_KEY = /secret|token|passw|credential|api[-_]?key|private|(^|[._-])key$/i;
const MAX_FIELD = 300;
const MAX_DETAIL = 500;
const MAX_KEYS = 30;
const REDACTED = "[redigiert]";

/**
 * Beschreibt, was eine Anfrage geändert hat, ohne Werte: die Namen der obersten Felder, bei empfindlichen Namen („secret“, „token“,
 * „password“, „key“ …) dazu „geändert“ und bei Texten die Länge. `undefined`, wenn es nichts zu sagen gibt.
 */
export function describeBody(body: unknown): string | undefined {
  const parts: string[] = [];
  let more = 0;
  const walk = (value: unknown, prefix: string, depth: number): void => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return;
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (parts.length >= MAX_KEYS) {
        more++;
        continue;
      }
      if (hasTokenPattern(key) || key.length > 100) {
        parts.push(REDACTED);
      } else if (SENSITIVE_KEY.test(key)) {
        parts.push(typeof inner === "string" ? `${prefix}${key}: geändert (Länge ${inner.length})` : `${prefix}${key}: geändert`);
      } else if (depth < 2 && typeof inner === "object" && inner !== null && !Array.isArray(inner) && Object.keys(inner).length > 0) {
        walk(inner, `${prefix}${key}.`, depth + 1);
      } else {
        parts.push(`${prefix}${key}`);
      }
    }
  };
  walk(body, "", 1);
  if (more > 0) parts.push(`… (${more} weitere)`);
  return parts.length === 0 ? undefined : parts.join(", ");
}

/** Ersetzt bekannte Secrets, schwärzt Texte mit dem Muster eines Zugangsdatums und kürzt auf `max` Zeichen. */
export function redactText(text: string, secrets: readonly string[] = [], max: number = MAX_FIELD): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join("***");
  if (hasTokenPattern(out)) return REDACTED;
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

// ---------------------------------------------------------------------------
// Speicher
// ---------------------------------------------------------------------------

export interface AuditLogDeps {
  dataDir: string;
  log: Logger;
  now: () => Date;
  /** Werte, die nie im Log stehen dürfen (`Quine.secrets()`) */
  secrets?: () => readonly string[];
  reportError?: (error: unknown, source: string) => void;
}

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 24 * 60 * 60_000;
export const AUDIT_DEFAULT_LIMIT = 100;
export const AUDIT_MAX_LIMIT = 500;

interface Position {
  day: string;
  line: number;
}

export interface AuditPage {
  entries: AuditEntry[];
  /** Cursor für die nächste Seite; fehlt, wenn es keine gibt */
  next?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";

function parseEntry(line: string): AuditEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  const { id, at, actor, action, target, result } = value;
  if (!isString(id) || !isString(at) || Number.isNaN(Date.parse(at)) || !isString(action)) return undefined;
  if (!isObject(actor) || !isString(actor["id"]) || !isString(actor["name"]) || !isString(actor["kind"])) return undefined;
  if (!isObject(target) || !isString(target["type"]) || !isString(target["id"])) return undefined;
  if (result !== "ok" && result !== "denied" && result !== "failed") return undefined;
  return value as unknown as AuditEntry;
}

export class AuditLog {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly dir: string;
  private readonly warned = new Set<string>();

  constructor(private readonly deps: AuditLogDeps) {
    this.dir = join(deps.dataDir, "audit");
  }

  /**
   * Hängt einen Eintrag an. Wirft nie: Ein Schreibfehler geht an `reportError`, die Anfrage oder der Dienst läuft weiter.
   * Zeit und ID entstehen erst beim Schreiben, damit die Reihenfolge in der Datei der Zeit entspricht.
   */
  record(input: AuditInput): Promise<void> {
    const job = this.chain.then(async () => {
      const entry = this.build(input);
      await mkdir(this.dir, { recursive: true });
      await appendFile(join(this.dir, `${entry.at.slice(0, 10)}.jsonl`), `${JSON.stringify(entry)}\n`, "utf8");
    });
    this.chain = job.catch(() => undefined);
    return job.catch((error: unknown) => {
      try {
        this.deps.reportError?.(error, "audit");
      } catch {
        // Melden darf nie scheitern
      }
    });
  }

  /** Wartet, bis alle bisherigen Schreibvorgänge fertig sind. */
  async flush(): Promise<void> {
    await this.chain;
  }

  private build(input: AuditInput): AuditEntry {
    const secrets = this.deps.secrets?.() ?? [];
    const clean = (v: string, max: number = MAX_FIELD): string => redactText(v, secrets, max);
    const at = this.deps.now().toISOString();
    return {
      id: uuidv7(Date.parse(at)),
      at,
      actor: {
        kind: input.actor.kind,
        id: clean(input.actor.id),
        name: clean(input.actor.name),
        ...(input.actor.tokenId === undefined ? {} : { tokenId: clean(input.actor.tokenId) }),
      },
      action: clean(input.action, 80),
      ...(input.projectId === undefined ? {} : { projectId: clean(input.projectId) }),
      target: { type: clean(input.target.type, 80), id: clean(input.target.id) },
      result: input.result,
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.code === undefined ? {} : { code: clean(input.code, 80) }),
      ...(input.detail === undefined || input.detail === "" ? {} : { detail: clean(input.detail, MAX_DETAIL) }),
    };
  }

  /** Die Tage, für die es eine Datei gibt, neueste zuerst. */
  private async days(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).map((f) => DAY_FILE.exec(f)?.[1]).filter((d): d is string => d !== undefined).sort().reverse();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  /**
   * Alle passenden Einträge, neueste zuerst (Dateien von neu nach alt, Zeilen von hinten). Der Zeitraum begrenzt, welche Tagesdateien
   * gelesen werden. `after`: erst nach dieser Stelle weiterlesen (Cursor). `visible` filtert je Eintrag nach den Rechten des Fragenden.
   */
  async *scan(filter: AuditFilter, visible?: (entry: AuditEntry) => boolean, after?: Position): AsyncGenerator<{ entry: AuditEntry; position: Position }> {
    await this.chain;
    const fromMs = filter.from === undefined ? undefined : Date.parse(filter.from);
    const toMs = filter.to === undefined ? undefined : Date.parse(filter.to);
    const fromDay = fromMs === undefined || Number.isNaN(fromMs) ? undefined : new Date(fromMs).toISOString().slice(0, 10);
    const toDay = toMs === undefined || Number.isNaN(toMs) ? undefined : new Date(toMs).toISOString().slice(0, 10);
    const wantedActor = filter.actor?.trim().toLowerCase();
    for (const day of await this.days()) {
      if (toDay !== undefined && day > toDay) continue;
      if (fromDay !== undefined && day < fromDay) break;
      if (after !== undefined && day > after.day) continue;
      let text: string;
      try {
        text = await readFile(join(this.dir, `${day}.jsonl`), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // inzwischen aufgeräumt
        throw error;
      }
      const lines = text.split("\n");
      let start = lines.length - 1;
      if (after !== undefined && day === after.day) start = Math.min(start, after.line - 1);
      for (let i = start; i >= 0; i--) {
        const line = lines[i] as string;
        if (line.trim() === "") continue;
        const entry = parseEntry(line);
        if (!entry) {
          const key = `${day}:${i}`;
          if (!this.warned.has(key)) {
            this.warned.add(key);
            this.deps.log.warn("Audit-Log: kaputte Zeile übersprungen", { file: `${day}.jsonl`, line: i + 1 });
          }
          continue;
        }
        const at = Date.parse(entry.at);
        if (fromMs !== undefined && !Number.isNaN(fromMs) && at < fromMs) continue;
        if (toMs !== undefined && !Number.isNaN(toMs) && at > toMs) continue;
        if (wantedActor !== undefined && wantedActor !== "" && entry.actor.id.toLowerCase() !== wantedActor && !entry.actor.name.toLowerCase().includes(wantedActor)) continue;
        if (filter.projectId !== undefined && entry.projectId !== filter.projectId) continue;
        if (filter.action !== undefined && filter.action !== "" && !entry.action.startsWith(filter.action)) continue;
        if (filter.result !== undefined && entry.result !== filter.result) continue;
        if (filter.targetType !== undefined && entry.target.type !== filter.targetType) continue;
        if (filter.targetId !== undefined && entry.target.id !== filter.targetId && !entry.target.id.startsWith(`${filter.targetId}/`)) continue;
        if (visible && !visible(entry)) continue;
        yield { entry, position: { day, line: i } };
      }
    }
  }

  /** Eine Seite Einträge, neueste zuerst; `cursor` stammt aus der vorigen Seite. */
  async list(filter: AuditFilter, options: { limit?: number; cursor?: string; visible?: (entry: AuditEntry) => boolean } = {}): Promise<AuditPage> {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? AUDIT_DEFAULT_LIMIT)), AUDIT_MAX_LIMIT);
    const after = options.cursor === undefined ? undefined : parseCursor(options.cursor);
    const entries: AuditEntry[] = [];
    let last: Position | undefined;
    let more = false;
    for await (const { entry, position } of this.scan(filter, options.visible, after)) {
      if (entries.length === limit) {
        more = true;
        break;
      }
      entries.push(entry);
      last = position;
    }
    return { entries, ...(more && last ? { next: `${last.day}:${last.line}` } : {}) };
  }

  /**
   * Löscht Tagesdateien, die ganz vor der Frist liegen: Eine Datei bleibt, solange ihr Tag (bis 24:00 UTC) noch in die letzten
   * `days` Tage hineinreicht. Gibt die Zahl der gelöschten Dateien zurück.
   */
  async prune(days: number): Promise<number> {
    await this.chain;
    const cutoff = this.deps.now().getTime() - days * DAY_MS;
    let removed = 0;
    for (const day of await this.days()) {
      const end = Date.parse(`${day}T00:00:00Z`) + DAY_MS;
      if (end > cutoff) continue;
      try {
        await unlink(join(this.dir, `${day}.jsonl`));
        removed++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return removed;
  }
}

function parseCursor(cursor: string): Position {
  const m = /^(\d{4}-\d{2}-\d{2}):(\d{1,9})$/.exec(cursor);
  if (!m) throw new ApiError(400, "invalid_cursor", "Der Cursor ist ungültig");
  return { day: m[1] as string, line: Number(m[2]) };
}

// ---------------------------------------------------------------------------
// Aktionsschlüssel der Routen
// ---------------------------------------------------------------------------

/**
 * Routen, die nie protokolliert werden: Anmeldung, Abmelden (kein Zustand des Systems) und das Ticket für die Live-Verbindung
 * (technisch, ohne Folgen).
 */
/** Routen, deren Body einen Wert enthält: Das Audit-Log beschreibt ihn nie (auch nicht mit Feldnamen oder Länge) */
export const AUDIT_BODY_SUPPRESSED: ReadonlySet<string> = new Set([
  "PUT /api/agent-secrets/:name",
  "PUT /api/projects/:id/agent-secrets/:name",
  "PUT /api/secrets/:scope/:name",
]);

export const AUDIT_SKIPPED_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/auth/:provider/start",
  "POST /api/auth/:provider/complete",
  "POST /api/auth/logout",
  "POST /api/events-ticket",
]);

/** Stabiler Aktionsschlüssel je schreibender Route (`ROUTE_RIGHTS`); `audit-log.test.ts` prüft, dass keine fehlt. */
export const AUDIT_ACTIONS: Readonly<Record<string, string>> = {
  "POST /api/auth/local/password": "user.password-change",
  "POST /api/api-tokens": "token.create",
  "DELETE /api/api-tokens/:id": "token.revoke",
  "PATCH /api/users/:id": "user.update",
  "POST /api/users": "user.create",
  "POST /api/users/:id/password-reset": "user.password-reset",
  "POST /api/role-migration/ack": "role-migration.ack",
  "POST /api/views/saved": "view.create",
  "PATCH /api/views/saved/:id": "view.update",
  "DELETE /api/views/saved/:id": "view.delete",
  "POST /api/tasks": "task.create",
  "POST /api/tasks/:id/merge": "pr.merge",
  "POST /api/tasks/:id/cancel": "task.cancel",
  "POST /api/tasks/:id/retry": "task.retry",
  "POST /api/tasks/:id/request-changes": "task.request-changes",
  "POST /api/tasks/:id/start": "task.start",
  "POST /api/tasks/:id/pause": "task.pause",
  "POST /api/tasks/:id/resume": "task.resume",
  "POST /api/system/pause": "system.pause",
  "POST /api/system/resume": "system.resume",
  "POST /api/tasks/:id/archive": "task.archive",
  "POST /api/tasks/:id/unarchive": "task.unarchive",
  "POST /api/tasks/archive": "task.archive",
  "POST /api/tasks/unarchive": "task.unarchive",
  "POST /api/tasks/:id/ignore-dependency": "task.ignore-dependency",
  "POST /api/tasks/:id/answers": "task.answer",
  "POST /api/tasks/:id/proceed": "task.proceed",
  "POST /api/tasks/:id/abort": "task.abort",
  "POST /api/plans/:id/approve": "plan.approve",
  "POST /api/plans/:id/reject": "plan.reject",
  "POST /api/projects": "project.create",
  "PATCH /api/projects/:id": "project.update",
  "PATCH /api/settings": "settings.update",
  "POST /api/workers/net-check": "worker.net-check",
  "PATCH /api/workers/:id/settings": "worker.settings",
  "PATCH /api/projects/:id/settings": "project.settings",
  "PUT /api/plugins/*": "plugin.configure",
  "POST /api/plugins/@quine/plugin-auth-local/first-admin": "plugin.first-admin",
  "POST /api/plugins/*": "plugin.check",
  "DELETE /api/runs/:id/patch": "patch.delete",
  "DELETE /api/runs/:id/artifacts": "artifacts.delete",
  "POST /api/projects/:id/evidence": "evidence.create",
  "DELETE /api/evidence/:id": "evidence.delete",
  "POST /api/projects/:id/analyze": "analyzer.start",
  "POST /api/projects/:id/proposals/:proposalId/confirm": "analyzer.confirm",
  "POST /api/projects/:id/proposals/:proposalId/dismiss": "analyzer.dismiss",
  "POST /api/projects/:id/automations": "automation.create",
  "PATCH /api/projects/:id/automations/:aid": "automation.update",
  "DELETE /api/projects/:id/automations/:aid": "automation.delete",
  "POST /api/projects/:id/automations/:aid/run": "automation.run",
  "PUT /api/projects/:id/members/:userId": "member.set",
  "DELETE /api/projects/:id/members/:userId": "member.remove",
  "PUT /api/agent-defaults": "agent.defaults",
  "PUT /api/projects/:id/agents": "agent.update",
  "POST /api/projects/:id/agents": "agent.create",
  "POST /api/projects/:id/agents/:agentId/reset": "agent.reset",
  "DELETE /api/projects/:id/agents/:agentId": "agent.delete",
  "POST /api/skills": "skill.upload",
  "POST /api/skills/git": "skill.add-git",
  "POST /api/skills/:name/update/preview": "skill.update-preview",
  "POST /api/skills/:name/update/apply": "skill.update",
  "DELETE /api/skills/:name": "skill.delete",
  "DELETE /api/skills/:name/:stand": "skill.delete-stand",
  "PUT /api/agent-secrets/:name": "agent_secret.set",
  "DELETE /api/agent-secrets/:name": "agent_secret.delete",
  "PUT /api/projects/:id/agent-secrets/:name": "agent_secret.set",
  "DELETE /api/projects/:id/agent-secrets/:name": "agent_secret.delete",
  "POST /api/agent-secrets/:name/test": "agent_secret.test",
  "POST /api/projects/:id/agent-secrets/:name/test": "agent_secret.test",
  "PUT /api/secrets/:scope/:name": "secret.write",
  "DELETE /api/secrets/:scope/:name": "secret.delete",
  "PUT /api/mcp-templates/:tid": "mcp.template-write",
  "DELETE /api/mcp-templates/:tid": "mcp.template-delete",
  "PUT /api/projects/:id/repos": "project.repos-write",
  "POST /api/projects/:id/repos/check": "project.repos-check",
  "PUT /api/projects/:id/mcp-servers/:sid": "mcp.server-write",
  "DELETE /api/projects/:id/mcp-servers/:sid": "mcp.server-delete",
  "POST /api/projects/:id/mcp-servers/from-template": "mcp.server-from-template",
  "POST /api/projects/:id/mcp-servers/:sid/test": "mcp.server-test",
  "PUT /api/projects/:id/notifications/:nid": "notification.target-write",
  "DELETE /api/projects/:id/notifications/:nid": "notification.target-delete",
  "POST /api/projects/:id/notifications/from-template": "notification.target-from-template",
  "POST /api/projects/:id/notifications/:nid/test": "notification.target-test",
  "PUT /api/notification-templates/:tid": "notification.template-write",
  "DELETE /api/notification-templates/:tid": "notification.template-delete",
  "POST /api/export": "data.export",
  "POST /api/import/preview": "data.import-preview",
  "POST /api/projects/:id/branch-preview": "project.branch-preview",
  "POST /api/import": "data.import",
  "POST /api/tasks/:id/follow-up/create": "follow-up.create",
  "POST /api/tasks/:id/follow-up/dismiss": "follow-up.dismiss",
  "POST /api/chat/bind-code": "chat.bind-code",
  "DELETE /api/chat/accounts/:id": "chat.unbind",
};

/** Aktionsschlüssel einer Route; unbekannte schreibende Routen bekommen einen abgeleiteten Schlüssel, damit nichts unprotokolliert bleibt. */
export function auditActionOf(routeKey: string): string {
  return AUDIT_ACTIONS[routeKey] ?? `api.${routeKey.toLowerCase().replace(/^(\w+) \/api\//, "$1.").replace(/[^a-z0-9.]+/g, "-")}`;
}

const ROOT_TYPES: Readonly<Record<string, string>> = {
  tasks: "task",
  plans: "plan",
  runs: "run",
  evidence: "evidence",
  projects: "project",
  users: "user",
  "api-tokens": "token",
  skills: "skill",
  workers: "worker",
  plugins: "plugin",
  settings: "settings",
  "agent-defaults": "agent-defaults",
  export: "data",
  import: "data",
  "role-migration": "role-migration",
  auth: "user",
  secrets: "secret",
  "agent-secrets": "agent-secret",
  "mcp-templates": "mcp-template",
  chat: "chat-account",
};
const PARAM_TYPES: Readonly<Record<string, string>> = { userId: "user", agentId: "agent", stand: "skill-stand", provider: "auth", sid: "mcp-server" };

const decode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Ziel einer Anfrage aus Routenmuster und Pfad: der letzte Pfadparameter (Art nach seinem Namen), sonst die Art der Wurzel. */
export function auditTargetOf(routeKey: string, path: string): { type: string; id: string } {
  const pattern = (routeKey.split(" ")[1] ?? "").split("/").filter((p) => p !== "");
  const actual = path.split("/").filter((p) => p !== "");
  const root = ROOT_TYPES[pattern[1] ?? ""] ?? pattern[1] ?? "api";
  let target: { type: string; id: string } = { type: root, id: pattern[1] === "settings" ? "global" : "" };
  if (pattern[1] === "secrets" && pattern[2] === ":scope" && pattern[3] === ":name") {
    // Geheimnis: Scope und Name (nie der Wert)
    return { type: "secret", id: `${decode(actual[2] ?? "")}/${decode(actual[3] ?? "")}` };
  }
  const agentIdx = pattern.indexOf("agent-secrets");
  if (agentIdx >= 0 && pattern[agentIdx + 1] === ":name") {
    // Zugangsdaten des Agenten: Bereich (global oder Projekt) und Name, nie der Wert
    const scope = pattern[1] === "projects" ? decode(actual[2] ?? "") : "global";
    return { type: "agent-secret", id: `${scope}/${decode(actual[agentIdx + 1] ?? "")}`.slice(0, 200) };
  }
  pattern.forEach((part, i) => {
    if (part === "*") target = { type: root, id: decode(actual.slice(i).join("/")) };
    else if (part.startsWith(":")) target = { type: PARAM_TYPES[part.slice(1)] ?? root, id: decode(actual[i] ?? "") };
  });
  return target;
}
