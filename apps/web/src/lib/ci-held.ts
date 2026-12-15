import type { AgentEvent } from "@quine/plugin-sdk";
import type { HistoryEntry } from "./types";

/**
 * Zurückgehaltene CI-Dateien (Entscheidung 0045): Das SDK kennt kein Ereignis dafür, der Worker schreibt ein `message`-Ereignis mit
 * diesem Präfix (gleicher Wortlaut in `apps/worker/src/job.ts`, `reportCiHeld`).
 */
export const CI_HELD_PREFIX = "CI-Dateien zurückgehalten:";

export interface CiHeldLine {
  /** Dateiliste aus der Meldung (ohne Schlusssatz), als Text; höchstens 300 Zeichen */
  files: string;
  at?: string;
}

const MAX_FILES_TEXT = 300;

/** Erkennt die Meldung im Verlauf; `undefined` bei allen anderen Ereignissen. */
export function parseCiHeldLine(event: AgentEvent): CiHeldLine | undefined {
  if (event.type !== "message" || !event.text.startsWith(CI_HELD_PREFIX)) return undefined;
  let files = event.text.slice(CI_HELD_PREFIX.length).trim();
  const end = files.indexOf(". Der Vorschlag");
  if (end >= 0) files = files.slice(0, end);
  if (files.length > MAX_FILES_TEXT) files = `${files.slice(0, MAX_FILES_TEXT - 1)}…`;
  return { files };
}

/** Meldungen eines Laufs in der Reihenfolge des Verlaufs. */
export function summarizeCiHeld(entries: readonly HistoryEntry[]): CiHeldLine[] {
  return entries.flatMap(({ event, at }) => {
    const line = parseCiHeldLine(event);
    return line ? [{ ...line, at }] : [];
  });
}
