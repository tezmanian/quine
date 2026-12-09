import type { AgentEvent } from "@quine/plugin-sdk";
import type { HistoryEntry } from "./types";

/**
 * Prüfung vor dem Push (`checks.mode` = enforce): Das SDK kennt kein Ereignis dafür, der Worker schreibt `message`-Ereignisse mit
 * diesem Präfix (gleicher Wortlaut in `apps/worker/src/job.ts`, `CHECKS_PREFIX`).
 */
export const CHECKS_PREFIX = "Prüfung vor dem Push:";

export type ChecksState = "green" | "red" | "info";

export interface ChecksLine {
  state: ChecksState;
  /** Text ohne Präfix */
  text: string;
}

/** Erkennt eine Zeile der Prüfung im Verlauf; `undefined` bei allen anderen Ereignissen. */
export function parseChecksLine(event: AgentEvent): ChecksLine | undefined {
  if (event.type !== "message" || !event.text.startsWith(CHECKS_PREFIX)) return undefined;
  const text = event.text.slice(CHECKS_PREFIX.length).trim();
  const state: ChecksState = text.startsWith("grün") ? "green" : text.startsWith("rot") || text.startsWith("nicht ausführbar") ? "red" : "info";
  return { state, text };
}

/** Ergebnisse der Prüfläufe (grün/rot, Runde n von m, Dauer) eines Laufs in der Reihenfolge des Verlaufs. */
export function summarizeChecks(entries: readonly HistoryEntry[]): ChecksLine[] {
  return entries.flatMap(({ event }) => {
    const line = parseChecksLine(event);
    return line && line.state !== "info" ? [line] : [];
  });
}
