import type { AgentEvent } from "@quine/plugin-sdk";
import { detectLimitEvent, detectLimitText, type LimitInfo } from "./limits.js";
import { FILE_TOOLS, approvalFor, relativeToWorkspace } from "./tools.js";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const MAX_MODELS = 20;
const MAX_MODEL_NAME = 100;
/** Nur endliche Zahlen >= 0; alles andere (auch Text) entfällt. */
const nonNegative = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

type ModelEntry = NonNullable<Extract<AgentEvent, { type: "usage" }>["models"]>[number];

/** `modelUsage` der CLI: je Modellname Tokens und Kosten. Tolerant gelesen, Ungültiges entfällt. */
function readModels(v: unknown): ModelEntry[] {
  if (!isObject(v)) return [];
  const out: ModelEntry[] = [];
  for (const [name, raw] of Object.entries(v)) {
    if (out.length >= MAX_MODELS) break;
    if (name === "" || name.length > MAX_MODEL_NAME || !isObject(raw)) continue;
    const input = nonNegative(raw["inputTokens"]);
    const output = nonNegative(raw["outputTokens"]);
    const cacheRead = nonNegative(raw["cacheReadInputTokens"]);
    const cacheWrite = nonNegative(raw["cacheCreationInputTokens"]);
    const costUsd = nonNegative(raw["costUSD"]);
    out.push({
      model: name,
      ...(input === undefined ? {} : { input }),
      ...(output === undefined ? {} : { output }),
      ...(cacheRead === undefined ? {} : { cacheRead }),
      ...(cacheWrite === undefined ? {} : { cacheWrite }),
      ...(costUsd === undefined ? {} : { costUsd }),
    });
  }
  return out;
}

