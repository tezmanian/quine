import type { Locale } from "@/i18n/locales";
import { errorText, type TFunction } from "@/i18n/translate";
import { statusLabel } from "./status";
import type { TaskView } from "./types";

/** Abgeschlossene Zustände: das, was das Archiv zeigt. */
export const FINISHED_STATUSES = ["done", "failed", "cancelled", "rejected"] as const;
export type FinishedStatus = (typeof FINISHED_STATUSES)[number];

export const PAGE_SIZE = 50;

export const SORT_KEYS = ["updatedAt", "ticket", "title", "project", "status", "pr"] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export type SortDir = "asc" | "desc";

/** Die Filter der Seite `/tasks`, alle in der URL. */
export interface ArchiveParams {
  status?: FinishedStatus;
  q?: string;
  project?: string;
  from?: string;
  to?: string;
  page: number;
  sort: SortKey;
  dir: SortDir;
  archived: boolean;
  /** `?view=none`: die Standardansicht des Benutzers wird übergangen */
  noDefault?: boolean;
}

type Raw = Record<string, string | string[] | undefined> | URLSearchParams;

const first = (raw: Raw, key: string): string | undefined => {
  const v = raw instanceof URLSearchParams ? (raw.get(key) ?? undefined) : raw[key];
  const s = Array.isArray(v) ? v[0] : v;
  return s === undefined || s.trim() === "" ? undefined : s.trim();
};

const isDate = (s: string | undefined): s is string => s !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/** Parameter aus der URL; ungültige Werte werden verworfen (nicht abgelehnt). */
export function parseArchiveParams(raw: Raw): ArchiveParams {
  const status = first(raw, "status");
  const from = first(raw, "from");
  const to = first(raw, "to");
  const page = Number(first(raw, "page"));
  const sort = first(raw, "sort");
  const dir = first(raw, "dir");
  const sortKey = (SORT_KEYS as readonly string[]).includes(sort ?? "") ? (sort as SortKey) : "updatedAt";
  const q = first(raw, "q");
  const project = first(raw, "project");
  return {
    ...((FINISHED_STATUSES as readonly string[]).includes(status ?? "") ? { status: status as FinishedStatus } : {}),
    ...(q ? { q: q.slice(0, 200) } : {}),
    ...(project ? { project } : {}),
    ...(isDate(from) ? { from } : {}),
    ...(isDate(to) ? { to } : {}),
    page: Number.isInteger(page) && page >= 1 ? page : 1,
    sort: sortKey,
    dir: dir === "asc" || dir === "desc" ? dir : sortKey === "updatedAt" ? "desc" : "asc",
    archived: first(raw, "archived") === "true",
    ...(first(raw, "view") === "none" ? { noDefault: true } : {}),
  };
}

/** Query der Seite (ohne `?`); Standardwerte fehlen, damit die Adressen kurz bleiben. Änderungen am Filter setzen die Seite zurück (`page` nur, wenn angegeben). */
export function archiveQuery(p: Partial<ArchiveParams>): string {
  const out = new URLSearchParams();
  if (p.status) out.set("status", p.status);
  if (p.q) out.set("q", p.q);
  if (p.project) out.set("project", p.project);
  if (p.from) out.set("from", p.from);
  if (p.to) out.set("to", p.to);
  if (p.archived) out.set("archived", "true");
  const sort = p.sort ?? "updatedAt";
  const dir = p.dir ?? (sort === "updatedAt" ? "desc" : "asc");
  if (sort !== "updatedAt" || dir !== "desc") {
    out.set("sort", sort);
    out.set("dir", dir);
  }
  if (p.page && p.page > 1) out.set("page", String(p.page));
  if (p.noDefault) out.set("view", "none");
  return out.toString();
}

export const archiveHref = (p: Partial<ArchiveParams>): string => {
  const query = archiveQuery(p);
  return query === "" ? "/tasks" : `/tasks?${query}`;
};

/** Parameter für `GET /api/tasks`. Ohne Ergebnis-Filter alle abgeschlossenen Zustände. */
export function apiParams(p: ArchiveParams): Record<string, string> {
  return {
    // Nur „archivierte“ ohne Ergebnis-Filter: alle, auch von Hand archivierte Aufgaben in anderen Zuständen
    ...(p.status ? { status: p.status } : p.archived ? {} : { status: FINISHED_STATUSES.join(",") }),
    ...(p.project ? { projectId: p.project } : {}),
    ...(p.q ? { q: p.q } : {}),
    ...(p.from ? { from: p.from } : {}),
    ...(p.to ? { to: p.to } : {}),
    ...(p.archived ? { archived: "true" } : {}),
    sort: p.sort,
    dir: p.dir,
    limit: String(PAGE_SIZE),
    offset: String((p.page - 1) * PAGE_SIZE),
  };
}

