import type { AgentEvent } from "@quine/plugin-sdk";

export interface LogLine {
  runId: string;
  at: string;
  /** Fortlaufende Nummer je Lauf, vom Server vergeben (Entscheidung 0014, Punkt 7); fehlt nur bei sehr alten Servern */
  seq?: number | undefined;
  event: AgentEvent;
}

const same = (a: LogLine, b: LogLine): boolean => a.runId === b.runId && JSON.stringify(a.event) === JSON.stringify(b.event);

/**
 * Verbindet den Verlauf vom Server mit den Ereignissen, die über den WebSocket kamen, während der Verlauf geladen wurde.
 * Beide tragen `seq` (je Lauf fortlaufend): Was im Verlauf schon steht, wird aus den gepufferten Ereignissen entfernt, der
 * Rest kommt dahinter, nach `seq` sortiert. Ohne `seq` (alter Server) gilt die Überlappung gleicher Ereignisse am Rand.
 */
export function mergeHistory(history: readonly LogLine[], buffered: readonly LogLine[]): LogLine[] {
  const known = new Set(history.flatMap((l) => (l.seq === undefined ? [] : [`${l.runId}#${l.seq}`])));
  const numbered = buffered.filter((l) => l.seq !== undefined);
  const fresh = numbered.filter((l) => !known.has(`${l.runId}#${l.seq}`));
  // doppelt gelieferte gepufferte Ereignisse (gleiche seq) nur einmal
  const seen = new Set<string>();
  const unique = fresh.filter((l) => (seen.has(`${l.runId}#${l.seq}`) ? false : (seen.add(`${l.runId}#${l.seq}`), true)));
  const merged = [...history, ...unique, ...mergeUnnumbered(history, buffered.filter((l) => l.seq === undefined))];
  return sortLines(merged);
}

/** Nach Zeit, bei gleicher Zeit nach Lauf und `seq`; die Reihenfolge der Eingabe bleibt bei Gleichstand erhalten. */
export function sortLines(lines: readonly LogLine[]): LogLine[] {
  return lines
    .map((line, index) => ({ line, index }))
    .sort((a, b) => a.line.at.localeCompare(b.line.at) || (a.line.runId === b.line.runId ? (a.line.seq ?? 0) - (b.line.seq ?? 0) : 0) || a.index - b.index)
    .map((x) => x.line);
}

/** Uhrzeit für das Log (`HH:MM:SS`); `timeZone` nur für Tests. */
export function formatTime(at: string, timeZone?: string, locale = "de"): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, ...(timeZone ? { timeZone } : {}) }).format(date);
}

function mergeUnnumbered(history: readonly LogLine[], buffered: readonly LogLine[]): LogLine[] {
  const result: LogLine[] = [];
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
