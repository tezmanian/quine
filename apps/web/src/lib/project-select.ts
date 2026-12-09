import { PAUSED_SUFFIX } from "./pause";

/** Projektauswahl der Seitenleiste: `?project=<id>` (gilt für das Board, andere Seiten ignorieren es). */
export const PROJECT_PARAM = "project";
export const ALL_PROJECTS_LABEL = "Alle Projekte";

export interface ProjectOption {
  id: string;
  name: string;
  /** Das Projekt ist pausiert (`project.paused`); die Auswahl hängt „(pausiert)“ an den Namen */
  paused?: boolean;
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

/** Name in der Auswahl: bei pausierten Projekten mit „(pausiert)“ dahinter. */
export function optionName(project: ProjectOption): string {
  return project.paused === true ? `${project.name} ${PAUSED_SUFFIX}` : project.name;
}

/** Text der Auswahl. */
export function projectLabel(projects: readonly ProjectOption[], selected: string | undefined): string {
  const project = projects.find((p) => p.id === selected);
  return project ? optionName(project) : ALL_PROJECTS_LABEL;
}
