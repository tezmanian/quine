import type { Workspace } from "@quine/plugin-sdk";

/**
 * Obergrenze und Tiefe der Subagents (Entscheidung 0049, Baustein B).
 *
 * Primäre Grenze sind die Umgebungsvariablen der CLI (`buildEnv`); hier steht die Gegenprüfung:
 * ein `PreToolUse`-Hook (Skript im Konfigurationsverzeichnis des Laufs) mit Zähler und Sperre sowie ein Auswerter für den Stream.
 * Alles fail closed: ein kaputter Zähler, eine kaputte Eingabe oder eine nicht erhältliche Sperre lehnen den Aufruf ab.
 */

/** Name des Werkzeugs seit Claude Code 2.1.63 und sein Alias (Nachtrag der Entscheidung 0049) */
export const SUBAGENT_TOOLS: readonly string[] = ["Agent", "Task"];
export const SUBAGENT_MATCHER = SUBAGENT_TOOLS.join("|");
export const SUBAGENT_MIN = 1;
export const SUBAGENT_MAX = 8;

/** Hook-Skript (Node, ohne Abhängigkeiten); Aufruf: `node guard.js <Verzeichnis> <max>`, Ereignis auf stdin. */
export const GUARD_SCRIPT = String.raw`"use strict";
// Quine subagent guard (decision 0049, block B): counts concurrent Agent/Task calls, allows depth 1 only.
// Fails closed: any problem with input, counter or lock denies the call.
const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[2] || "";
const max = Number(process.argv[3]);
const counterFile = path.join(dir, "counter.json");
const lockDir = path.join(dir, "lock");
const violationsFile = path.join(dir, "violations.log");

function respond(decision, reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } }));
}
function violation(reason) {
  try { fs.appendFileSync(violationsFile, reason.replace(/[\r\n]+/g, " ") + "\n", { mode: 0o600 }); } catch (e) { /* the deny below still holds */ }
  respond("deny", reason);
}
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function withLock(fn) {
  let locked = false;
  for (let i = 0; i < 400 && !locked; i++) {
    try { fs.mkdirSync(lockDir, { mode: 0o700 }); locked = true; } catch (e) { sleep(10 + (i % 7)); }
  }
  if (!locked) throw new Error("lock not available");
  try { return fn(); } finally { try { fs.rmdirSync(lockDir); } catch (e) { /* ignore */ } }
}
function readActive() {
  const n = JSON.parse(fs.readFileSync(counterFile, "utf8")).active;
  if (!Number.isInteger(n) || n < 0) throw new Error("bad counter");
  return n;
}
function writeActive(n) { fs.writeFileSync(counterFile, JSON.stringify({ active: n }), { mode: 0o600 }); }

function main(raw) {
  let input;
  try { input = JSON.parse(raw); } catch (e) { return violation("Subagents: hook input is not valid JSON, call denied"); }
  if (input === null || typeof input !== "object") return violation("Subagents: hook input is not an object, call denied");
  if (input.tool_name !== "Agent" && input.tool_name !== "Task") return;
  const event = input.hook_event_name;
  const fromSubagent = typeof input.agent_id === "string" && input.agent_id !== "";
  if (event === "PostToolUse" || event === "PostToolUseFailure") {
    if (fromSubagent) return;
    try { withLock(() => writeActive(Math.max(0, readActive() - 1))); } catch (e) { /* the next call fails closed on a broken counter */ }
    return;
  }
  if (!Number.isInteger(max) || max < 1) return violation("Subagents: invalid limit in the guard, call denied");
  if (fromSubagent) return violation("Subagents: nesting denied, subagents may not start subagents (depth 1)");
  try {
    const allowed = withLock(() => {
      const active = readActive();
      if (active >= max) return false;
      writeActive(active + 1);
      return true;
    });
    if (!allowed) return violation("Subagents: limit of " + max + " concurrent subagents reached, call denied");
    // Within the limit: no output. An explicit "allow" would bypass the CLI permission check (--allowedTools).
  } catch (e) {
    violation("Subagents: counter not usable, call denied (" + String(e && e.message).slice(0, 80) + ")");
  }
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => main(raw));
`;

export interface SubagentGuard {
  /** Verzeichnis mit Skript, Zähler und Verstoßdatei */
  dir: string;
  violationsPath: string;
  /** Anteil für `--settings` (`hooks`) */
  settings: { hooks: Record<string, unknown> };
}

/** `max`: ganze Zahl 1–8 */
export function isValidSubagentMax(max: unknown): max is number {
  return typeof max === "number" && Number.isInteger(max) && max >= SUBAGENT_MIN && max <= SUBAGENT_MAX;
}

