/** Projektauswahl der Seitenleiste: `?project=<id>` (gilt für das Board, andere Seiten ignorieren es). */
export const PROJECT_PARAM = "project";
export const ALL_PROJECTS_LABEL = "Alle Projekte";

export interface ProjectOption {
  id: string;
  name: string;
}

/** Die gewählte Projekt-ID; fehlend, leer oder unbekannt heißt „Alle Projekte“ (`undefined`). */
export function selectedProjectId(params: URLSearchParams | { get(name: string): string | null }, projects: readonly ProjectOption[]): string | undefined {
  const id = params.get(PROJECT_PARAM);
  if (!id) return undefined;
  return projects.some((p) => p.id === id) ? id : undefined;
}

/** Neue Query für die Auswahl; `undefined` entfernt den Parameter, andere Parameter bleiben. Ergebnis ohne führendes `?`. */
export function projectQuery(current: string | URLSearchParams, projectId: string | undefined): string {
  const params = new URLSearchParams(typeof current === "string" ? current : current.toString());
  if (projectId) params.set(PROJECT_PARAM, projectId);
  else params.delete(PROJECT_PARAM);
  return params.toString();
}

/** Adresse nach der Auswahl (Pfad bleibt). */
export function projectHref(pathname: string, current: string | URLSearchParams, projectId: string | undefined): string {
  const query = projectQuery(current, projectId);
  return query === "" ? pathname : `${pathname}?${query}`;
}

/** Text der Auswahl. */
export function projectLabel(projects: readonly ProjectOption[], selected: string | undefined): string {
  return projects.find((p) => p.id === selected)?.name ?? ALL_PROJECTS_LABEL;
}
