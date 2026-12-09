import type { SettingsView } from "./types";

/** Schlüssel der Einstellung (Register des Servers, Bereich `project`, Standard `false`). */
export const PAUSED_KEY = "project.paused";

/** Notiz auf Karten pausierter Projekte. */
export const PAUSED_NOTE = "Projekt pausiert";

/** Zusatz hinter dem Projektnamen in der Projektauswahl. */
export const PAUSED_SUFFIX = "(pausiert)";

/** Ist das Projekt pausiert? Aus `GET /api/settings` (`projects[id]["project.paused"]`); ohne Angabe: nein. */
export function isPaused(settings: Pick<SettingsView, "projects"> | undefined, projectId: string): boolean {
  return settings?.projects[projectId]?.[PAUSED_KEY] === true;
}

/** Abfrage für Board und Seitenleiste. */
export function pausedOf(settings: Pick<SettingsView, "projects"> | undefined): (projectId: string) => boolean {
  return (projectId) => isPaused(settings, projectId);
}

/** Beschriftung des Knopfs: im pausierten Projekt „Fortsetzen“, sonst „Pausieren“. */
export function pauseButtonLabel(paused: boolean): string {
  return paused ? "Fortsetzen" : "Pausieren";
}

/** Hinweis auf der Projektseite. */
export const PAUSED_HINT =
  "Pausiert: Für dieses Projekt vergibt Quine keine neuen Jobs. Laufende Jobs laufen zu Ende, wartende starten nach dem Fortsetzen von selbst. Neue Tickets werden angenommen, Freigaben und die Abfrage der Pull Requests laufen weiter.";

/** Inhalt der Änderung: Fortsetzen nimmt den Projektwert zurück (`null`), Pausieren setzt ihn. */
export function pausePatch(paused: boolean): Record<string, boolean | null> {
  return { [PAUSED_KEY]: paused ? true : null };
}
