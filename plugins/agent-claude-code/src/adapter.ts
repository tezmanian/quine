import type { AgentAdapter, AgentEvent, AgentTask, Id, Logger, SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import { hideWorktreeAgents, restoreWorktreeAgents, type HiddenAgents, type RestoreResult } from "./agent-defs.js";
import { ArgumentError, READ_TOOLS_MARKER, buildClaudeArgs, buildEnv, isUuid, mcpConfigJson } from "./args.js";
import { probeMcpTools, type McpProbeResult } from "./mcp-probe.js";
import { prepareSkills } from "./skills.js";
import { SubagentStreamMonitor, checkGuardIntegrity, SUBAGENT_MAX, isValidSubagentMax, prepareSubagentGuard, readGuardViolations, type SubagentGuard } from "./subagent-guard.js";
import { prepareSubagents } from "./subagents.js";
import { StreamTranslator } from "./translate.js";

export const TOKEN_SECRET = "CLAUDE_CODE_OAUTH_TOKEN";

/** Lokale Erweiterung von `AgentTask` (der Worker setzt sie, das SDK bleibt unverändert): Zugangsdaten aus dem Tresor des Servers, nur im Speicher */
interface TaskCredentials {
  readonly values: Readonly<Record<string, string | undefined>>;
}
/** Harte Obergrenze eines Laufs (4 h). Das übliche Zeitlimit `agent.timeoutMs` (Standard 2 h) erzwingt der Worker selbst (Entscheidung 0019). */
export const DEFAULT_TIMEOUT_MS = 4 * 60 * 60_000;
/** Version der CLI im Image der Sandbox (`ARG CLAUDE_CODE_VERSION` im Dockerfile von plugins/sandbox-docker). */
export const DEFAULT_IMAGE_VERSION = "2.1.330";
/**
 * Gibt den Mechanismus der Subagent-Obergrenze frei (Entscheidung 0049, Baustein B). Bleibt `false`, solange `capabilities.subagents` `false` ist:
 * Bausteine A–C sind nicht mit echter CLI belegt, die Freigabe kommt erst mit Baustein E. Dann gilt der Hinweis „vom Plugin nicht unterstützt“.
 */
export const SUBAGENTS_ENABLED = false;

export interface ClaudeCodeDeps {
  /** `PluginContext.secrets`: liefert nur freigegebene Secrets */
  secrets: (name: string) => Promise<string | undefined>;
  log?: Logger | undefined;
  /** Harte Obergrenze der Dauer eines Laufs, Standard 4 Stunden */
  timeoutMs?: number | undefined;
  /** Version von `claude` im Sandbox-Image (Konfiguration `imageVersion`), Standard 2.1.330 */
  imageVersion?: string | undefined;
  /** Nur für Tests: überschreibt `SUBAGENTS_ENABLED` */
  subagentsEnabled?: boolean | undefined;
}

interface RunEntry {
  proc?: SpawnedProcess;
  cancelled: boolean;
}

const AGENTS_DISCARDED_NOTE = "Subagents: Änderungen des Agenten an .claude/agents/ wurden verworfen (Definitionen des Arbeitsbaums wirken nie, Entscheidung 0049)";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * `AgentAdapter` für die Claude-Code-CLI (`claude -p --output-format stream-json`, Entscheidung 0008).
 * `claude` läuft **in der Sandbox** (`ws.spawn`), nie auf dem Rechner des Workers. Die Anmeldung ist das
 * langlebige Abo-Token `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`), das nur diesem Prozess als
 * Umgebungsvariable mitgegeben wird; der Anmeldeordner des Hosts wird nicht benutzt.
 */
