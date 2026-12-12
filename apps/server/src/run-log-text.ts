import type { AgentEvent } from "@quine/plugin-sdk";
import type { HistoryEntry } from "./run-history.js";

/** Dateiname des Log-Downloads (`quine-<taskId>-<runId>.log.txt`). */
export function logFileName(taskId: string, runId: string): string {
  return `quine-${taskId}-${runId}.log.txt`;
}

function describe(event: AgentEvent): { kind: string; text: string } {
  switch (event.type) {
    case "message":
      return { kind: "message", text: event.text };
    case "tool_call":
      return { kind: "tool_call", text: `${event.name} ${event.input === undefined ? "" : JSON.stringify(event.input)}`.trim() };
    case "approval_request":
      return { kind: "approval_request", text: event.action };
    case "file_change":
      return { kind: "file_change", text: event.path };
    case "usage":
      return { kind: event.limitHit === true ? "limit" : "usage", text: event.limitHit === true ? (event.resetsAt ?? "") : [event.tokens === undefined ? "" : `${event.tokens} tokens`, event.costUsd === undefined ? "" : `${event.costUsd} USD`].filter((s) => s !== "").join(", ") };
    case "done":
      return { kind: event.ok ? "done" : "failed", text: event.summary };
  }
}

/** Kopf der Log-Datei: alle Zeiten sind UTC. */
export const LOG_HEADER = "# Zeiten: UTC (ISO 8601 mit Z)";

/**
 * Textdatei zu einem Lauf: Kopfzeile `# Zeiten: UTC (ISO 8601 mit Z)` (maschinenlesbar, unabhängig von der Zeitzone des Nutzers), dann je Ereignis eine Zeile `<ISO-Zeit> <Phase> <Art> <Text>`, Folgezeilen mehrzeiliger Texte eingerückt.
 * Der Verlauf ist beim Schreiben schon maskiert (Secrets), hier kommt nichts dazu.
 */
export const HISTORY_DELETED_NOTE = "Verlauf gelöscht (Aufbewahrung)";

export function formatRunLog(run: { phase: string }, entries: readonly HistoryEntry[], truncated: boolean, deleted = false): string {
  if (deleted && entries.length === 0) return `# ${HISTORY_DELETED_NOTE}\n`;
  const lines = logEntryTexts(run, entries).map((e) => e.text);
  if (lines.length > 0) lines.unshift(LOG_HEADER);
  if (truncated) lines.push("# Verlauf gekürzt: Größengrenze je Lauf erreicht");
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** Je Ereignis der Text der Logzeile (mit eingerückten Folgezeilen) und die Art (`failed`, `limit`, `message` …); Grundlage für Download und MCP. */
export function logEntryTexts(run: { phase: string }, entries: readonly HistoryEntry[]): { kind: string; text: string }[] {
  return entries.map((e) => {
    const d = describe(e.event);
    const [first = "", ...rest] = d.text.split(/\r?\n/);
    return { kind: d.kind, text: [`${e.at} ${run.phase} ${d.kind} ${first}`.trimEnd(), ...rest.map((l) => `    ${l}`)].join("\n") };
  });
}
