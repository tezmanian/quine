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
  /** Zeitpunkt des Ereignisses (ISO) */
  at?: string;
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
  return entries.flatMap(({ event, at }) => {
    const line = parseChecksLine(event);
    return line && line.state !== "info" ? [{ ...line, at }] : [];
  });
}

export interface ChecksAttempt {
  /** Nummer des Versuchs, ab 1 */
  attempt: number;
  /** Zeit der ersten Zeile */
  startedAt: string | undefined;
  lines: ChecksLine[];
}

const ROUND = /Runde (\d+) von (\d+)/;

/**
 * Teilt die Prüfzeilen eines Laufs in Versuche. Ein neuer Versuch beginnt, wenn der vorige abgeschlossen war (grün oder letzte
 * Runde) oder die Rundenzählung nicht weiterläuft (wieder bei „Runde 0“ bzw. nicht größer als zuvor). Heuristik: Das Ereignis
 * trägt keine Versuchsnummer.
 */
export function groupChecksByAttempt(entries: readonly HistoryEntry[]): ChecksAttempt[] {
  const groups: ChecksAttempt[] = [];
  let prev: { state: ChecksState; round: number | undefined; total: number | undefined } | undefined;
  for (const line of summarizeChecks(entries)) {
    const m = ROUND.exec(line.text);
    const round = m ? Number(m[1]) : undefined;
    const total = m ? Number(m[2]) : undefined;
    const finished = prev !== undefined && (prev.state === "green" || (prev.round !== undefined && prev.total !== undefined && prev.round >= prev.total));
    const restarted = prev !== undefined && round !== undefined && prev.round !== undefined && round <= prev.round;
    let group = groups.at(-1);
    if (!group || finished || restarted) {
      group = { attempt: groups.length + 1, startedAt: line.at, lines: [] };
      groups.push(group);
    }
    group.lines.push(line);
    prev = { state: line.state, round, total };
  }
  return groups;
}
