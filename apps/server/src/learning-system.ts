import type { Task } from "@quine/plugin-sdk";

/**
 * Konstanten und Erkennung der System-Aufgabe des Lernlaufs (Entscheidung 0033, Baustein A).
 *
 * `Run.taskId` ist im SDK Pflicht, ein Lernlauf gehört aber zum Projekt, nicht zu einer Aufgabe. Ohne SDK-Änderung (inbox/2026-12-10-projektwissen-lernlauf.md)
 * hängt der Lauf an einer System-Aufgabe je Projekt: `createdBy` = `system:learning`, Status dauerhaft `in-review`. Sie erscheint weder in
 * der Aufgabenliste noch im Export und wird nie gemergt oder geplant.
 */
export const SYSTEM_CREATED_BY = "system:learning";

/** Branch des Learnings-PR und Pfad der Datei im Repo (der Worker prüft den Branch-Namen ebenfalls) */
export const LEARNINGS_BRANCH = "quine/learnings";
export const LEARNINGS_PATH = ".quine/learnings.md";

export const isSystemTask = (task: Pick<Task, "createdBy">): boolean => task.createdBy === SYSTEM_CREATED_BY;
