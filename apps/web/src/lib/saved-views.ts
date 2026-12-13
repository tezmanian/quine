import { archiveHref, parseArchiveParams } from "./archive";
import { boardHref, parseBoardQuery } from "./board-filter";

/** Gespeicherte Ansichten von Board und Archiv (Server: `/api/views/saved`, je Benutzer, nur mit auth-Plugin). */
export type ViewScope = "board" | "archive";
export const VIEW_SCOPES: readonly ViewScope[] = ["board", "archive"];
export const MAX_VIEW_NAME = 60;

export interface SavedView {
  id: string;
  name: string;
  scope: ViewScope;
  /** Kanonische URL-Parameter (ohne Standardwerte, ohne `page`) */
  query: Record<string, string>;
  isDefault: boolean;
  createdAt: string;
}

/** Parameter, die eine Ansicht festhält; `page` und `view` nie. */
export const VIEW_PARAMS: Readonly<Record<ViewScope, readonly string[]>> = {
  board: ["q", "filter", "status", "project", "sort", "dir"],
  archive: ["status", "q", "project", "from", "to", "sort", "dir", "archived"],
};

type Params = { get(name: string): string | null };

const toParams = (raw: Record<string, string | string[] | undefined> | URLSearchParams | Params): Params => {
  if (raw instanceof URLSearchParams) return raw;
  if (typeof (raw as Params).get === "function") return raw as Params;
  const rec = raw as Record<string, string | string[] | undefined>;
  return { get: (name) => (Array.isArray(rec[name]) ? ((rec[name] as string[])[0] ?? null) : ((rec[name] as string | undefined) ?? null)) };
};

const fromHref = (href: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const q = href.split("?")[1];
  if (!q) return out;
  for (const [k, v] of new URLSearchParams(q)) if (k !== "view" && VIEW_PARAMS.board.concat(VIEW_PARAMS.archive).includes(k)) out[k] = v;
  return out;
};

/**
 * Die Parameter eines Bereichs aus einer URL, kanonisch: nur die erlaubten, ungültige Werte verworfen, Standardwerte weggelassen,
 * `page` und `view` nie. Zwei URLs mit gleicher Wirkung ergeben dieselbe Abbildung.
 */
export function canonicalQuery(scope: ViewScope, raw: Record<string, string | string[] | undefined> | URLSearchParams | Params): Record<string, string> {
  const params = toParams(raw);
  if (scope === "board") {
    const project = params.get("project")?.trim() || undefined;
    return fromHref(boardHref({ ...parseBoardQuery(params, project), noDefault: false }));
  }
  const parsed = parseArchiveParams(raw instanceof URLSearchParams ? raw : (rawToRecord(params, VIEW_PARAMS.archive)));
  return fromHref(archiveHref({ ...parsed, page: 1, noDefault: false }));
}

const rawToRecord = (params: Params, keys: readonly string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = params.get(k);
    if (v !== null) out[k] = v;
  }
  return out;
};

/** Adresse der Ansicht. */
export function viewHref(view: Pick<SavedView, "scope" | "query">): string {
  const p = new URLSearchParams(canonicalQuery(view.scope, new URLSearchParams(view.query)));
  const path = view.scope === "board" ? "/board" : "/tasks";
  return p.toString() === "" ? path : `${path}?${p.toString()}`;
}

const sameQuery = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k as string]);
};

/** Ist die Ansicht die aktuell gezeigte? Vergleich der kanonischen Parameter (Reihenfolge, Standardwerte und `page` zählen nicht). */
export function isCurrentView(view: Pick<SavedView, "scope" | "query">, current: Record<string, string | string[] | undefined> | URLSearchParams | Params): boolean {
  return sameQuery(canonicalQuery(view.scope, new URLSearchParams(view.query)), canonicalQuery(view.scope, current));
}

/** Parameter, die über den Seiteninhalt entscheiden (alles außer der reinen Projektwahl). */
const FILTER_KEYS = ["q", "filter", "status", "sort", "dir", "from", "to", "archived", "page"];

/**
 * Standardansicht: gilt nur, wenn die URL keinen Filter enthält (das Projekt allein bleibt Projektwahl) und `view=none` fehlt.
 * Die Projektwahl der URL hat Vorrang. Eine Standardansicht ohne eigenen Filter führt nirgendwohin (keine Schleife).
 * Ergebnis: Adresse der Weiterleitung oder `undefined`.
 */
export function defaultViewRedirect(scope: ViewScope, raw: Record<string, string | string[] | undefined> | URLSearchParams | Params, views: readonly SavedView[]): string | undefined {
  const params = toParams(raw);
  if (params.get("view") === "none") return undefined;
  if (FILTER_KEYS.some((k) => (params.get(k) ?? "").trim() !== "")) return undefined;
  const view = views.find((v) => v.scope === scope && v.isDefault);
  if (!view) return undefined;
  const query = canonicalQuery(scope, new URLSearchParams(view.query));
  if (Object.keys(query).every((k) => k === "project")) return undefined;
  const project = params.get("project")?.trim();
  return viewHref({ scope, query: project ? { ...query, project } : query });
}