const MAX_TEXT = 4000;
const MAX_SUMMARY = 2000;
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Meldung eines abgelehnten Werkzeugs in einem `tool_result` (die CLI nennt die Ablehnung im Text). */
const DENIAL = /(requested permissions? to use|haven'?t granted|requires? (?:user |your )?approval|auto-?denied|blocked by (?:a )?permission)/i;

/** `tool_call` mit den additiven Feldern für das Live-Log der Subagents (Entscheidung 0049, Baustein F); das SDK kennt sie nicht. */
type ToolCallEvent = Extract<AgentEvent, { type: "tool_call" }> & { id?: string; parentId?: string };

const MAX_ID = 200;

export interface FinishInfo {
  /** Exitcode des Prozesses */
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
}

/** `mcp__<server>__<werkzeug>` → Server und Werkzeug (Server-IDs enthalten kein `__`) */
export function parseMcpTool(name: string): { server: string; tool: string } | undefined {
  const m = /^mcp__([A-Za-z0-9_-]+?)__(.+)$/.exec(name);
  return m === null ? undefined : { server: m[1] as string, tool: m[2] as string };
}

/**
 * Übersetzt den Stream von `claude -p --output-format stream-json --verbose` in `AgentEvent`s.
 * Eine Zeile rein, null bis mehrere Ereignisse raus. Garantiert genau ein `done` über `feed` und `finish`.
 *
 * Aufgezeichnet (Claude Code 2.1.330): `system/init`, `system/api_retry`, `assistant` (auch synthetisch mit
 * `error`), `result` (auch bei Fehlern mit `subtype: "success"` und `is_error: true`). Nach Dokumentation
 * des Formats, aber nicht aufgezeichnet: `assistant` mit `tool_use`, `user` mit `tool_result`,
 * `rate_limit_event`, nicht abgefragte Werkzeuge in `permission_denials`. Unbekannte Ereignistypen werden ignoriert.
 */
export class StreamTranslator {
  private readonly pending = new Map<string, { name: string; input: unknown; startedAt: number }>();
  private readonly denied = new Set<string>();
  private limit: LimitInfo = { limitHit: false };
  private apiError: string | undefined;
  private done = false;
  /** Im Strom kam ein Subagent-Aufruf vor (`parent_tool_use_id` oder Werkzeug `Agent`/`Task`); nur für den Hinweis im Live-Log. */
  private sawSubagent = false;
  /** Ids der `Agent`/`Task`-Aufrufe; abgelehnte zählen nicht (es lief kein Subagent). */
  private readonly subagentCalls = new Set<string>();
  /** Aus `system/init`: Version und Modell der CLI */
  version: string | undefined;
  model: string | undefined;

  constructor(private readonly options: TranslatorOptions) {}

  get finished(): boolean {
    return this.done;
  }

  feed(line: string): AgentEvent[] {
    const trimmed = line.trim();
    if (trimmed === "") return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Keine JSON-Zeile (z. B. eine Fehlermeldung der CLI auf stdout): im Log zeigen, nicht verschlucken.
      return [{ type: "message", text: clip(this.options.redact(trimmed), MAX_TEXT) }];
    }
    if (!isObject(parsed)) return [];
    switch (parsed["type"]) {
      case "system":
        return this.system(parsed);
      case "assistant":
        return this.assistant(parsed);
      case "user":
        return this.user(parsed);
      case "rate_limit_event":
        this.noteLimit(detectLimitEvent(parsed));
        return [];
      case "result":
        return this.result(parsed);
      default:
        return [];
    }
  }

  /** Nach dem Ende des Prozesses: sorgt dafür, dass es genau ein `done` gab. */
  finish(info: FinishInfo): AgentEvent[] {
    if (this.done) return [];
    this.done = true;
    const events: AgentEvent[] = this.limitEvents();
    let summary: string;
    if (info.cancelled) summary = "Lauf abgebrochen";
    else if (info.exitCode === 124) summary = "Zeitlimit erreicht, claude wurde beendet";
    else if (this.apiError !== undefined) summary = this.apiError;
    else if (info.exitCode !== 0) summary = `claude beendete sich mit Code ${info.exitCode}${info.stderr.trim() === "" ? "" : `: ${clip(info.stderr.trim().split("\n").slice(-3).join(" | "), 500)}`}`;
    else summary = "Der Stream endete ohne Ergebnis";
    events.push({ type: "done", ok: false, summary: clip(this.options.redact(summary), MAX_SUMMARY) });
    return events;
  }

  // ---- einzelne Ereignisarten --------------------------------------------

  private system(e: Json): AgentEvent[] {
    if (e["subtype"] === "init") {
      this.version = str(e["claude_code_version"]);
      this.model = str(e["model"]);
      return [];
    }
    if (e["subtype"] === "api_retry") {
      const status = e["error_status"] === null || e["error_status"] === undefined ? "?" : String(e["error_status"]);
      return [{ type: "message", text: `API-Fehler ${status} (${str(e["error"]) ?? "unbekannt"}), neuer Versuch ${num(e["attempt"])}/${num(e["max_retries"])}` }];
    }
    return [];
  }

  private assistant(e: Json): AgentEvent[] {
    this.noteParent(e);
    const message = isObject(e["message"]) ? e["message"] : {};
    const content = Array.isArray(message["content"]) ? message["content"] : [];
    const text = content
      .filter(isObject)
      .filter((b) => b["type"] === "text")
      .map((b) => str(b["text"]) ?? "")
      .join("\n");

    // Fehlermeldungen der CLI selbst (Anmeldung, Limit, API) sind synthetisch; sie stehen später im `done`.
    const synthetic = message["model"] === "<synthetic>" || e["is_api_error_message"] === true || str(e["error"]) !== undefined;
    if (synthetic) {
      if (text !== "") this.apiError = text;
      const found = detectLimitText(text);
      // `error: "rate_limit"` ist ein Limit, auch wenn der Text anders formuliert ist.
      this.noteLimit(str(e["error"]) === "rate_limit" ? { limitHit: true, ...(found.resetsAt === undefined ? {} : { resetsAt: found.resetsAt }) } : found);
      return [];
    }

    const events: AgentEvent[] = [];
    // Nur Nachrichten von Subagents tragen eine gültige `parent_tool_use_id` (String); alles andere entfällt.
    const parent = str(e["parent_tool_use_id"]);
    const parentId = parent === undefined || parent === "" ? undefined : clip(parent, MAX_ID);
    for (const block of content.filter(isObject)) {
      if (block["type"] === "text") {
        const t = str(block["text"])?.trim();
        if (t) events.push({ type: "message", text: clip(this.options.redact(t), MAX_TEXT) });
      } else if (block["type"] === "tool_use") {
        const name = str(block["name"]) ?? "unbekannt";
        const id = str(block["id"]);
        if ((name === "Agent" || name === "Task") && id !== undefined) this.subagentCalls.add(id);
        if (id !== undefined) this.pending.set(id, { name, input: block["input"], startedAt: Date.now() });
        // MCP-Aufrufe (Entscheidung 0037): Server und Werkzeug ins Live-Log, nie die Argumente (können Zugangsdaten enthalten)
        const mcp = parseMcpTool(name);
        const call: ToolCallEvent = {
          type: "tool_call",
          name,
          input: mcp === undefined ? block["input"] : { server: mcp.server, tool: mcp.tool },
          ...(id === undefined || id === "" ? {} : { id: clip(id, MAX_ID) }),
          ...(parentId === undefined ? {} : { parentId }),
        };
        events.push(call);
      }
    }
    return events;
  }

  /** `parent_tool_use_id` (Nachricht eines Subagents) ist nicht gemessen; nur tolerant gelesen. */
  private noteParent(e: Json): void {
    if (str(e["parent_tool_use_id"]) !== undefined) this.sawSubagent = true;
  }

  private user(e: Json): AgentEvent[] {
    this.noteParent(e);
    const message = isObject(e["message"]) ? e["message"] : {};
    const content = Array.isArray(message["content"]) ? message["content"] : [];
    const events: AgentEvent[] = [];
    for (const block of content.filter(isObject)) {
      if (block["type"] !== "tool_result") continue;
      const id = str(block["tool_use_id"]);
      const call = id === undefined ? undefined : this.pending.get(id);
      if (id !== undefined) this.pending.delete(id);
      if (!call) continue;
      const mcp = parseMcpTool(call.name);
      const denial = block["is_error"] === true && DENIAL.test(textOf(block["content"]));
      if (mcp !== undefined && !denial) {
        const ms = Math.max(0, Date.now() - call.startedAt);
        events.push({ type: "message", text: `MCP ${mcp.server}/${mcp.tool}: ${block["is_error"] === true ? "Fehler" : "ok"} (${ms} ms)` });
      }
      if (block["is_error"] === true) {
        if (DENIAL.test(textOf(block["content"]))) {
          if (id !== undefined) this.denied.add(id);
          events.push(approvalFor(call.name, call.input));
        }
        continue;
      }
      const field = FILE_TOOLS[call.name];
      const path = field === undefined ? undefined : str(isObject(call.input) ? call.input[field] : undefined);
      if (path !== undefined) events.push({ type: "file_change", path: relativeToWorkspace(path, this.options.workspace) });
    }
    return events;
  }

  private result(e: Json): AgentEvent[] {
    this.done = true;
    const events: AgentEvent[] = [];

    // Abgelehnte Werkzeuge, die im Strom nicht schon gemeldet wurden (die Liste im Ergebnis ist verbindlich).
    const denials = Array.isArray(e["permission_denials"]) ? e["permission_denials"].filter(isObject) : [];
    for (const d of denials) {
      const id = str(d["tool_use_id"]);
      if (id !== undefined && this.denied.has(id)) continue;
      events.push(approvalFor(str(d["tool_name"]) ?? "unbekannt", d["tool_input"]));
    }

    const usage = isObject(e["usage"]) ? e["usage"] : {};
    // Eingabe + Ausgabe + Cache-Lesen + Cache-Schreiben; fehlende, negative oder ungültige Werte zählen als 0.
    const count = (v: unknown): number => {
      const n = num(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const usageTokens =
      count(usage["input_tokens"]) +
      count(usage["output_tokens"]) +
      count(usage["cache_read_input_tokens"]) +
      count(usage["cache_creation_input_tokens"]);
    const costUsd = nonNegative(e["total_cost_usd"]);
    const models = readModels(e["modelUsage"]);
    // `usage` kann nur den Hauptlauf zeigen; `modelUsage` führt je Modell auch die der Subagents. Nie addieren
    // (der Hauptlauf steht in beiden Feldern), sondern die größere Summe nehmen (Entscheidung 0049, Baustein C).
    const modelTokens = models.reduce((sum, m) => sum + (m.input ?? 0) + (m.output ?? 0) + (m.cacheRead ?? 0) + (m.cacheWrite ?? 0), 0);
    const tokens = Math.max(usageTokens, modelTokens);
    const deniedIds = new Set([...this.denied, ...denials.map((d) => str(d["tool_use_id"]) ?? "")]);
    if (this.sawSubagent || [...this.subagentCalls].some((id) => !deniedIds.has(id))) {
      events.push({
        type: "message",
        text: "Subagents: Verbrauch aus dem Ergebnis der CLI (modelUsage, total_cost_usd) übernommen; ob die CLI Subagents dort einschließt, ist nicht belegt (VERIFIED.md)",
      });
    }
    // Kosten 0 ohne Tokens und Modelle (fehlgeschlagener Lauf) sind keine Meldung wert.
    if (tokens > 0 || (costUsd !== undefined && costUsd > 0) || models.length > 0) {
      events.push({
        type: "usage",
        ...(tokens > 0 ? { tokens } : {}),
        ...(costUsd === undefined ? {} : { costUsd }),
        ...(models.length > 0 ? { models } : {}),
      });
    }

    const text = str(e["result"]) ?? "";
    const isError = e["is_error"] === true || (str(e["subtype"]) ?? "success") !== "success";
    if (isError) {
      this.noteLimit(detectLimitText(text));
      if (e["api_error_status"] === 429 && !this.limit.limitHit) this.noteLimit({ limitHit: true });
    }
    events.push(...this.limitEvents());

    events.push({ type: "done", ok: !isError, summary: clip(this.options.redact(this.summary(e, text, isError)), MAX_SUMMARY) });
    return events;
  }

  private summary(e: Json, text: string, isError: boolean): string {
    const subtype = str(e["subtype"]);
    if (subtype === "error_max_turns") return "Maximale Rundenzahl erreicht" + (text ? `: ${text}` : "");
    if (subtype === "error_max_budget_usd") return "Kostengrenze erreicht" + (text ? `: ${text}` : "");
    if (subtype === "error_during_execution") {
      const errors = Array.isArray(e["errors"]) ? e["errors"].filter((x): x is string => typeof x === "string") : [];
      return `Fehler bei der Ausführung${errors.length > 0 ? `: ${errors.join("; ")}` : text ? `: ${text}` : ""}`;
    }
    if (text !== "") return text;
    return isError ? (this.apiError ?? "Lauf fehlgeschlagen") : "Fertig";
  }

  private noteLimit(info: LimitInfo): void {
    if (!info.limitHit) return;
    const resetsAt = info.resetsAt ?? this.limit.resetsAt;
    this.limit = resetsAt === undefined ? { limitHit: true } : { limitHit: true, resetsAt };
  }

  private limitEvents(): AgentEvent[] {
    if (!this.limit.limitHit) return [];
    const event: AgentEvent = { type: "usage", limitHit: true, ...(this.limit.resetsAt === undefined ? {} : { resetsAt: this.limit.resetsAt }) };
    this.limit = { limitHit: false }; // nur einmal melden
    return [event];
  }
}

/** Text eines `tool_result`-Inhalts (String oder Liste von Blöcken). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (isObject(b) ? (str(b["text"]) ?? "") : "")).join("\n");
  return "";
}
