import { lacksAdmin, type PluginSummary } from "./types";

export type PluginSort = "name" | "extensionPoint" | "status";
export const PLUGIN_SORTS: readonly PluginSort[] = ["name", "extensionPoint", "status"];

export interface PluginListParams {
  q: string;
  point: string;
  status: string;
  sort: PluginSort;
  dir: "asc" | "desc";
}

type Raw = { get(name: string): string | null };

/** Liest Suche, Filter und Sortierung aus der URL (Unbekanntes fällt auf den Standard zurück). */
export function parsePluginParams(search: Raw): PluginListParams {
  const sort = search.get("sort");
  return {
    q: search.get("q") ?? "",
    point: search.get("point") ?? "",
    status: search.get("status") ?? "",
    sort: PLUGIN_SORTS.find((s) => s === sort) ?? "name",
    dir: search.get("dir") === "desc" ? "desc" : "asc",
  };
}

/** Query-String nur mit abweichenden Werten (leer = Standardansicht). */
export function pluginParamsQuery(p: PluginListParams): string {
  const out = new URLSearchParams();
  if (p.q.trim() !== "") out.set("q", p.q.trim());
  if (p.point !== "") out.set("point", p.point);
  if (p.status !== "") out.set("status", p.status);
  if (p.sort !== "name") out.set("sort", p.sort);
  if (p.dir !== "asc") out.set("dir", p.dir);
  const s = out.toString();
  return s === "" ? "" : `?${s}`;
}

const titleOf = (p: PluginSummary): string => p.displayName ?? p.name;

/** Suche nach Name (Anzeigename oder Paket), Filter nach Erweiterungspunkt und Status, dann Sortierung. */
export function filterAndSortPlugins(plugins: PluginSummary[], params: PluginListParams): PluginSummary[] {
  const q = params.q.trim().toLowerCase();
  const rows = plugins.filter(
    (p) =>
      (q === "" || titleOf(p).toLowerCase().includes(q) || p.name.toLowerCase().includes(q)) &&
      (params.point === "" || p.extensionPoint === params.point) &&
      (params.status === "" || p.status === params.status),
  );
  const key = (p: PluginSummary): string => (params.sort === "name" ? titleOf(p) : params.sort === "extensionPoint" ? (p.extensionPoint ?? "") : p.status);
  const sign = params.dir === "desc" ? -1 : 1;
  return [...rows].sort((a, b) => sign * key(a).localeCompare(key(b)) || a.name.localeCompare(b.name));
}

/** Hinweise einer Zeile: Neustart nötig, auth-Plugin eingeschaltet ohne Admin, Ladefehler. */
export function pluginHints(p: PluginSummary): ("restart" | "noAdmin" | "loadError")[] {
  const hints: ("restart" | "noAdmin" | "loadError")[] = [];
  if (p.restartRequired) hints.push("restart");
  if (p.authStatus?.enabled && !p.authStatus.effective && lacksAdmin(p.authStatus)) hints.push("noAdmin");
  if (p.error) hints.push("loadError");
  return hints;
}

/** Pfad der Bearbeiten-Ansicht: Segmente einzeln kodiert (`@quine/plugin-x` → `/plugins/%40quine/plugin-x`). */
export const pluginHref = (name: string): string => `/plugins/${name.split("/").map(encodeURIComponent).join("/")}`;
