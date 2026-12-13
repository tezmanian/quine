import type { PrGroupMember, PrGroupStatus, ProjectRepo } from "./types";

/**
 * Reine Logik für „Repos“ (Entscheidung 0039, Baustein C): Formularzustand ↔ API, Prüfung wie im Server (`project-repos.ts`),
 * Reihenfolge des Merges und der gemeinsame Status einer PR-Gruppe. Der Server prüft jede Eingabe selbst (400 `repos_invalid`).
 */

export const REPO_ID_PATTERN = /^[a-z0-9-]{1,20}$/;
export const MAX_EXTRA_REPOS = 5;
export const RESERVED_REPO_IDS: readonly string[] = ["quine", "git", "node-modules"];

/** Ein Repo im Formular; `key` ist nur für die Liste der Oberfläche (stabil beim Umordnen) */
export interface RepoForm {
  key: string;
  id: string;
  repoUrl: string;
  scmPlugin: string;
  base: string;
  description: string;
  setupCommand: string;
  checksCommand: string;
  mergeOrder: number;
}

export function formsFromRepos(repos: readonly ProjectRepo[]): RepoForm[] {
  return [...repos]
    .sort((a, b) => a.mergeOrder - b.mergeOrder)
    .map((r, n) => ({ key: `r${n}`, id: r.id, repoUrl: r.repoUrl, scmPlugin: r.scmPlugin, base: r.base, description: r.description, setupCommand: r.setupCommand, checksCommand: r.checks.command, mergeOrder: r.mergeOrder }));
}

/** Neues, leeres Repo am Ende der Reihenfolge; das SCM-Plugin des Haupt-Repos ist vorbelegt */
export function addRepo(forms: readonly RepoForm[], scmPlugin: string): RepoForm[] {
  const used = new Set(forms.map((f) => f.key));
  let n = forms.length;
  while (used.has(`r${n}`)) n += 1;
  return [...forms, { key: `r${n}`, id: "", repoUrl: "", scmPlugin, base: "", description: "", setupCommand: "", checksCommand: "", mergeOrder: forms.length + 1 }];
}

export const removeRepo = (forms: readonly RepoForm[], key: string): RepoForm[] => renumber(forms.filter((f) => f.key !== key));

/** Nummeriert die Reihenfolge neu: 1, 2, … (das Haupt-Repo hat 0 und kommt bei Gleichstand zuerst) */
export const renumber = (forms: readonly RepoForm[]): RepoForm[] => forms.map((f, i) => ({ ...f, mergeOrder: i + 1 }));

/** Verschiebt ein Repo um `delta` Plätze (−1 = früher) und nummeriert neu; außerhalb der Liste ändert sich nichts */
export function moveRepo(forms: readonly RepoForm[], key: string, delta: -1 | 1): RepoForm[] {
  const from = forms.findIndex((f) => f.key === key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= forms.length) return [...forms];
  const next = [...forms];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item as RepoForm);
  return renumber(next);
}

/** Körper für `PUT /api/projects/:id/repos` (in der Reihenfolge der Liste) */
export function reposBody(forms: readonly RepoForm[]): ProjectRepo[] {
  return forms.map((f) => ({ id: f.id.trim(), repoUrl: f.repoUrl.trim(), scmPlugin: f.scmPlugin.trim(), base: f.base.trim(), description: f.description.trim(), setupCommand: f.setupCommand, checks: { command: f.checksCommand }, mergeOrder: f.mergeOrder }));
}

/** Ein Problem der Eingabe: Schlüssel unter `repos.error.*` und Platzhalter */
export interface RepoProblem {
  key: string;
  params: Record<string, string | number>;
}

const normalizeUrl = (url: string): string => url.trim().replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();

/** Wie `mainRepoId` des Servers: ID des Haupt-Repos aus dem Namen der URL */
export function mainRepoId(repoUrl: string): string {
  const last = repoUrl.trim().replace(/[/\\]+$/, "").split(/[/\\:]/).pop() ?? "";
  const id = last.replace(/\.git$/i, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20).replace(/-+$/g, "");
  return id === "" ? "main" : id;
}

