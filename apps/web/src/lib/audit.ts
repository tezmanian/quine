import { tOr, type TFunction } from "@/i18n/translate";
import type { AuditEntryView, MeView } from "@/lib/types";

/** Filter und Seite des Audit-Logs; stehen in der URL (`/admin/audit?…`). */
export interface AuditParams {
  /** Tag `JJJJ-MM-TT` (UTC) */
  from?: string;
  to?: string;
  /** Person: Benutzer-ID oder Teil des Namens */
  actor?: string;
  project?: string;
  /** Aktion oder Präfix (`task` trifft alle Aufgaben-Aktionen) */
  action?: string;
  result?: "ok" | "denied" | "failed";
  /** Cursor der nächsten Seite */
  cursor?: string;
}

export const AUDIT_RESULTS = ["ok", "denied", "failed"] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Gibt es den Tag? (31.02. nicht) */
const isRealDay = (v: string): boolean => {
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().startsWith(v);
};
const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** Liest die Parameter aus der URL: Unbrauchbares (kein Tag, unbekanntes Ergebnis, zu lang) fällt weg. */
export function parseAuditParams(raw: Record<string, string | string[] | undefined>): AuditParams {
  const text = (key: string, max: number): string | undefined => {
    const v = first(raw[key])?.trim();
    return v === undefined || v === "" || v.length > max ? undefined : v;
  };
  const day = (key: string): string | undefined => {
    const v = text(key, 10);
    return v !== undefined && DAY.test(v) && isRealDay(v) ? v : undefined;
  };
  const result = text("result", 10);
  const out: AuditParams = {};
  const from = day("from");
  const to = day("to");
  const actor = text("actor", 200);
  const project = text("project", 200);
  const action = text("action", 80);
  const cursor = text("cursor", 40);
  if (from) out.from = from;
  if (to) out.to = to;
  if (actor) out.actor = actor;
  if (project) out.project = project;
  if (action) out.action = action;
  if (result && (AUDIT_RESULTS as readonly string[]).includes(result)) out.result = result as AuditParams["result"] & string;
  if (cursor) out.cursor = cursor;
  return out;
}

/** Query für den Server (`projectId` statt `project`); ohne Cursor, wenn `withCursor` fehlt (Export). */
export function auditQuery(params: AuditParams, options: { withCursor?: boolean; limit?: number } = {}): string {
  const q = new URLSearchParams();
  if (params.from) q.set("from", params.from);
  if (params.to) q.set("to", params.to);
  if (params.actor) q.set("actor", params.actor);
  if (params.project) q.set("projectId", params.project);
  if (params.action) q.set("action", params.action);
  if (params.result) q.set("result", params.result);
  if (options.limit !== undefined) q.set("limit", String(options.limit));
  if (options.withCursor && params.cursor) q.set("cursor", params.cursor);
  return q.toString();
}

/** Adresse der Seite mit diesen Filtern (und dem Cursor, falls gegeben) */
export function auditHref(params: AuditParams, cursor?: string): string {
  const q = new URLSearchParams();
  for (const key of ["from", "to", "actor", "project", "action", "result"] as const) {
    const v = params[key];
    if (v) q.set(key, v);
  }
  if (cursor) q.set("cursor", cursor);
  const s = q.toString();
  return s === "" ? "/admin/audit" : `/admin/audit?${s}`;
}

/** Adresse des CSV-Downloads über den Proxy der Web-UI; die Filter gelten, der Cursor nicht */
export const auditExportHref = (params: AuditParams): string => {
  const q = auditQuery(params);
  return q === "" ? "/api/audit/export" : `/api/audit/export?${q}`;
};

/** Darf der Benutzer das Audit-Log sehen? Global (Admin) oder als Maintainer in mindestens einem Projekt. Der Server filtert trotzdem je Eintrag. */
export function canViewAudit(me: Pick<MeView, "actions" | "projects"> | undefined): boolean {
  if (me?.actions?.viewAudit === true) return true;
  return Object.values(me?.projects ?? {}).some((p) => p.actions?.viewAudit === true);
}

const key = (value: string): string => value.replace(/[.-]/g, "_");

/** Bezeichnung einer Aktion (`audit.actions.<aktion>`); unbekannte Aktionen zeigen den Schlüssel. */
export const actionLabel = (t: TFunction, action: string): string => tOr(t, `audit.actions.${key(action)}`, action);
/** Bezeichnung der Art des Ziels (`audit.targets.<art>`) */
export const targetLabel = (t: TFunction, type: string): string => tOr(t, `audit.targets.${key(type)}`, type);
export const resultLabel = (t: TFunction, result: string): string => tOr(t, `audit.results.${result}`, result);
export const actorKindLabel = (t: TFunction, kind: string): string => tOr(t, `audit.kinds.${kind}`, kind);

/** Wer: Name (bei gleichem Namen und ID nur einmal), bei einem Token mit dem Kürzel der Token-ID */
export function actorText(entry: Pick<AuditEntryView, "actor">): string {
  const { name, id, tokenId } = entry.actor;
  const who = name === id || name === "" ? id : name;
  return tokenId ? `${who} (${tokenId.slice(0, 8)})` : who;
}

/** Ziel: `<Art> <ID>`; ohne ID nur die Art */
export const targetText = (t: TFunction, entry: Pick<AuditEntryView, "target">): string => (entry.target.id === "" ? targetLabel(t, entry.target.type) : `${targetLabel(t, entry.target.type)} ${entry.target.id}`);

/** Projektname zur ID (unbekannt, etwa gelöscht: die ID) */
export const projectText = (projects: ReadonlyMap<string, string>, projectId: string | undefined): string => (projectId === undefined ? "" : (projects.get(projectId) ?? projectId));