/** Hook-Einstellung für `--settings`; Pre zählt hoch, Post (auch bei Fehler) zählt herunter */
export function guardHookSettings(dir: string, max: number): SubagentGuard["settings"] {
  const entry = [{ matcher: SUBAGENT_MATCHER, hooks: [{ type: "command", command: `node ${dir}/guard.js ${dir} ${max}`, timeout: 30 }] }];
  return { hooks: { PreToolUse: entry, PostToolUse: entry, PostToolUseFailure: entry } };
}

/**
 * Legt Skript, Zähler (0) und leere Verstoßdatei im Konfigurationsverzeichnis des Laufs an (Modus 0600, Verzeichnis 0700).
 * Wirft bei Fehlern; der Aufrufer bricht den Lauf dann ab (fail closed).
 */
export async function prepareSubagentGuard(ws: Workspace, configDir: string, max: number): Promise<SubagentGuard> {
  if (!isValidSubagentMax(max)) throw new Error(`Subagent-Grenze ungültig: ${String(max)}`);
  if (!/^\/[A-Za-z0-9_./-]+$/.test(configDir)) throw new Error("Konfigurationsverzeichnis ungültig");
  const dir = `${configDir}/subagent-guard`;
  const script = 'umask 077; mkdir -p "$1" && cat > "$1/guard.js" && printf \'{"active":0}\' > "$1/counter.json" && : > "$1/violations.log"';
  const writer = ws.spawn(["sh", "-c", script, "sh", dir], { stdin: GUARD_SCRIPT, timeoutMs: 30_000 });
  const { code } = await writer.wait();
  if (code !== 0) throw new Error(`Subagent-Zähler konnte nicht angelegt werden: ${writer.stderr().trim().slice(0, 200)}`);
  return { dir, violationsPath: `${dir}/violations.log`, settings: guardHookSettings(dir, max) };
}

/** Zeilen der Verstoßdatei (Ablehnungen des Hooks); wirft nie */
export async function readGuardViolations(ws: Workspace, guard: SubagentGuard): Promise<string[]> {
  try {
    const r = await ws.exec(["cat", "--", guard.violationsPath], { timeoutMs: 30_000 });
    if (r.code !== 0) return [];
    return r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "").slice(0, 50);
  } catch {
    return [];
  }
}

/**
 * Wertet den Stream aus (`tool_use`/`tool_result` mit Name `Agent`/`Task`): mehr als `max` gleichzeitige Aufrufe oder ein Aufruf aus einem Subagent
 * (`parent_tool_use_id` gesetzt) ist ein Verstoß; hat die CLI die Ablehnung des Hooks nicht eingehalten, bricht der Adapter den Lauf ab.
 * Hintergrund-Subagents enden für die Zählung mit ihrem frühen `tool_result`; die Umgebungsvariable der CLI bleibt die primäre Grenze.
 */
export class SubagentStreamMonitor {
  private readonly active = new Set<string>();
  /** Aufrufe über der Grenze oder verschachtelt: der Hook muss sie ablehnen (`tool_result` mit `is_error`); sonst Verstoß */
  private readonly suspects = new Set<string>();
  private anonymous = 0;
  constructor(private readonly max: number) {}

  /** Liefert eine Meldung bei Verstoß, sonst `undefined` */
  feed(line: string): string | undefined {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (msg === null || typeof msg !== "object") return undefined;
    const m = msg as { type?: unknown; parent_tool_use_id?: unknown; message?: { content?: unknown } };
    const content = m.message?.content;
    if (!Array.isArray(content)) return undefined;
    const parent = typeof m.parent_tool_use_id === "string" && m.parent_tool_use_id !== "" ? m.parent_tool_use_id : undefined;
    // Ein Subagent, dessen Start hätte abgelehnt werden müssen, arbeitet tatsächlich: Umgehung des Hooks
    if (parent !== undefined && this.suspects.has(parent)) return "Subagent über der Obergrenze oder verschachtelt läuft trotz Ablehnung (Hook umgangen)";
    for (const block of content as Array<Record<string, unknown>>) {
      if (block === null || typeof block !== "object") continue;
      if (m.type === "assistant" && block.type === "tool_use" && typeof block.name === "string" && SUBAGENT_TOOLS.includes(block.name)) {
        const id = typeof block.id === "string" ? block.id : `#${(this.anonymous += 1)}`;
        if (parent !== undefined || this.active.size >= this.max) this.suspects.add(id);
        else this.active.add(id);
      } else if (m.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
        if (this.suspects.delete(block.tool_use_id)) {
          if (block.is_error !== true) return "Subagent-Aufruf über der Obergrenze oder verschachtelt wurde nicht abgelehnt (Hook umgangen)";
        } else {
          this.active.delete(block.tool_use_id);
        }
      }
    }
    return undefined;
  }
}
