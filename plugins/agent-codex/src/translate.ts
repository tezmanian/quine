import type { AgentEvent } from "@quine/plugin-sdk";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

const MAX_TEXT = 4000;
const MAX_SUMMARY = 2000;
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Wortlaut des Abo-Limits der CLI 0.174.0 („You've hit your usage limit …“, aus den Zeichenketten der Binärdatei, nicht aus einem Lauf) */
const LIMIT = /hit your usage limit|usage_limit_reached/i;

export interface FinishInfo {
  exitCode: number;
  /** letzte Zeilen von stderr (bereits geschwärzt) */
  stderr: string;
  cancelled: boolean;
}

export interface TranslatorOptions {
  /** Wo der Klon im Container liegt (für relative Pfade in `file_change`) */
  workspace: string;
  /** Entfernt Zugangsdaten aus Text, der nach außen geht */
  redact: (text: string) => string;
  /** Modell der Aufgabe, falls bekannt (für die Aufschlüsselung der Tokens) */
  model?: string | undefined;
}

/** Pfad relativ zum Klon; Pfade außerhalb (absolut woanders oder mit `..`) ergeben `undefined`. */
export function relativeInside(path: string, workspace: string): string | undefined {
  const base = workspace.endsWith("/") ? workspace : `${workspace}/`;
  const rel = path.startsWith("/") ? (path.startsWith(base) ? path.slice(base.length) : undefined) : path.replace(/^\.\//, "");
  if (rel === undefined || rel === "" || rel.split("/").includes("..")) return undefined;
  return rel;
}

/**
 * Übersetzt `codex exec --json` (JSONL) in `AgentEvent`s. Eine Zeile rein, null bis mehrere Ereignisse raus; über `feed`
 * und `finish` entsteht genau ein `done`.
 *
 * Aufgezeichnet (0.174.0, ohne Anmeldung und ohne Netz): `thread.started`, `turn.started`, `error` (Wiederverbindung),
 * `item.completed` mit `item.type: "error"`. Nach Dokumentation/Quelle, nicht aufgezeichnet: `item.started`/`item.completed` mit
 * `agent_message`, `command_execution`, `file_change`, `mcp_tool_call`, `reasoning`, `turn.completed` (usage), `turn.failed`.
 * Unbekannte Ereignisse und Elementarten werden ignoriert.
 */
export class StreamTranslator {
  private done = false;
  private lastMessage: string | undefined;
  private lastError: string | undefined;
  private limitHit = false;
  private readonly started = new Set<string>();
  /** Aus `thread.started` */
  threadId: string | undefined;

  constructor(private readonly options: TranslatorOptions) {}

  get finished(): boolean {
    return this.done;
  }

  feed(line: string): AgentEvent[] {
    const trimmed = line.trim();
    if (trimmed === "" || this.done) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [{ type: "message", text: clip(this.options.redact(trimmed), MAX_TEXT) }];
    }
    if (!isObject(parsed)) return [];
    switch (parsed["type"]) {
      case "thread.started":
        this.threadId = str(parsed["thread_id"]);
        return [];
      case "item.started":
      case "item.updated":
      case "item.completed":
        return this.item(parsed, parsed["type"] === "item.completed");
      case "turn.completed":
        return this.turnCompleted(parsed);
      case "turn.failed":
        return this.turnFailed(parsed);
      case "error": {
        const message = str(parsed["message"]);
        if (message === undefined) return [];
        this.noteError(message);
        // Wiederverbindungen sind kein Ende: das Live-Log zeigt sie, der Lauf geht weiter
        return [{ type: "message", text: clip(this.options.redact(message), MAX_TEXT) }];
      }
      default:
        return [];
    }
  }

  /** Nach dem Ende des Prozesses: sorgt dafür, dass es genau ein `done` gab. */
  finish(info: FinishInfo): AgentEvent[] {
    if (this.done) return [];
    this.done = true;
    const events = this.limitEvents();
    let summary: string;
    if (info.cancelled) summary = "Lauf abgebrochen";
    else if (info.exitCode === 124) summary = "Zeitlimit erreicht, codex wurde beendet";
    else if (this.lastError !== undefined) summary = this.lastError;
    else if (info.exitCode !== 0) summary = `codex beendete sich mit Code ${info.exitCode}${info.stderr.trim() === "" ? "" : `: ${clip(info.stderr.trim().split("\n").slice(-3).join(" | "), 500)}`}`;
    else summary = "Der Stream endete ohne Ergebnis";
    events.push({ type: "done", ok: false, summary: clip(this.options.redact(summary), MAX_SUMMARY) });
    return events;
  }

  private noteError(message: string): void {
    if (LIMIT.test(message)) this.limitHit = true;
    // Wiederverbindungsmeldungen sind keine Fehlerursache; die letzte echte Meldung zählt
    if (!/^Reconnecting\.\.\./.test(message)) this.lastError = message;
  }

  private limitEvents(): AgentEvent[] {
    if (!this.limitHit) return [];
    this.limitHit = false;
    return [{ type: "usage", limitHit: true }];
  }

  private item(e: Json, completed: boolean): AgentEvent[] {
    const item = isObject(e["item"]) ? e["item"] : undefined;
    if (item === undefined) return [];
    const id = str(item["id"]);
    const type = str(item["type"]);
    const events: AgentEvent[] = [];
    const announce = (event: AgentEvent): void => {
      // Ein Aufruf wird nur einmal gemeldet: bei item.started oder, falls das fehlt, bei item.completed
      if (id !== undefined) {
        if (this.started.has(id)) return;
        this.started.add(id);
      }
      events.push(event);
    };
    switch (type) {
      case "agent_message": {
        const text = str(item["text"])?.trim();
        if (completed && text) {
          this.lastMessage = text;
          events.push({ type: "message", text: clip(this.options.redact(text), MAX_TEXT) });
        }
        break;
      }
      case "command_execution": {
        const command = str(item["command"]);
        if (command !== undefined) announce({ type: "tool_call", name: "shell", input: { command: clip(this.options.redact(command), 1000) } });
        break;
      }
      case "mcp_tool_call": {
        // Nur Server und Werkzeug, nie die Argumente (können Zugangsdaten enthalten)
        const server = str(item["server"]) ?? "?";
        const tool = str(item["tool"]) ?? "?";
        announce({ type: "tool_call", name: `mcp__${server}__${tool}`, input: { server, tool } });
        if (completed) events.push({ type: "message", text: `MCP ${server}/${tool}: ${item["status"] === "failed" || item["error"] ? "Fehler" : "ok"}` });
        break;
      }
      case "file_change": {
        if (!completed || item["status"] === "failed") break;
        const changes = Array.isArray(item["changes"]) ? item["changes"].filter(isObject) : [];
        for (const change of changes) {
          const path = str(change["path"]);
          const rel = path === undefined ? undefined : relativeInside(path, this.options.workspace);
          if (rel !== undefined) events.push({ type: "file_change", path: rel });
        }
        break;
      }
      case "error": {
        const message = str(item["message"]);
        if (completed && message !== undefined) {
          this.noteError(message);
          events.push({ type: "message", text: clip(this.options.redact(message), MAX_TEXT) });
        }
        break;
      }
      default:
        break;
    }
    return events;
  }

  private turnCompleted(e: Json): AgentEvent[] {
    this.done = true;
    const events: AgentEvent[] = [];
    const usage = isObject(e["usage"]) ? e["usage"] : {};
    // `input_tokens` enthält die Cache-Treffer (`cached_input_tokens`), `output_tokens` die Denk-Tokens: Summe = Eingabe + Ausgabe
    const input = count(usage["input_tokens"]);
    const output = count(usage["output_tokens"]);
    const cached = Math.min(count(usage["cached_input_tokens"]), input);
    const tokens = input + output;
    if (tokens > 0) {
      const model = this.options.model;
      events.push({
        type: "usage",
        tokens,
        ...(model === undefined ? {} : { models: [{ model, input: input - cached, output, cacheRead: cached }] }),
      });
    }
    events.push({ type: "done", ok: true, summary: clip(this.options.redact(this.lastMessage ?? "Fertig"), MAX_SUMMARY) });
    return events;
  }

  private turnFailed(e: Json): AgentEvent[] {
    this.done = true;
    const error = isObject(e["error"]) ? e["error"] : {};
    const message = str(error["message"]) ?? this.lastError ?? "Lauf fehlgeschlagen";
    if (LIMIT.test(message)) this.limitHit = true;
    return [...this.limitEvents(), { type: "done", ok: false, summary: clip(this.options.redact(message), MAX_SUMMARY) }];
  }
}