/** Alle Probleme der Liste (leer = in Ordnung): ID-Muster, reserviert, doppelt, gleich dem Haupt-Repo, URL doppelt oder mit Zugangsdaten, mehr als 5 */
export function validateForms(forms: readonly RepoForm[], main: { repoUrl: string }): RepoProblem[] {
  const out: RepoProblem[] = [];
  if (forms.length > MAX_EXTRA_REPOS) out.push({ key: "repos.error.tooMany", params: { max: MAX_EXTRA_REPOS } });
  const mainId = mainRepoId(main.repoUrl);
  const ids = new Set<string>();
  const urls = new Set<string>([normalizeUrl(main.repoUrl)]);
  for (const f of forms) {
    const id = f.id.trim();
    const label = id === "" ? "?" : id;
    if (!REPO_ID_PATTERN.test(id)) out.push({ key: "repos.error.idPattern", params: { id: label } });
    else {
      if (RESERVED_REPO_IDS.includes(id)) out.push({ key: "repos.error.idReserved", params: { id } });
      if (id === mainId) out.push({ key: "repos.error.idMain", params: { id } });
      if (ids.has(id)) out.push({ key: "repos.error.idDuplicate", params: { id } });
      ids.add(id);
    }
    const url = f.repoUrl.trim();
    if (url === "") out.push({ key: "repos.error.urlMissing", params: { id: label } });
    else {
      if (urls.has(normalizeUrl(url))) out.push({ key: "repos.error.urlDuplicate", params: { id: label } });
      urls.add(normalizeUrl(url));
      if (/^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*@/i.test(url)) out.push({ key: "repos.error.urlCredentials", params: { id: label } });
    }
    if (f.scmPlugin.trim() === "") out.push({ key: "repos.error.pluginMissing", params: { id: label } });
  }
  return out;
}

/** Zustand eines PR bzw. der Gruppe in einer Dimension */
export type Tri = "passed" | "running" | "failed" | "unknown";

export type GroupState = "stopped" | "merged" | "partial" | "failed" | "running" | "passed" | "open";

export interface GroupSummary {
  /** Anzahl PRs */
  count: number;
  /** Davon gemergt */
  mergedCount: number;
  /** Gemeinsamer CI-Stand: ein roter PR = `failed`; sonst `running`, wenn einer läuft; alle grün = `passed`; sonst `unknown` (auch bei fehlenden Angaben) */
  ci: Tri;
  /** Gemeinsames Review: alle `done` = `passed`, einer `pending` = `running`; ohne Angaben `unknown` */
  review: Tri;
  /** Gemeinsamer Merge-Zustand: alle / teilweise / kein PR gemergt */
  merge: "all" | "partial" | "none";
  /** Gesamteindruck für Chip und Kopf: Stopp vor allem, dann gemergt, teilweise gemergt, rot, läuft, alle grün, sonst offen (unbekannt) */
  state: GroupState;
}

/** Gemeinsamer Stand einer PR-Gruppe aus ihren Mitgliedern. Fehlende Angaben sind „unbekannt“ und nie grün. */
export function groupSummary(members: readonly PrGroupMember[], status?: PrGroupStatus): GroupSummary {
  const open = members.filter((m) => m.merged !== true);
  const mergedCount = members.length - open.length;
  const ciOf = (m: PrGroupMember): Tri => (m.ci === undefined ? "unknown" : m.ci);
  const ci: Tri = open.some((m) => ciOf(m) === "failed") ? "failed" : open.some((m) => ciOf(m) === "running") ? "running" : open.length === 0 || open.every((m) => ciOf(m) === "passed") ? (members.length === 0 ? "unknown" : "passed") : "unknown";
  const reviewOf = (m: PrGroupMember): Tri => (m.review === "done" ? "passed" : m.review === "pending" ? "running" : "unknown");
  const review: Tri = open.some((m) => reviewOf(m) === "running") ? "running" : open.length === 0 || open.every((m) => reviewOf(m) === "passed") ? (members.length === 0 ? "unknown" : "passed") : "unknown";
  const merge = mergedCount === 0 ? "none" : mergedCount === members.length ? "all" : "partial";
  const state: GroupState = status === "stopped" ? "stopped" : status === "merged" || merge === "all" ? "merged" : merge === "partial" ? "partial" : ci === "failed" ? "failed" : ci === "running" ? "running" : ci === "passed" ? "passed" : "open";
  return { count: members.length, mergedCount, ci, review, merge, state };
}
