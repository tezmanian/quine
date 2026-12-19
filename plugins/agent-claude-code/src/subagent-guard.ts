import { createHash } from "node:crypto";
import type { Workspace } from "@quine/plugin-sdk";

/**
 * Obergrenze und Tiefe der Subagents (Entscheidung 0049, Baustein B).
 *
 * Primäre Grenze sind die Umgebungsvariablen der CLI (`buildEnv`); hier steht die Gegenprüfung:
 * Hooks (Skript im Konfigurationsverzeichnis des Laufs) mit Zähler und Sperre sowie ein Auswerter für den Stream im Host-Prozess.
 * Alles fail closed: ein kaputter Zähler, eine kaputte Eingabe oder eine nicht erhältliche Sperre lehnen den Aufruf ab.
 *
 * Risikobewertung: Im Container gibt es keinen zweiten Benutzer (das Workspace-SDK kennt keine `user`-Option), der Agent läuft mit Bash
 * unter demselben Benutzer wie der Hook. Schreibschutz des Skripts (0444 im Verzeichnis 0555) hält ihn nur auf, bis er `chmod` ruft.
 * Deshalb prüft der Adapter nach dem Lauf Skript (SHA-256) und Zähler von außen (`checkGuardIntegrity`); der Stream-Auswerter und die
 * Umgebungsvariablen der CLI liegen außerhalb der Reichweite des Agenten. Schlimmstenfalls laufen mehr als `max` Subagents gleichzeitig,
 * begrenzt durch die Umgebungsvariable, den Auswerter und die Zeitgrenze; Rechte weiten Subagents nicht aus (sie erben die Berechtigungen).
 */

/** Name des Werkzeugs seit Claude Code 2.1.63 und sein Alias (Nachtrag der Entscheidung 0049) */
export const SUBAGENT_TOOLS: readonly string[] = ["Agent", "Task"];
export const SUBAGENT_MATCHER = SUBAGENT_TOOLS.join("|");
export const SUBAGENT_MIN = 1;
/** Obergrenze der Entscheidung 0049 (Abschnitt 4, Offener Punkt 2); Server und Worker klemmen auf denselben Wert */
export const SUBAGENT_MAX = 4;

/**
 * Hook-Skript (Node, ohne Abhängigkeiten); Aufruf: `node guard.js <Verzeichnis> <max>`, Ereignis auf stdin.
 * Zähler, Sperre und Verstoßdatei liegen in `<Verzeichnis>/state/`, das Skript selbst schreibgeschützt daneben.
 *
 * Zählung: `pending` = vom Hook zugelassene Aufrufe, deren Subagent noch nicht gestartet ist; `running` = `agent_id`s gestarteter Subagents.
 * Hintergrund-Subagents beenden ihren `Agent`-Aufruf sofort und laufen weiter; deshalb gibt erst `SubagentStop` den Platz frei (nicht `PostToolUse`).
 * Ein nie gemeldetes `SubagentStop` (Absturz) belegt den Platz bis zum Laufende: bewusst konservativ, ggf. unnötig streng.
 */