export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = "claude-code";
  private readonly runs = new Map<Id, RunEntry>();
  private readonly log: Logger;
  private readonly timeoutMs: number;
  /** Version von `claude` im Sandbox-Image; `detect()` meldet sie, der Worker prüft sie beim Start gegen das Image */
  readonly imageVersion: string;

  constructor(private readonly deps: ClaudeCodeDeps) {
    this.log = deps.log ?? quiet;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.imageVersion = deps.imageVersion ?? DEFAULT_IMAGE_VERSION;
  }

  /**
   * `installed` heißt hier: „Das Sandbox-Image enthält `claude` und der Lauf kann sich anmelden“
   * (Entscheidung 0009, Punkt 5), nicht „`claude` liegt auf dem Rechner des Workers“. Ist das Secret
   * gesetzt, meldet `detect()` `installed: true` mit der konfigurierten `imageVersion` und `auth: "subscription"`;
   * sonst `installed: false` und `auth: "none"`. Der Wert des Tokens wird dafür nur auf „gesetzt“ geprüft, nie
   * ausgegeben oder gespeichert. Ob das Image wirklich diese Version hat, prüft der Worker beim Start mit einer
   * kurzlebigen Sandbox (`claude --version`).
   */
  async detect(): Promise<{ installed: boolean; version?: string; auth: "subscription" | "apikey" | "none" }> {
    return (await this.hasToken()) ? { installed: true, version: this.imageVersion, auth: "subscription" } : { installed: false, auth: "none" };
  }

  private async hasToken(): Promise<boolean> {
    try {
      const value = await this.deps.secrets(TOKEN_SECRET);
      return value !== undefined && value !== "";
    } catch {
      return false;
    }
  }

  async *run(task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
    let redact = (text: string): string => scrub(text, undefined);
    const translator = new StreamTranslator({ workspace: ws.path, redact: (t) => redact(t) });
    const entry: RunEntry = { cancelled: false };
    let configDir: string | undefined;
    let proc: SpawnedProcess | undefined;
    let hidden: HiddenAgents | undefined;
    let guard: SubagentGuard | undefined;
    const startedAt = Date.now();
    /** `done`-Ereignisse des Streams, die mit Zähler erst nach den Ablehnungen des Hooks folgen */
    const heldDone: AgentEvent[] = [];
    const failed = (summary: string): AgentEvent => ({ type: "done", ok: false, summary: redact(summary) });

    try {
      if (!isUuid(task.runId)) return void (yield failed("runId ist keine UUID (wird als --session-id gebraucht)"));
      if (task.prompt.trim() === "") return void (yield failed("Der Prompt ist leer"));
      if (this.runs.has(task.runId)) return void (yield failed(`Lauf ${task.runId} läuft bereits`));
      this.runs.set(task.runId, entry);

      // Wert aus dem Tresor des Servers (lokale Erweiterung `AgentTask.credentials`, Entscheidung 0048) geht vor der Umgebung des Workers
      const token = (task as AgentTask & { credentials?: TaskCredentials }).credentials?.values[TOKEN_SECRET] || (await this.deps.secrets(TOKEN_SECRET).catch(() => undefined));
      if (token === undefined || token === "") {
        return void (yield failed(`${TOKEN_SECRET} ist nicht gesetzt (claude setup-token, Ablage in QUINE_DATA_DIR/.env)`));
      }
      const mcpSecrets = secretValuesOf(task.mcpServers);
      redact = (text) => scrubAll(scrub(text, token), mcpSecrets);

      configDir = await makeConfigDir(ws);
      const servers = Object.keys(task.mcpServers).length;
      const mcpConfig = servers === 0 ? mcpConfigJson({}) : await writeMcpConfig(ws, configDir, mcpConfigJson(task.mcpServers));
      if (entry.cancelled) return void (yield failed("Lauf abgebrochen"));

      // Definitionen des Arbeitsbaums ausblenden (Entscheidung 0049, Baustein A); schlägt das fehl, startet der Lauf nicht (fail closed).
      // Das Handle steht vor dem Aufruf fest (konservativ: „vorhanden“), damit das `finally` auch ein halb gelungenes Verschieben zurücklegt.
      hidden = { configDir, present: true, names: [], restored: false, unconfirmed: true };
      hidden = await hideWorktreeAgents(ws, configDir);
      if (hidden.present) yield { type: "message", text: `Subagents: Definitionen des Arbeitsbaums ausgeblendet: ${hidden.names.length}${hidden.names.length > 0 ? ` (${redact(hidden.names.join(", "))})` : ""}` };
      if (entry.cancelled) return void (yield failed("Lauf abgebrochen"));

      // Skills aus dem Standard-Branch (Entscheidung 0029, Baustein B); schlägt etwas fehl, gilt none (fail closed)
      const skills = await prepareSkills(ws, configDir, task.skills);
      for (const note of skills.notes) yield { type: "message", text: `Skills: ${redact(note)}` };
      if (entry.cancelled) return void (yield failed("Lauf abgebrochen"));

      // `read`: Werkzeuge mit readOnlyHint per tools/list vorab ermitteln; ist die Liste nicht ermittelbar, wird nichts freigegeben (fail closed)
      const readOnly: Record<string, string[]> = {};
      for (const [name, server] of Object.entries(task.mcpServers)) {
        if (!server.tools?.includes(READ_TOOLS_MARKER)) continue;
        const probe = await this.listMcpTools(server, ws, redact);
        if (probe.ok) readOnly[name] = probe.tools.filter((t) => t.readOnly).map((t) => t.name);
        else yield { type: "message", text: `MCP ${name}: Werkzeugliste nicht ermittelbar, keine Werkzeuge freigegeben (${probe.error})` };
      }
      if (entry.cancelled) return void (yield failed("Lauf abgebrochen"));

      // Subagents (Entscheidung 0036 E, 0049): Das Werkzeug bleibt in --allowedTools gesperrt (Freigabe erst Baustein E). Der Mechanismus der Obergrenze
      // (Baustein B: Umgebungsvariablen, Hook mit Zähler, Stream-Prüfung) greift nur, wenn das Plugin ihn freigibt und der Worker `subagents` setzt.
      const requested = (task as AgentTask & { subagents?: { max?: unknown } }).subagents;
      let monitor: SubagentStreamMonitor | undefined;
      let subagentEnv: { max: number; bgWaitMs: number } | undefined;
      if (requested !== undefined) {
        if (!(this.deps.subagentsEnabled ?? SUBAGENTS_ENABLED)) {
          yield { type: "message", text: "Subagents: vom Plugin nicht unterstützt, das Werkzeug bleibt gesperrt" };
        } else {
          const max = requested.max;
          if (!isValidSubagentMax(max)) return void (yield failed("Subagents: Grenze muss eine ganze Zahl von 1 bis 4 sein"));
          yield { type: "message", text: `Subagents: bis zu ${max}` };
          try {
            guard = await prepareSubagentGuard(ws, configDir, max);
          } catch (error) {
            return void (yield failed(`Subagents: Zähler konnte nicht eingerichtet werden, der Lauf startet nicht (${error instanceof Error ? error.message : String(error)})`));
          }
          monitor = new SubagentStreamMonitor(max);
          // Die Wartezeit auf Hintergrund-Subagents ist durch die verbleibende Zeitgrenze begrenzt; ws.spawn beendet den ganzen Prozess bei Ablauf.
          subagentEnv = { max, bgWaitMs: this.timeoutMs - (Date.now() - startedAt) };
        }
      }
      // Baustein D: Definitionen nur bei gültigem `subagents.max` (1–4), nur aus Standard-Branch und Sammlung, gesäubert; Fehler ⇒ keine (fail closed).
      let agentsJson: string | undefined;
      const subMax = (task as AgentTask & { subagents?: { max?: unknown } }).subagents?.max;
      if (typeof subMax === "number" && Number.isInteger(subMax) && subMax >= 1 && subMax <= SUBAGENT_MAX) {
        const subs = await prepareSubagents(ws);
        for (const note of subs.notes) yield { type: "message", text: `Subagents: ${redact(note)}` };
        if (subs.json !== undefined) yield { type: "message", text: `Subagents: Definitionen aus Standard-Branch/Sammlung: ${redact(subs.names.join(", "))}` };
        agentsJson = subs.json;
        if (entry.cancelled) return void (yield failed("Lauf abgebrochen"));
      }
      const args = buildClaudeArgs(task, mcpConfig, skills.args, readOnly, guard?.settings, agentsJson, subagentEnv);
      this.log.info("Claude-Code-Lauf startet", { runId: task.runId, phase: task.phase, mcpServers: servers, model: task.model, effort: task.effort, skills: task.skills?.mode, skillNames: skills.args?.names?.length });
      proc = ws.spawn(["claude", ...args], { env: buildEnv(token, configDir, subagentEnv), stdin: task.prompt, timeoutMs: this.timeoutMs });
      entry.proc = proc;

      let initLogged = false;
      let violation: string | undefined;
      for await (const line of proc.lines) {
        violation = monitor?.feed(line);
        if (violation !== undefined) break;
        for (const event of translator.feed(line)) {
          // Mit Zähler stehen die Ablehnungen des Hooks vor dem `done` (es bleibt das letzte Ereignis)
          if (guard !== undefined && event.type === "done") heldDone.push(event);
          else yield event;
        }
        if (!initLogged && translator.version !== undefined) {
          initLogged = true;
          this.log.info("claude gestartet", { runId: task.runId, version: translator.version, model: translator.model });
        }
      }
      if (violation !== undefined) {
        // Die CLI hat die Grenze nicht eingehalten: Prozess (samt Hintergrund-Subagents) beenden, nie stilles Weiterlaufen
        await proc.kill().catch(() => undefined);
        this.log.warn("Subagent-Grenze verletzt, Lauf abgebrochen", { runId: task.runId, violation });
      }
      const { code } = await proc.wait();
      if (guard !== undefined) {
        for (const line of await readGuardViolations(ws, guard)) yield { type: "message", text: `Subagents: abgelehnt: ${redact(line)}` };
        // Gegenprüfung von außen: hat der Agent Skript oder Zähler des Hooks verändert, gilt der Lauf als fehlgeschlagen
        violation ??= await checkGuardIntegrity(ws, guard);
      }
      const finish = violation !== undefined ? [failed(`Subagents: Grenze verletzt, Lauf abgebrochen (${violation})`)] : translator.finish({ exitCode: code, stderr: redact(proc.stderr()), cancelled: entry.cancelled });
      // Zurücklegen vor dem `done`, damit der Worker nie einen Arbeitsbaum ohne Definitionen sieht; Änderungen des Agenten dort stehen im Live-Log
      const restored = await this.restoreAgents(ws, hidden);
      if (restored?.discarded) yield { type: "message", text: AGENTS_DISCARDED_NOTE };
      if (violation === undefined) for (const event of heldDone) yield event;
      for (const event of finish) yield event;
    } catch (error) {
      const message = error instanceof ArgumentError || error instanceof Error ? error.message : String(error);
      this.log.warn("Claude-Code-Lauf fehlgeschlagen", { runId: task.runId, message: redact(message) });
      if (!translator.finished) yield failed(`Fehler beim Start oder Lauf: ${message}`);
      else for (const event of heldDone.splice(0)) yield event;
    } finally {
      this.runs.delete(task.runId);
      // Ein Verbraucher, der früher aufhört, lässt den Prozess nicht weiterlaufen.
      if (proc) await proc.kill().catch(() => undefined);
      // Auch bei Abbruch, Zeitlimit, Ausnahme und vorzeitigem Ende des Verbrauchers (idempotent)
      await this.restoreAgents(ws, hidden);
      // Skript und Verzeichnis des Wächters sind schreibgeschützt: vor dem Löschen Rechte zurückgeben
      if (configDir && guard !== undefined) await ws.exec(["chmod", "-R", "u+rwX", "--", guard.dir], { timeoutMs: 30_000 }).catch(() => undefined);
      if (configDir) await ws.exec(["rm", "-rf", "--", configDir], { timeoutMs: 30_000 }).catch(() => undefined);
    }
  }

  /** Legt `.claude/agents` zurück; ein Fehler wird nur geloggt (der Worker setzt vor Commit und Push zusätzlich zurück). */
  private async restoreAgents(ws: Workspace, hidden: HiddenAgents | undefined): Promise<RestoreResult | undefined> {
    if (hidden === undefined || hidden.restored) return undefined;
    try {
      const r = await restoreWorktreeAgents(ws, hidden);
      if (r.discarded) this.log.warn(AGENTS_DISCARDED_NOTE, {});
      return r;
    } catch (error) {
      this.log.error("Definitionen des Arbeitsbaums konnten nicht wiederhergestellt werden", { message: error instanceof Error ? error.message.slice(0, 200) : "unbekannt" });
      return undefined;
    }
  }

  /**
   * Listet die Werkzeuge eines MCP-Servers (initialize + tools/list) in der Sandbox, ohne Agent-Lauf und ohne Modellkosten (Testaufruf, Entscheidung 0037).
   * Wirft nie; Fehler stehen im Ergebnis (gekürzt, ohne Geheimnisse).
   */
  async listMcpTools(server: AgentTask["mcpServers"][string], ws: Workspace, redact?: (text: string) => string, timeoutMs = 30_000): Promise<McpProbeResult> {
    const secrets = secretValuesOf({ x: server });
    return probeMcpTools(ws, server, { timeoutMs, redact: (t) => scrubAll(redact ? redact(t) : t, secrets) });
  }

  /** Beendet den laufenden Prozess über `kill()` (SIGTERM, nach 5 s SIGKILL); `run` meldet danach `done` mit `ok: false`. */
  async cancel(runId: Id): Promise<void> {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.cancelled = true;
    await entry.proc?.kill();
  }
}

