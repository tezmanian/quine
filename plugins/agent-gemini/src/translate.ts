import type { AgentEvent } from "@quine/plugin-sdk";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

const MAX_TEXT = 4000;
const MAX_SUMMARY = 2000;
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Kontingent erschöpft (HTTP 429 / `RESOURCE_EXHAUSTED`). Wortlaut nach Dokumentation, nicht aus einem Lauf (VERIFIED.md). */
const LIMIT = /quota exceeded|RESOURCE_EXHAUSTED|exceeded your .*quota|usage limit/i;

/** Werkzeuge der CLI, die Dateien schreiben (Parameter `file_path`) */
const WRITE_TOOLS = new Set(["write_file", "replace"]);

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
  /** Modell der Aufgabe, falls bekannt (sonst das der `init`-Zeile) */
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
 * Übersetzt `gemini --output-format stream-json` (JSONL) in `AgentEvent`s. Über `feed` und `finish` entsteht genau ein `done`.
 *
 * **Nicht aufgezeichnet** (die CLI war ohne Zugang nicht ausführbar), nur nach Dokumentation: `init` (`session_id`, `model`),
 * `message` (`role`, `content`, `delta`), `tool_use` (`tool_name`, `tool_id`, `parameters`), `tool_result` (`tool_id`, `status`,
 * `output`), `error` (`severity`, `message`), `result` (`status`, `error`, `stats`). Unbekannte Ereignisse werden ignoriert.
 */
export class StreamTranslator {
  private done = false;
  private lastMessage: string | undefined;
  private lastError: string | undefined;
  private limitHit = false;
  private pending = "";
  private model: string | undefined;
  private readonly tools = new Map<string, { name: string; path?: string }>();
  /** Aus `init` */
  sessionId: string | undefined;

  constructor(private readonly options: TranslatorOptions) {
    this.model = options.model;
  }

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
      return [...this.flush(), { type: "message", text: clip(this.options.redact(trimmed), MAX_TEXT) }];
    }
    if (!isObject(parsed)) return [];
    switch (parsed["type"]) {
      case "init":
        this.sessionId = str(parsed["session_id"]);
        this.model ??= str(parsed["model"]);
        return [];
      case "message":
        return this.message(parsed);
      case "tool_use":
        return [...this.flush(), ...this.toolUse(parsed)];
      case "tool_result":
        return [...this.flush(), ...this.toolResult(parsed)];
      case "error": {
        const message = str(parsed["message"]);
        if (message === undefined) return [];
        this.noteError(message);
        return [...this.flush(), { type: "message", text: clip(this.options.redact(message), MAX_TEXT) }];
      }
      case "result":
        return this.result(parsed);
      default:
        return [];
    }
  }

  /** Nach dem Ende des Prozesses: sorgt dafür, dass es genau ein `done` gab. */
  finish(info: FinishInfo): AgentEvent[] {
    if (this.done) return [];
    const events = this.flush();
    this.done = true;
    events.push(...this.limitEvents());
    let summary: string;
    if (info.cancelled) summary = "Lauf abgebrochen";
    else if (info.exitCode === 124) summary = "Zeitlimit erreicht, gemini wurde beendet";
    else if (this.lastError !== undefined) summary = this.lastError;
    else if (info.exitCode !== 0) summary = `gemini beendete sich mit Code ${info.exitCode}${info.stderr.trim() === "" ? "" : `: ${clip(info.stderr.trim().split("\n").slice(-3).join(" | "), 500)}`}`;
    else summary = "Der Stream endete ohne Ergebnis";
    if (LIMIT.test(info.stderr) && !events.some((e) => e.type === "usage")) events.unshift({ type: "usage", limitHit: true });
    events.push({ type: "done", ok: false, summary: clip(this.options.redact(summary), MAX_SUMMARY) });
    return events;
  }

  private noteError(message: string): void {
    if (LIMIT.test(message)) this.limitHit = true;
    this.lastError = message;
  }

  private limitEvents(): AgentEvent[] {
    if (!this.limitHit) return [];
    this.limitHit = false;
    return [{ type: "usage", limitHit: true }];
  }

  /** Gesammelte Teilstücke der Antwort als eine Nachricht ausgeben */
  private flush(): AgentEvent[] {
    const text = this.pending.trim();
    this.pending = "";
    if (text === "") return [];
    this.lastMessage = text;
    return [{ type: "message", text: clip(this.options.redact(text), MAX_TEXT) }];
  }

  private message(e: Json): AgentEvent[] {
    if (e["role"] !== "assistant") return [];
    const content = str(e["content"]);
    if (content === undefined) return [];
    if (e["delta"] === true) {
      this.pending += content;
      return [];
    }
    return [...this.flush(), ...this.whole(content)];
  }

  private whole(content: string): AgentEvent[] {
    this.pending = content;
    return this.flush();
  }

  private toolUse(e: Json): AgentEvent[] {
    const name = str(e["tool_name"]);
    if (name === undefined) return [];
    const params = isObject(e["parameters"]) ? e["parameters"] : {};
    const id = str(e["tool_id"]);
    const path = str(params["file_path"]) ?? str(params["path"]);
    if (id !== undefined) this.tools.set(id, { name, ...(path === undefined ? {} : { path }) });
    // Nie der Inhalt (write_file.content) oder beliebige Argumente: nur Befehl bzw. Pfad
    const command = str(params["command"]);
    const input: Json = command !== undefined ? { command: clip(this.options.redact(command), 1000) } : path !== undefined ? { path: clip(this.options.redact(path), 500) } : {};
    return [{ type: "tool_call", name, input }];
  }

  private toolResult(e: Json): AgentEvent[] {
    const id = str(e["tool_id"]);
    const tool = id === undefined ? undefined : this.tools.get(id);
    if (tool === undefined || e["status"] !== "success" || !WRITE_TOOLS.has(tool.name) || tool.path === undefined) return [];
    const rel = relativeInside(tool.path, this.options.workspace);
    return rel === undefined ? [] : [{ type: "file_change", path: rel }];
  }

  private result(e: Json): AgentEvent[] {
    const events = this.flush();
    this.done = true;
    const stats = isObject(e["stats"]) ? e["stats"] : {};
    const input = count(stats["input_tokens"]);
    const output = count(stats["output_tokens"]);
    const cached = Math.min(count(stats["cached"]), input);
    const tokens = count(stats["total_tokens"]) || input + output;
    // Nur, was die CLI ausgibt: Tokens, keine Währung (Entscheidung 0046, Annahme 2)
    if (tokens > 0) {
      const model = this.model;
      events.push({
        type: "usage",
        tokens,
        ...(model === undefined || input + output === 0 ? {} : { models: [{ model, input: input - cached, output, cacheRead: cached }] }),
      });
    }
    if (e["status"] === "success") {
      events.push({ type: "done", ok: true, summary: clip(this.options.redact(this.lastMessage ?? "Fertig"), MAX_SUMMARY) });
      return events;
    }
    const error = isObject(e["error"]) ? e["error"] : {};
    const message = str(error["message"]) ?? this.lastError ?? "Lauf fehlgeschlagen";
    if (LIMIT.test(message)) this.limitHit = true;
    events.push(...this.limitEvents(), { type: "done", ok: false, summary: clip(this.options.redact(message), MAX_SUMMARY) });
    return events;
  }
}