export const GUARD_SCRIPT = String.raw`"use strict";
// Quine subagent guard (decision 0049, block B): counts concurrent subagents (PreToolUse -> SubagentStart -> SubagentStop), allows depth 1 only.
// Fails closed: any problem with input, counter or lock denies the call.
const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[2] || "";
const max = Number(process.argv[3]);
const stateDir = path.join(dir, "state");
const counterFile = path.join(stateDir, "counter.json");
const lockDir = path.join(stateDir, "lock");
const violationsFile = path.join(stateDir, "violations.log");

function respond(decision, reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } }));
}
function violation(reason, deny) {
  try { fs.appendFileSync(violationsFile, reason.replace(/[\r\n]+/g, " ") + "\n", { mode: 0o600 }); } catch (e) { /* the deny below still holds */ }
  if (deny) respond("deny", reason);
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
function readState() {
  const s = JSON.parse(fs.readFileSync(counterFile, "utf8"));
  const ok = s !== null && typeof s === "object" && Number.isInteger(s.pending) && s.pending >= 0 && Array.isArray(s.running)
    && s.running.every((x) => typeof x === "string" && x !== "") && new Set(s.running).size === s.running.length;
  if (!ok) throw new Error("bad counter");
  return { pending: s.pending, running: s.running };
}
function writeState(s) { fs.writeFileSync(counterFile, JSON.stringify({ pending: s.pending, running: s.running }), { mode: 0o600 }); }

function main(raw) {
  let input;
  try { input = JSON.parse(raw); } catch (e) { return violation("Subagents: hook input is not valid JSON, call denied", true); }
  if (input === null || typeof input !== "object") return violation("Subagents: hook input is not an object, call denied", true);
  const event = input.hook_event_name;
  const agentId = typeof input.agent_id === "string" ? input.agent_id : "";
  if (event === "SubagentStart" || event === "SubagentStop") {
    if (agentId === "") return violation("Subagents: " + event + " without agent_id, state not changed", false);
    try {
      withLock(() => {
        const s = readState();
        if (event === "SubagentStart") {
          if (!s.running.includes(agentId)) s.running.push(agentId);
          s.pending = Math.max(0, s.pending - 1);
        } else if (s.running.includes(agentId)) {
          s.running = s.running.filter((x) => x !== agentId);
        } else {
          violation("Subagents: SubagentStop for unknown agent_id, state not changed", false);
          return;
        }
        writeState(s);
      });
    } catch (e) { violation("Subagents: counter not usable at " + event + " (" + String(e && e.message).slice(0, 80) + ")", false); }
    return;
  }
  if (input.tool_name !== "Agent" && input.tool_name !== "Task") return;
  const fromSubagent = agentId !== "";
  if (event === "PostToolUseFailure") {
    // The call failed before a subagent started: give back the pending slot only (a started subagent is released by SubagentStop).
    if (fromSubagent) return;
    try { withLock(() => { const s = readState(); s.pending = Math.max(0, s.pending - 1); writeState(s); }); } catch (e) { /* the next call fails closed on a broken counter */ }
    return;
  }
  if (event !== "PreToolUse") return;
  if (!Number.isInteger(max) || max < 1) return violation("Subagents: invalid limit in the guard, call denied", true);
  if (fromSubagent) return violation("Subagents: nesting denied, subagents may not start subagents (depth 1)", true);
  try {
    const allowed = withLock(() => {
      const s = readState();
      if (s.pending + s.running.length >= max) return false;
      s.pending += 1;
      writeState(s);
      return true;
    });
    if (!allowed) return violation("Subagents: limit of " + max + " concurrent subagents reached, call denied", true);
    // Within the limit: no output. An explicit "allow" would bypass the CLI permission check (--allowedTools).
  } catch (e) {
    violation("Subagents: counter not usable, call denied (" + String(e && e.message).slice(0, 80) + ")", true);
  }
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => main(raw));
`;

export const GUARD_SCRIPT_SHA256 = createHash("sha256").update(GUARD_SCRIPT).digest("hex");

export interface SubagentGuard {
  /** Verzeichnis mit dem Skript (schreibgeschützt) und `state/` */
  dir: string;
  scriptPath: string;
  counterPath: string;
  violationsPath: string;
  /** SHA-256 des Skripts, im Host-Prozess beim Anlegen gebildet */
  scriptSha256: string;
  /** Anteil für `--settings` (`hooks`) */
  settings: { hooks: Record<string, unknown> };
}

/** `max`: ganze Zahl 1–4 */
export function isValidSubagentMax(max: unknown): max is number {
  return typeof max === "number" && Number.isInteger(max) && max >= SUBAGENT_MIN && max <= SUBAGENT_MAX;
}

/**
 * Hook-Einstellung für `--settings`: `PreToolUse` zählt `pending` hoch, `SubagentStart` macht daraus einen laufenden Subagent,
 * `SubagentStop` gibt den Platz frei, `PostToolUseFailure` gibt nur `pending` zurück (Aufruf scheiterte vor dem Start).
 * `PostToolUse` ist bewusst nicht eingetragen: bei Hintergrund-Subagents endet der Aufruf sofort, der Subagent läuft weiter.
 */
export function guardHookSettings(dir: string, max: number): SubagentGuard["settings"] {
  const command = { type: "command", command: `node ${dir}/guard.js ${dir} ${max}`, timeout: 30 };
  const tool = [{ matcher: SUBAGENT_MATCHER, hooks: [command] }];
  const all = [{ hooks: [command] }];
  return { hooks: { PreToolUse: tool, PostToolUseFailure: tool, SubagentStart: all, SubagentStop: all } };
}

