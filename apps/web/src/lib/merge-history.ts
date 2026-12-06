import type { AgentEvent } from "@quine/plugin-sdk";

export interface LogLine {
  runId: string;
  at: string;
  event: AgentEvent;
}

const same = (a: LogLine, b: LogLine): boolean => a.runId === b.runId && JSON.stringify(a.event) === JSON.stringify(b.event);

/**
 * Verbindet den Verlauf vom Server mit den Ereignissen, die über den WebSocket kamen, während der Verlauf geladen wurde.
 * Ereignisse haben keine Nummer; ein Ereignis kann deshalb schon im Verlauf stehen und trotzdem noch einmal vom
 * WebSocket kommen. Gleiche Ereignisse am Ende des Verlaufs und am Anfang der gepufferten werden nur einmal gezeigt
 * (je Lauf, längste Überlappung).
 */
export function mergeHistory(history: readonly LogLine[], buffered: readonly LogLine[]): LogLine[] {
  const result = [...history];
  const byRun = new Map<string, LogLine[]>();
  for (const line of buffered) byRun.set(line.runId, [...(byRun.get(line.runId) ?? []), line]);
  for (const [runId, lines] of byRun) {
    const past = history.filter((l) => l.runId === runId);
    let overlap = 0;
    for (let k = Math.min(past.length, lines.length); k > 0; k--) {
      if (past.slice(past.length - k).every((l, i) => same(l, lines[i] as LogLine))) {
        overlap = k;
        break;
      }
    }
    result.push(...lines.slice(overlap));
  }
  return result;
}

/** Kurzer Text für eine Zeile im Log. */
export function describeEvent(event: AgentEvent): { kind: string; text: string } {
  switch (event.type) {
    case "message":
      return { kind: "Agent", text: event.text };
    case "tool_call":
      return { kind: "Werkzeug", text: `${event.name} ${briefInput(event.input)}`.trim() };
    case "approval_request":
      return { kind: event.risk === "high" ? "Freigabe nötig (hohes Risiko)" : "Freigabe nötig", text: event.action };
    case "file_change":
      return { kind: "Datei", text: event.path };
    case "usage":
      return event.limitHit === true
        ? { kind: "Abo-Limit", text: event.resetsAt ? `erreicht, weiter ab ${event.resetsAt}` : "erreicht" }
        : { kind: "Verbrauch", text: event.tokens === undefined ? "" : `${event.tokens} Token` };
    case "done":
      return { kind: event.ok ? "Fertig" : "Fehlgeschlagen", text: event.summary };
  }
}

function briefInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input.slice(0, 160);
  if (typeof input === "object") {
    const o = input as Record<string, unknown>;
    const first = o["file_path"] ?? o["path"] ?? o["command"] ?? o["pattern"];
    if (typeof first === "string") return first.slice(0, 160);
  }
  return JSON.stringify(input).slice(0, 160);
}