/** Frisches Konfigurationsverzeichnis auf tmpfs (`/tmp` der Sandbox), nur für diesen Lauf lesbar. */
async function makeConfigDir(ws: Workspace): Promise<string> {
  const r = await ws.exec(["mktemp", "-d", "/tmp/quine-claude-XXXXXX"], { timeoutMs: 30_000 });
  const dir = r.stdout.trim();
  if (r.code !== 0 || !/^\/tmp\/quine-claude-[A-Za-z0-9]{6}$/.test(dir)) {
    throw new Error(`Konfigurationsverzeichnis konnte nicht angelegt werden: ${r.stderr.trim().slice(0, 200) || `Code ${r.code}`}`);
  }
  return dir;
}

/**
 * Schreibt die MCP-Konfiguration in eine Datei im Konfigurationsverzeichnis. Sie kann Umgebungswerte
 * der Server enthalten (z. B. Tokens) und gehört deshalb über stdin in den Container, nicht auf die
 * Befehlszeile (die auf dem Host in der Prozessliste stünde).
 */
async function writeMcpConfig(ws: Workspace, dir: string, json: string): Promise<string> {
  const path = `${dir}/mcp.json`;
  const writer = ws.spawn(["sh", "-c", 'umask 077; cat > "$1"', "sh", path], { stdin: json, timeoutMs: 30_000 });
  const { code } = await writer.wait();
  if (code !== 0) throw new Error(`MCP-Konfiguration konnte nicht geschrieben werden: ${writer.stderr().trim().slice(0, 200)}`);
  return path;
}

/** Entfernt das Token und alles, was wie ein Anthropic-Token aussieht, aus Text, der nach außen geht. */
export function scrub(text: string, token: string | undefined): string {
  let out = token === undefined || token === "" ? text : text.split(token).join("***");
  out = out.replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "***");
  return out;
}

/** Werte aus Umgebung und Kopfzeilen der MCP-Server, die aus Text nach außen verschwinden müssen (kurze Werte wie "1" bleiben) */
function secretValuesOf(servers: AgentTask["mcpServers"]): string[] {
  const out = new Set<string>();
  for (const server of Object.values(servers)) {
    const values = server.kind === "http" ? Object.values(server.headers ?? {}) : Object.values(server.env ?? {});
    for (const v of values) {
      if (v.length >= 8) out.add(v);
      const bearer = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(v);
      if (bearer?.[1] !== undefined && bearer[1].length >= 8) out.add(bearer[1]);
    }
  }
  return [...out].sort((x, y) => y.length - x.length);
}

function scrubAll(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of values) out = out.split(v).join("***");
  return out;
}