/** Form des Zählers: `{ pending: ganze Zahl ≥ 0, running: eindeutige, nicht leere Zeichenketten }`; die alte Form `{ active }` gilt als ungültig */
export function isValidGuardState(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const s = value as { pending?: unknown; running?: unknown };
  if (typeof s.pending !== "number" || !Number.isInteger(s.pending) || s.pending < 0) return false;
  if (!Array.isArray(s.running)) return false;
  const ids = s.running as unknown[];
  return ids.every((x) => typeof x === "string" && x !== "") && new Set(ids).size === ids.length;
}

/**
 * Legt im Konfigurationsverzeichnis des Laufs an: `subagent-guard/` (0555) mit `guard.js` (0444) und daneben `state/` (0700) mit Zähler,
 * Sperre und leerer Verstoßdatei. So lässt sich das Skript weder ersetzen noch löschen, ohne vorher `chmod` zu rufen (vollständiger Schutz
 * ist ohne zweiten Benutzer nicht möglich, siehe oben; `checkGuardIntegrity` deckt den Rest von außen ab).
 * Wirft bei Fehlern; der Aufrufer bricht den Lauf dann ab (fail closed).
 */
export async function prepareSubagentGuard(ws: Workspace, configDir: string, max: number): Promise<SubagentGuard> {
  if (!isValidSubagentMax(max)) throw new Error(`Subagent-Grenze ungültig: ${String(max)}`);
  if (!/^\/[A-Za-z0-9_./-]+$/.test(configDir)) throw new Error("Konfigurationsverzeichnis ungültig");
  const dir = `${configDir}/subagent-guard`;
  const script =
    'umask 077; mkdir -p "$1/state" && cat > "$1/guard.js" && printf \'{"pending":0,"running":[]}\' > "$1/state/counter.json" && : > "$1/state/violations.log" && chmod 0444 "$1/guard.js" && chmod 0700 "$1/state" && chmod 0555 "$1"';
  const writer = ws.spawn(["sh", "-c", script, "sh", dir], { stdin: GUARD_SCRIPT, timeoutMs: 30_000 });
  const { code } = await writer.wait();
  if (code !== 0) throw new Error(`Subagent-Zähler konnte nicht angelegt werden: ${writer.stderr().trim().slice(0, 200)}`);
  return {
    dir,
    scriptPath: `${dir}/guard.js`,
    counterPath: `${dir}/state/counter.json`,
    violationsPath: `${dir}/state/violations.log`,
    scriptSha256: GUARD_SCRIPT_SHA256,
    settings: guardHookSettings(dir, max),
  };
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
 * Prüft von außen (Adapter, nicht der Agent), ob Skript und Zähler unverändert und brauchbar sind:
 * SHA-256 des Skripts gegen den beim Anlegen gemerkten Wert, Zähler lesbar und in gültiger Form.
 * Liefert eine Meldung bei Abweichung („Subagent-Wächter manipuliert …“), sonst `undefined`; wirft nie (Fehler beim Prüfen zählen als Abweichung).
 */
export async function checkGuardIntegrity(ws: Workspace, guard: SubagentGuard): Promise<string | undefined> {
  const tampered = (what: string) => `Subagent-Wächter manipuliert (${what})`;
  try {
    const sum = await ws.exec(["sha256sum", "--", guard.scriptPath], { timeoutMs: 30_000 });
    const hash = sum.code === 0 ? sum.stdout.trim().split(/\s+/)[0] : undefined;
    if (hash !== guard.scriptSha256) return tampered("Skript verändert oder nicht lesbar");
    const counter = await ws.exec(["cat", "--", guard.counterPath], { timeoutMs: 30_000 });
    if (counter.code !== 0) return tampered("Zähler nicht lesbar");
    let parsed: unknown;
    try {
      parsed = JSON.parse(counter.stdout);
    } catch {
      return tampered("Zähler ungültig");
    }
    if (!isValidGuardState(parsed)) return tampered("Zähler ungültig");
    return undefined;
  } catch {
    return tampered("Prüfung nicht möglich");
  }
}

/**
 * Muster im `tool_result` des Starts, an denen der Auswerter einen Hintergrundstart erkennt. Das echte Format ist nicht belegt (nachgebaute Fixtures,
 * `inbox/2026-12-17-subagents-b-befunde.md`); ohne sicheres Muster zählt der Auswerter konservativ weiter.
 */
export const BACKGROUND_RESULT_PATTERNS: readonly RegExp[] = [/async_launched/i, /(?:running|started|launched|runs?) in (?:the )?background/i];
/** Kennung des Subagents im Ergebnis des Starts (zur Zuordnung der Abschlussmeldung) */
export const AGENT_ID_PATTERN = /agent[_-]?id["']?\s*[:=]\s*["']?([A-Za-z0-9_-]+)/i;
/** Abschlussmeldung eines Hintergrund-Subagents im Stream (Text einer Nutzernachricht) und die Kennungen darin */
export const TASK_NOTIFICATION_MARKER = "<task-notification>";
export const NOTIFICATION_ID_PATTERN = /<(?:tool[-_]use[-_]id|task[-_]id|agent[-_]id)>\s*([^<\s]+)\s*</gi;

/**
 * Wertet den Stream aus (`tool_use`/`tool_result` mit Name `Agent`/`Task`): mehr als `max` gleichzeitige Aufrufe oder ein Aufruf aus einem Subagent
 * (`parent_tool_use_id` gesetzt) ist ein Verstoß; hat die CLI die Ablehnung des Hooks nicht eingehalten, bricht der Adapter den Lauf ab.
 * Ein Vordergrund-Aufruf endet mit seinem `tool_result`. Ein Hintergrund-Subagent (`run_in_background` im Aufruf oder Muster im Ergebnis) bleibt
 * aktiv, bis seine Abschlussmeldung (`<task-notification>` mit `tool_use_id` oder `agent_id`) im Stream steht. Ein Aufruf, bei dem weder
 * Vorder- noch Hintergrund sicher ist (`run_in_background` fehlt, kein Muster), endet wie ein Vordergrund-Aufruf mit seinem `tool_result`
 * (sonst bräche bei `max=1` jeder zweite gewöhnliche Aufruf den Lauf ab). Arbeitet ein so freigegebener Subagent danach weiter
 * (`parent_tool_use_id` auf ihn), zählt er wieder; liegt er damit über der Grenze, ist das ein Verstoß. Abschlussmeldungen gelten nur aus
 * Nachrichten der obersten Ebene (ohne `parent_tool_use_id`): Den Text eines Subagents bestimmt der Hauptagent über dessen Prompt.
 * Dieser Auswerter läuft im Host-Prozess und ist vom Agenten nicht erreichbar.
 */
export class SubagentStreamMonitor {
  /** tool_use-Kennung → bekannte Kennungen (eigene und `agent_id`) für die Abschlussmeldung */
  private readonly active = new Map<string, Set<string>>();
  /** Aufrufe mit `run_in_background: false`: enden sicher mit dem `tool_result` */
  private readonly foreground = new Set<string>();
  private readonly background = new Set<string>();
  /** Aufrufe über der Grenze oder verschachtelt: der Hook muss sie ablehnen (`tool_result` mit `is_error`); sonst Verstoß */
  private readonly suspects = new Set<string>();
  /** Mit dem `tool_result` freigegebene Aufrufe ohne sichere Art, samt gemerkten Kennungen (`agent_id`): arbeitet der Subagent danach weiter, zählt er wieder und die spätere Abschlussmeldung findet ihn */
  private readonly endedUnclear = new Map<string, Set<string>>();
  private anonymous = 0;
  constructor(private readonly max: number) {}

  /** Anzahl der derzeit gezählten Aufrufe (zum Testen) */
  get activeCount(): number {
    return this.active.size;
  }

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
    const parent = typeof m.parent_tool_use_id === "string" && m.parent_tool_use_id !== "" ? m.parent_tool_use_id : undefined;
    if (m.type === "user" && typeof content === "string") {
      if (parent === undefined) this.notify(content);
      return undefined;
    }
    if (!Array.isArray(content)) return undefined;
    // Ein Subagent, dessen Start hätte abgelehnt werden müssen, arbeitet tatsächlich: Umgehung des Hooks
    if (parent !== undefined && this.suspects.has(parent)) return "Subagent über der Obergrenze oder verschachtelt läuft trotz Ablehnung (Hook umgangen)";
    // Ein ohne sichere Art freigegebener Aufruf arbeitet weiter: er lief doch im Hintergrund und zählt wieder
    const remembered = parent === undefined ? undefined : this.endedUnclear.get(parent);
    if (parent !== undefined && remembered !== undefined) {
      this.endedUnclear.delete(parent);
      if (this.active.size >= this.max) return "Subagent läuft nach seinem tool_result weiter und überschreitet die Obergrenze";
      this.active.set(parent, new Set([parent, ...remembered]));
      this.background.add(parent);
    }
    for (const block of content as Array<Record<string, unknown>>) {
      if (block === null || typeof block !== "object") continue;
      if (m.type === "assistant" && block.type === "tool_use" && typeof block.name === "string" && SUBAGENT_TOOLS.includes(block.name)) {
        const id = typeof block.id === "string" ? block.id : `#${(this.anonymous += 1)}`;
        if (parent !== undefined || this.active.size >= this.max) {
          this.suspects.add(id);
        } else {
          this.active.set(id, new Set([id]));
          const input = block.input as { run_in_background?: unknown } | null | undefined;
          if (input?.run_in_background === true) this.background.add(id);
          else if (input?.run_in_background === false) this.foreground.add(id);
        }
      } else if (m.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const id = block.tool_use_id;
        if (this.suspects.delete(id)) {
          if (block.is_error !== true) return "Subagent-Aufruf über der Obergrenze oder verschachtelt wurde nicht abgelehnt (Hook umgangen)";
        } else if (this.active.has(id)) {
          this.result(id, block);
        }
      } else if (m.type === "user" && block.type === "text" && typeof block.text === "string" && parent === undefined) {
        this.notify(block.text);
      }
    }
    return undefined;
  }

  /**
   * `tool_result` eines gezählten Aufrufs: Fehler und sicherer Vordergrund enden ihn, ein erkannter Hintergrundstart bleibt bis zur Abschlussmeldung aktiv.
   * Ein Aufruf ohne sichere Art (kein `run_in_background`, kein Muster) endet ebenfalls mit dem `tool_result`, wird aber mit seinen Kennungen gemerkt (`endedUnclear`).
   * Der Text des `tool_result` ist vom Hauptagenten steuerbar (Antwort des Subagents), die gelesene `agent_id` daher nur ein Hinweis (Regel fail closed):
   * Sie wird nur übernommen, wenn sie keinem anderen aktiven oder gemerkten Aufruf gehört; sonst bliebe nur die eigene tool_use-Kennung.
   */
  private result(id: string, block: Record<string, unknown>): void {
    const text = resultText(block.content);
    const isBackground = this.background.has(id) || BACKGROUND_RESULT_PATTERNS.some((p) => p.test(text));
    if (block.is_error === true || !isBackground) {
      const unclear = block.is_error !== true && !this.foreground.has(id);
      const ids = new Set(this.active.get(id) ?? []);
      const late = AGENT_ID_PATTERN.exec(text)?.[1];
      if (late !== undefined && !this.claimedBy(late, id)) ids.add(late);
      this.release(id);
      if (unclear) this.endedUnclear.set(id, ids);
      return;
    }
    if (isBackground) this.background.add(id);
    const agentId = AGENT_ID_PATTERN.exec(text)?.[1];
    if (agentId !== undefined && !this.claimedBy(agentId, id)) this.active.get(id)?.add(agentId);
  }

  /** Gehört die Kennung schon einem anderen aktiven oder gemerkten Aufruf (Schlüssel oder gemerkte Kennung)? */
  private claimedBy(candidate: string, except: string): boolean {
    for (const map of [this.active, this.endedUnclear]) {
      for (const [key, names] of map) {
        if (key !== except && (key === candidate || names.has(candidate))) return true;
      }
    }
    return false;
  }

  /** Abschlussmeldung: gibt jeden gezählten Aufruf frei, dessen Kennung im Text steht */
  private notify(text: string): void {
    if (!text.includes(TASK_NOTIFICATION_MARKER)) return;
    // Nur ganze Kennungen aus den Feldern der Meldung zählen, nie Teilstrings (sonst würde ein kurzer Name fälschlich freigegeben)
    const named = new Set([...text.matchAll(NOTIFICATION_ID_PATTERN)].map((x) => x[1]!));
    for (const [id, names] of [...this.active]) {
      if ([...names].some((n) => named.has(n))) this.release(id);
    }
  }

  private release(id: string): void {
    this.active.delete(id);
    this.foreground.delete(id);
    this.background.delete(id);
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c !== null && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
    .join("\n");
}
