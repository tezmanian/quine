import type { TFunction } from "@/i18n/translate";
import type { SettingsView } from "./types";

/** Schlüssel der Einstellung (Register des Servers, Bereich `project`, Standard `false`). */
export const PAUSED_KEY = "project.paused";

/** Ist das Projekt pausiert? Aus `GET /api/settings` (`projects[id]["project.paused"]`); ohne Angabe: nein. */
export function isPaused(settings: Pick<SettingsView, "projects"> | undefined, projectId: string): boolean {
  return settings?.projects[projectId]?.[PAUSED_KEY] === true;
}

/** Abfrage für Board und Seitenleiste. */
export function pausedOf(settings: Pick<SettingsView, "projects"> | undefined): (projectId: string) => boolean {
  return (projectId) => isPaused(settings, projectId);
}

/** Beschriftung des Knopfs: im pausierten Projekt „Fortsetzen“, sonst „Pausieren“. */
export function pauseButtonLabel(paused: boolean, t: TFunction): string {
  return paused ? t("pause.resumeButton") : t("pause.pauseButton");
}

/** Hinweis auf der Projektseite: Schlüssel `pause.hint`. */

/** Inhalt der Änderung: Fortsetzen nimmt den Projektwert zurück (`null`), Pausieren setzt ihn. */
export function pausePatch(paused: boolean): Record<string, boolean | null> {
  return { [PAUSED_KEY]: paused ? true : null };
}

/** Ist die Aufgabe selbst pausiert (`TaskView.paused`)? */
export function isTaskPaused(task: { paused?: unknown }): boolean {
  return task.paused !== undefined && task.paused !== null;
}

/** Lässt sich die Aufgabe pausieren? Nicht in den Endzuständen `done` und `cancelled`; fortsetzen geht immer. */
export function canPauseTask(task: { status: string; paused?: unknown }): boolean {
  return isTaskPaused(task) || (task.status !== "done" && task.status !== "cancelled");
}