/** Bezeichnung eines Ergebnisses (Filter und Chip). */
export const resultLabel = (status: FinishedStatus, t: TFunction): string => t(`ga.archive.${status}`);

/** Text im Ergebnis-Chip: „Gemergt“ bei erledigter Aufgabe mit Pull Request, sonst „Erledigt“ usw. */
export function resultText(task: Pick<TaskView, "status" | "pullRequest">, t: TFunction): string {
  if (task.status === "done") return task.pullRequest ? t("ga.archive.merged") : t("ga.archive.done");
  return (FINISHED_STATUSES as readonly string[]).includes(task.status) ? resultLabel(task.status as FinishedStatus, t) : statusLabel(task.status, t);
}

export interface PageInfo {
  page: number;
  pages: number;
  from: number;
  to: number;
  total: number;
  prev?: number;
  next?: number;
}

/** Seitenrechnung; eine Seite hinter dem Ende wird auf die letzte gesetzt. */
export function pageInfo(page: number, total: number, size = PAGE_SIZE): PageInfo {
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(1, page), pages);
  return {
    page: current,
    pages,
    from: total === 0 ? 0 : (current - 1) * size + 1,
    to: Math.min(total, current * size),
    total,
    ...(current > 1 ? { prev: current - 1 } : {}),
    ...(current < pages ? { next: current + 1 } : {}),
  };
}

/** `aria-sort` einer Spalte. */
export function ariaSort(p: { sort: string; dir: SortDir }, column: string): "ascending" | "descending" | "none" {
  return p.sort !== column ? "none" : p.dir === "asc" ? "ascending" : "descending";
}

/** Link eines Spaltenkopfs: erster Klick wie üblich (Datum absteigend, sonst aufsteigend), zweiter kehrt um; die Seite springt auf 1. */
export function sortHref(p: ArchiveParams, column: SortKey): string {
  const dir: SortDir = p.sort === column ? (p.dir === "asc" ? "desc" : "asc") : column === "updatedAt" ? "desc" : "asc";
  return archiveHref({ ...p, sort: column, dir, page: 1 });
}


/** Datum für die Tabelle: `08.12.2026` bzw. `12/08/2026` (UTC, wie der Zeitraumfilter). */
export function dayText(iso: string, locale: Locale = "de"): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  return new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }).format(new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`));
}

/** Herkunft der Archivierung als Text („von Hand von Ada am 08.12.2026“ / „automatisch am 08.12.2026“); leer, wenn nicht archiviert oder unbekannt. */
export function originText(task: Pick<TaskView, "archived" | "archive">, t: TFunction, locale: Locale = "de"): string {
  const a = task.archive;
  if (!task.archived || !a) return "";
  return a.mode === "manual" ? t("taskArchive.originManual", { by: a.by ?? "?", at: dayText(a.at, locale) }) : t("taskArchive.originAuto", { at: dayText(a.at, locale) });
}

/** Die ausgewählten IDs eines Formulars (Felder `ids`), ohne Leeres und Doppelte. */
export function selectedIds(form: FormData): string[] {
  return [...new Set(form.getAll("ids").filter((v): v is string => typeof v === "string" && v !== ""))];
}

/** Zusammenfassung einer Sammelaktion: alles gut, oder Teilerfolg mit den Gründen (je Grund einmal). */
export function bulkSummary(results: { ok: boolean; error?: { code: string; message: string } }[], mode: "archive" | "unarchive", t: TFunction): { ok: boolean; text: string } {
  const failed = results.filter((r) => !r.ok);
  const okCount = results.length - failed.length;
  if (failed.length === 0) return { ok: true, text: t(mode === "archive" ? "taskArchive.bulkArchived" : "taskArchive.bulkRestored", { count: okCount }) };
  const reasons = [...new Set(failed.map((r) => (r.error ? errorText(r.error, t) : "?")))].join("; ");
  return { ok: false, text: t("taskArchive.bulkPartial", { ok: okCount, total: results.length, failed: failed.length, reasons }) };
}

/** Datum und Uhrzeit für die Tabellen („Abgeschlossen am“, „Zuletzt geändert“): `10.12.2026, 15:04` in der Zone des Nutzers. */
export function dateTimeText(iso: string, timeZone: string, locale: Locale = "de", showZone = false): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone, ...(showZone ? { timeZoneName: "short" as const } : {}) }).format(d);
}
