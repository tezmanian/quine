import type { TFunction } from "@/i18n/translate";
import type { WorkerAssignment } from "./types";

/*
 * Zuweisung von Projekten an Worker (`workers.allowed`). Die Liste speichert nur der Server; hier steht, was die Oberfläche daraus macht.
 * Die Regeln der Kennung spiegeln `WORKER_ID_PATTERN` des Servers (maßgeblich).
 */

export const WORKER_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
export const MAX_ALLOWED_WORKERS = 50;

/** Zeilenliste → Kennungen: Zeilen trimmen, leere und doppelte weg (Reihenfolge bleibt). */
export function parseWorkerLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const id = line.trim();
    if (id !== "" && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Kennungen → Zeilenliste, wie der Server sie speichert. */
export function toWorkerLines(ids: readonly string[]): string {
  return [...new Set(ids.map((i) => i.trim()).filter((i) => i !== ""))].join("\n");
}

/** Meldung zur ersten ungültigen Zeile oder zu vieler Kennungen; `null`, wenn alles gültig ist. */
export function validateWorkerLines(text: string, t: TFunction): string | null {
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const id = line.trim();
    if (id !== "" && !WORKER_ID_PATTERN.test(id)) return t("workerAssignment.error.line", { line: index + 1 });
  }
  return parseWorkerLines(text).length > MAX_ALLOWED_WORKERS ? t("workerAssignment.error.count", { max: MAX_ALLOWED_WORKERS }) : null;
}

export interface WorkerChoice {
  id: string;
  checked: boolean;
  /** Der Worker hat sich gemeldet (sonst: nur in der Liste, noch nie gemeldet) */
  reported: boolean;
}

/**
 * Auswahl und freie Eingabe aus dem gespeicherten Wert: Kontrollkästchen für jeden gemeldeten Worker (angehakt, wenn in der Liste),
 * dazu die Kennungen der Liste ohne Meldung als freie Eingabe (`extra`, Zeilenliste).
 */
export function splitSelection(current: string, reported: readonly string[]): { choices: WorkerChoice[]; extra: string } {
  const ids = parseWorkerLines(current);
  const choices = reported.map((id) => ({ id, checked: ids.includes(id), reported: true }));
  return { choices, extra: toWorkerLines(ids.filter((id) => !reported.includes(id))) };
}

/** Ausgewählte Kennungen und freie Eingabe → Zeilenliste für den Server. */
export function joinSelection(selected: readonly string[], extra: string): string {
  return toWorkerLines([...selected, ...parseWorkerLines(extra)]);
}

/** Hinweis „Kein zugewiesener Worker erreichbar: …“; `undefined`, wenn nichts zu zeigen ist (keine Zuweisung oder einer erreichbar). */
export function assignmentHint(assignment: WorkerAssignment | undefined, t: TFunction): string | undefined {
  if (!assignment || assignment.allowed.length === 0 || assignment.reachable) return undefined;
  return t("workerAssignment.hint", { workers: assignment.allowed.join(", ") });
}

/** Je Worker-Kennung die Projekte (mit Namen, nach Name sortiert), die ihn ausdrücklich zuweisen; Projekte, die es nicht mehr gibt, entfallen. */
export function workerProjects(assignments: Record<string, string[]> | undefined, projects: readonly { id: string; name: string }[]): Record<string, { id: string; name: string }[]> {
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const out: Record<string, { id: string; name: string }[]> = {};
  for (const [workerId, ids] of Object.entries(assignments ?? {})) {
    out[workerId] = ids.filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id) as string })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
  return out;
}
