import type { SortDir } from "./archive";

/** Aufgaben je Seite auf der Projektseite */
export const PAGE_SIZE = 25;

/** Statusgruppen des Filters; jede steht für mehrere `TASK_STATUSES` (wie die Spalten des Boards). */
export const STATUS_GROUPS = {
  open: ["new", "triage", "waiting-for-info", "planning", "awaiting-approval", "approved", "queued"],
  running: ["running"],
  review: ["in-review"],
  done: ["done"],
  cancelled: ["cancelled", "failed", "rejected"],
} as const;
export type StatusGroup = keyof typeof STATUS_GROUPS;
export const STATUS_GROUP_KEYS = Object.keys(STATUS_GROUPS) as StatusGroup[];

export const SORT_KEYS = ["ticket", "title", "status", "priority", "updatedAt", "pr"] as const;
export type ProjectSortKey = (typeof SORT_KEYS)[number];
/** Prioritäten, die der Filter anbietet (0 = höchste) */
export const PRIORITIES = [0, 1, 2, 3] as const;

/** Die Filter der Aufgabenkarte, alle in der URL. */
export interface ProjectTaskParams {
  status?: StatusGroup;
  q?: string;
  priority?: number;
  page: number;
  sort: ProjectSortKey;
  dir: SortDir;
}

type Raw = Record<string, string | string[] | undefined> | URLSearchParams;

const first = (raw: Raw, key: string): string | undefined => {
  const v = raw instanceof URLSearchParams ? (raw.get(key) ?? undefined) : raw[key];
  const s = Array.isArray(v) ? v[0] : v;
  return s === undefined || s.trim() === "" ? undefined : s.trim();
};

const defaultDir = (sort: ProjectSortKey): SortDir => (sort === "updatedAt" ? "desc" : "asc");

/** Parameter aus der URL; ungültige Werte werden verworfen. */
export function parseProjectTaskParams(raw: Raw): ProjectTaskParams {
  const status = first(raw, "status");
  const q = first(raw, "q");
  const priority = first(raw, "priority");
  const page = Number(first(raw, "page"));
  const sort = first(raw, "sort");
  const dir = first(raw, "dir");
  const sortKey = (SORT_KEYS as readonly string[]).includes(sort ?? "") ? (sort as ProjectSortKey) : "updatedAt";
  return {
    ...(status && status in STATUS_GROUPS ? { status: status as StatusGroup } : {}),
    ...(q ? { q: q.slice(0, 200) } : {}),
    ...(priority !== undefined && /^\d+$/.test(priority) ? { priority: Number(priority) } : {}),
    page: Number.isInteger(page) && page >= 1 ? page : 1,
    sort: sortKey,
    dir: dir === "asc" || dir === "desc" ? dir : defaultDir(sortKey),
  };
}

/** Query der Karte (ohne `?`); Standardwerte fehlen. */
export function projectTaskQuery(p: Partial<ProjectTaskParams>): string {
  const out = new URLSearchParams();
  if (p.status) out.set("status", p.status);
  if (p.q) out.set("q", p.q);
  if (p.priority !== undefined) out.set("priority", String(p.priority));
  const sort = p.sort ?? "updatedAt";
  const dir = p.dir ?? defaultDir(sort);
  if (sort !== "updatedAt" || dir !== "desc") {
    out.set("sort", sort);
    out.set("dir", dir);
  }
  if (p.page && p.page > 1) out.set("page", String(p.page));
  return out.toString();
}

/** Adresse der Karte; der Anker `#aufgaben` hält die Seite beim Filtern an der Karte. */
export function projectTasksHref(projectId: string, p: Partial<ProjectTaskParams>): string {
  const query = projectTaskQuery(p);
  return `/projects/${encodeURIComponent(projectId)}${query === "" ? "" : `?${query}`}#aufgaben`;
}

/**
 * Parameter für `GET /api/tasks`. Ohne Statusgruppe gilt „alles außer archiviert“ (`archived=false`, Einstellung wie im Archiv);
 * wer eine Gruppe wählt, sieht in ihr auch archivierte Aufgaben.
 */
export function projectApiParams(projectId: string, p: ProjectTaskParams): Record<string, string> {
  return {
    projectId,
    ...(p.status ? { status: STATUS_GROUPS[p.status].join(",") } : { archived: "false" }),
    ...(p.q ? { q: p.q } : {}),
    ...(p.priority !== undefined ? { priority: String(p.priority) } : {}),
    sort: p.sort,
    dir: p.dir,
    limit: String(PAGE_SIZE),
    offset: String((p.page - 1) * PAGE_SIZE),
  };
}

/** Link eines Spaltenkopfs: erster Klick Standardrichtung, zweiter kehrt um; die Seite springt auf 1. */
export function projectSortHref(projectId: string, p: ProjectTaskParams, column: ProjectSortKey): string {
  const dir: SortDir = p.sort === column ? (p.dir === "asc" ? "desc" : "asc") : defaultDir(column);
  return projectTasksHref(projectId, { ...p, sort: column, dir, page: 1 });
}

/** Titel für die Tabellenzeile: erste nichtleere Zeile, Leerraum zusammengefasst, nach `max` Zeichen mit „…“ gekürzt. */
export function shortTitle(title: string, max = 100): string {
  const line = title.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l !== "") ?? "";
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : line;
}
