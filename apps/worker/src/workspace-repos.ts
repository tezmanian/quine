/**
 * Arbeitsbereich bei Projekten mit mehreren Repos (Entscheidung 0039, Baustein A): reine Logik für Pfade, Präfixe und die Auswahl der
 * Repos, für die Vorbereitung und Prüfungen laufen. Ein Projekt mit einem Repo bleibt unter `/workspace` (alles wie bisher).
 */

export const WORKSPACE_ROOT = "/workspace";

/** Ein Repo eines Projekts, wie der Server es im Claim nennt (Befehle roh: leer = Wert des Projekts) */
export interface RepoInfo {
  id: string;
  main: boolean;
  repoUrl: string;
  scmPlugin: string;
  base: string;
  description: string;
  setupCommand: string;
  checks: { command: string };
  mergeOrder: number;
}

/** Nur bei mindestens zwei Repos gilt der Mehr-Repo-Arbeitsbereich */
export const isMultiRepo = (repos: readonly RepoInfo[] | undefined): repos is readonly RepoInfo[] => repos !== undefined && repos.length > 1;

/** Meldet das Sandbox-Plugin die Fähigkeit, weitere Repos unter `/workspace/<id>` einzuhängen? (Duck-Typing, fail-closed) */
export const supportsMultiRepoMounts = (sandbox: unknown): boolean =>
  typeof sandbox === "object" && sandbox !== null && (sandbox as { capabilities?: { multiRepoMounts?: unknown } }).capabilities?.multiRepoMounts === true;

export const mainRepo = (repos: readonly RepoInfo[]): RepoInfo | undefined => repos.find((r) => r.main);

/** Ordner des Repos im Container: `/workspace/<id>` bei mehreren Repos, sonst `/workspace` */
export function repoPath(repos: readonly RepoInfo[] | undefined, id: string | undefined): string {
  if (!isMultiRepo(repos) || id === undefined) return WORKSPACE_ROOT;
  return `${WORKSPACE_ROOT}/${id}`;
}

/** Zerlegt `<repo-id>:<pfad>`; ohne bekannten Präfix ist `repo` leer und `path` der ganze Text */
export function splitRepoPath(file: string, repos: readonly RepoInfo[] | undefined): { repo: string | undefined; path: string } {
  const m = /^([a-z0-9-]{1,20}):(.+)$/.exec(file);
  if (m === null || !repos?.some((r) => r.id === m[1])) return { repo: undefined, path: file };
  return { repo: m[1] as string, path: m[2] as string };
}

/** Repos, die die Dateien eines Plans nennen (Reihenfolge der Repos); Dateien ohne bekannten Präfix zählen nicht */
export function reposOfFiles(files: readonly string[], repos: readonly RepoInfo[]): RepoInfo[] {
  const named = new Set(files.map((f) => splitRepoPath(f, repos).repo).filter((r): r is string => r !== undefined));
  return repos.filter((r) => named.has(r.id));
}

/** Repos, für die Vorbereitung bzw. Prüfung läuft: die des Plans; nennt der Plan keine, alle (bei einem Repo: das eine) */
export function reposToPrepare(files: readonly string[], repos: readonly RepoInfo[] | undefined): RepoInfo[] {
  if (!isMultiRepo(repos)) return [];
  const named = reposOfFiles(files, repos);
  return named.length > 0 ? named : [...repos];
}

export interface CheckUnit {
  /** Repo-ID; leer = Arbeitsbereich-Wurzel (Ein-Repo-Projekt oder gemeinsame Prüfung) */
  repo: string | undefined;
  cwd: string | undefined;
  command: string;
}

/**
 * Prüfeinheiten für die geänderten Repos: Hat ein Repo einen eigenen `checks.command`, läuft er in seinem Ordner. Alle geänderten
 * Repos ohne eigenen Befehl teilen sich den Befehl des Projekts, der einmal im Wurzelordner läuft (er kennt die Repos als Ordner).
 */
export function checkUnits(changed: readonly RepoInfo[], repos: readonly RepoInfo[], projectCommand: string): CheckUnit[] {
  const units: CheckUnit[] = [];
  const shared = changed.filter((r) => r.checks.command.trim() === "");
  for (const r of changed) if (r.checks.command.trim() !== "") units.push({ repo: r.id, cwd: repoPath(repos, r.id), command: r.checks.command });
  if (shared.length > 0 && projectCommand.trim() !== "") units.push({ repo: undefined, cwd: undefined, command: projectCommand });
  return units;
}

/** Vorbereitungseinheiten: `setupCommand` des Repos, sonst der Projektbefehl im Ordner des Repos; leere Befehle entfallen */
export function setupUnits(targets: readonly RepoInfo[], repos: readonly RepoInfo[], projectCommand: string): CheckUnit[] {
  return targets
    .map((r) => ({ repo: r.id as string | undefined, cwd: repoPath(repos, r.id) as string | undefined, command: r.setupCommand.trim() !== "" ? r.setupCommand : projectCommand }))
    .filter((u) => u.command.trim() !== "");
}
