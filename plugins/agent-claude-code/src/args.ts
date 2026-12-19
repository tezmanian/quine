import type { AgentTask } from "@quine/plugin-sdk";
import type { SkillArgs } from "./skills.js";
import { SUBAGENT_MAX, SUBAGENT_MIN, isValidSubagentMax } from "./subagent-guard.js";
import { BASE_ALLOWED_TOOLS, skillRule } from "./tools.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;
const EFFORTS = ["low", "medium", "high"] as const;

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgumentError";
  }
}

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** Marke in `McpServerSpec.tools`: nur Werkzeuge, die der Server als `readOnlyHint` meldet (Entscheidung 0037, Abschnitt 5). Wird erst im Plugin aufgelöst. */
export const READ_TOOLS_MARKER = "@read";
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * `--mcp-config`-Inhalt: `{ "mcpServers": { <name>: { type: "stdio", command, args?, env? } | { type: "http", url, headers? } } }`.
 * Enthält Umgebungswerte und Kopfzeilen (Tokens), also nie auf eine Befehlszeile.
 */
export function mcpConfigJson(servers: AgentTask["mcpServers"]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (!SERVER_NAME.test(name)) throw new ArgumentError(`MCP-Server-Name ungültig: ${JSON.stringify(name).slice(0, 60)}`);
    if (server.kind === "http") {
      let url: URL;
      try {
        url = new URL(server.url);
      } catch {
        throw new ArgumentError(`MCP-Server ${name}: url ungültig`);
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new ArgumentError(`MCP-Server ${name}: url muss http(s) sein`);
      mcpServers[name] = { type: "http", url: server.url, ...(server.headers === undefined ? {} : { headers: server.headers }) };
      continue;
    }
    if (typeof server.command !== "string" || server.command === "") throw new ArgumentError(`MCP-Server ${name}: command fehlt`);
    mcpServers[name] = {
      type: "stdio",
      command: server.command,
      ...(server.args === undefined ? {} : { args: server.args }),
      ...(server.env === undefined ? {} : { env: server.env }),
    };
  }
  return JSON.stringify({ mcpServers });
}

/**
 * Freigegebene Werkzeuge: die feste Liste plus die erlaubten Werkzeuge der MCP-Server dieser Aufgabe.
 * `tools` fehlt = `mcp__<id>` (alle); eine Liste = `mcp__<id>__<tool>` je Name; `["@read"]` = nur die Namen aus `readOnly[id]`
 * (per tools/list ermittelt; fehlt die Liste, wird nichts freigegeben).
 */
export function allowedTools(servers: AgentTask["mcpServers"], skills: readonly string[] = [], readOnly: Readonly<Record<string, readonly string[]>> = {}): string[] {
  const rules: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (server.tools === undefined) {
      rules.push(`mcp__${name}`);
      continue;
    }
    const names = server.tools.includes(READ_TOOLS_MARKER) ? (readOnly[name] ?? []) : server.tools;
    for (const tool of names) if (TOOL_NAME.test(tool)) rules.push(`mcp__${name}__${tool}`);
  }
  return [...BASE_ALLOWED_TOOLS, ...skills.map(skillRule), ...rules];
}

/**
 * Argumente für `claude` (ohne das Programm selbst), genau wie in Entscheidung 0008, Punkt 4:
 *
 * ```
 * claude -p --output-format stream-json --verbose --session-id <runId> --no-session-persistence
 *   --mcp-config <Datei oder JSON> --strict-mcp-config --setting-sources project
 *   --permission-prompts none --allowedTools <Liste> [--model <m>] [--effort <low|medium|high>]
 * ```
 *
 * Mit `skills` kommen `--disable-slash-commands` oder `--plugin-dir`/`--settings` vor `--allowedTools` dazu. Der Prompt kommt über stdin. `mcpConfig` ist der Pfad einer Datei im Container oder (ohne Server) ein JSON-Text.
 * Nie dabei: `--bare` (liest nur `ANTHROPIC_API_KEY`, kein Abo-Token) und `--dangerously-skip-permissions`.
 */
export function buildClaudeArgs(task: Pick<AgentTask, "runId" | "mcpServers" | "model" | "effort">, mcpConfig: string, skills?: SkillArgs, readOnly?: Readonly<Record<string, readonly string[]>>, fifth?: Record<string, unknown> | string, sixth?: string, subagents?: SubagentLimits): string[] {
  // Fünftes Argument: Hook-Einstellung (Baustein B, Objekt) oder `--agents`-JSON (Baustein D, Text); beide Formen bleiben gültig, `sixth` ergänzt den Text.
  const extraSettings = typeof fifth === "string" ? undefined : fifth;
  const agentsJson = typeof fifth === "string" ? fifth : sixth;
  if (!isUuid(task.runId)) throw new ArgumentError("runId muss eine UUID sein (wird als --session-id benutzt)");
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose", // mit -p verlangt stream-json diese Option (von der CLI 2.1.330 so gemeldet)
    "--session-id",
    task.runId,
    "--no-session-persistence",
    "--mcp-config",
    mcpConfig,
    "--strict-mcp-config",
    "--setting-sources",
    "project",
    "--permission-prompts",
    "none",
    ...skillArgs(skills, mergeSettings(skills?.settings, extraSettings, subagents)),
    "--allowedTools",
    allowedTools(task.mcpServers, skills?.names, readOnly).join(","),
  ];
  if (task.model !== undefined) {
    if (!MODEL.test(task.model)) throw new ArgumentError(`Modellname ungültig: ${JSON.stringify(task.model).slice(0, 60)}`);
    args.push("--model", task.model);
  }
  if (task.effort !== undefined) {
    if (!(EFFORTS as readonly string[]).includes(task.effort)) throw new ArgumentError(`effort ungültig: ${String(task.effort)}`);
    args.push("--effort", task.effort);
  }
  // Subagent-Definitionen aus Standard-Branch/Sammlung (Entscheidung 0049, Baustein D); `Agent`/`Task` bleibt in `--allowedTools` gesperrt
  if (agentsJson !== undefined) args.push("--agents", agentsJson);
  return args;
}

/**
 * Es gibt nur ein `--settings`: die Skill-Einstellungen (JSON-Text) und die Hook-Einstellung der Subagent-Gegenprüfung (Entscheidung 0049, Baustein B)
 * werden zu einem JSON zusammengeführt. Ohne Zusatz bleibt der Skill-Text unverändert.
 * Bei aktiven Subagents (`limits`) kommen feste Werte dazu, die weder Skill-Einstellungen noch der Aufrufer ersetzen können: `disableAllHooks: false` und `env`
 * mit Grenze, Tiefe und Wartezeit (dieselben Werte wie die Prozess-Umgebung, `subagentEnvVars`). Grund: `--setting-sources project` lädt `.claude/settings.json`
 * des Arbeitsbaums (PR-Branch); deren `env` und `disableAllHooks` dürfen Obergrenze, Tiefe und Hooks nicht aushebeln. Die Rangfolge in der echten CLI ist unbelegt (VERIFIED.md).
 */
function mergeSettings(skillSettings: string | undefined, extra: Record<string, unknown> | undefined, limits?: SubagentLimits): string | undefined {
  if (extra === undefined && limits === undefined) return skillSettings;
  const base = skillSettings === undefined ? {} : (JSON.parse(skillSettings) as Record<string, unknown>);
  const merged: Record<string, unknown> = { ...base, ...extra };
  if (limits !== undefined) {
    const baseEnv = merged.env !== null && typeof merged.env === "object" && !Array.isArray(merged.env) ? (merged.env as Record<string, unknown>) : {};
    merged.disableAllHooks = false;
    merged.env = { ...baseEnv, ...subagentEnvVars(limits) };
  }
  return JSON.stringify(merged);
}

/**
 * Argumente für die Skills (Entscheidung 0029, Baustein B): `--disable-slash-commands` schaltet alle Skills ab; sonst
 * `--plugin-dir` mit den erlaubten Skills; dazu das eine `--settings` (blendet die Skills des Arbeitsbaums und die mitgelieferten Skills von Claude Code aus,
 * ggf. mit den Hooks der Subagent-Gegenprüfung). Ohne Angabe nichts (wie bisher).
 */
function skillArgs(skills: SkillArgs | undefined, settings: string | undefined): string[] {
  const settingsArgs = settings === undefined ? [] : ["--settings", settings];
  if (skills === undefined) return settingsArgs;
  if (skills.disable || skills.pluginDir === undefined) return ["--disable-slash-commands", ...settingsArgs];
  return ["--plugin-dir", skills.pluginDir, ...settingsArgs];
}

/** Längste Hintergrund-Wartezeit von `claude -p` (10 Minuten, Nachtrag der Entscheidung 0049) */
export const BG_WAIT_MAX_MS = 600_000;

/**
 * Umgebung des Prozesses: Anmeldung, frisches Konfigurationsverzeichnis und zwei Schalter gegen unnötigen Netzverkehr.
 * Mit `subagents` (Entscheidung 0049, Baustein B) kommen dazu: `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (`max`, ganze Zahl 1–4), `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`
 * und `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` = kleiner von 10 Minuten und der verbleibenden Zeitgrenze (`bgWaitMs`): `claude -p` wartet auf Hintergrund-Subagents,
 * diese Wartezeit darf die Zeitgrenze des Laufs nie überschreiten (die Grenze selbst erzwingt `ws.spawn` für den ganzen Prozess).
 */
export function buildEnv(token: string, configDir: string, subagents?: SubagentLimits): Record<string, string> {
  const env: Record<string, string> = {
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CONFIG_DIR: configDir,
    // Die Sandbox hat kein Netz außer der Allowlist: keine Selbstaktualisierung, keine Telemetrie.
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  if (subagents === undefined) return env;
  return { ...env, ...subagentEnvVars(subagents) };
}

/** Grenze und Wartezeit der Subagents eines Laufs */
export interface SubagentLimits {
  max: number;
  bgWaitMs: number;
}

/** Eine Quelle für Prozess-Umgebung (`buildEnv`) und `env` in `--settings` (`mergeSettings`), damit beide nie auseinanderlaufen */
export function subagentEnvVars(limits: SubagentLimits): Record<string, string> {
  if (!isValidSubagentMax(limits.max)) throw new ArgumentError(`Subagent-Grenze muss eine ganze Zahl von ${SUBAGENT_MIN} bis ${SUBAGENT_MAX} sein`);
  if (!Number.isFinite(limits.bgWaitMs)) throw new ArgumentError("Hintergrund-Wartezeit ungültig");
  return {
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(limits.max),
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(Math.max(0, Math.min(BG_WAIT_MAX_MS, Math.floor(limits.bgWaitMs)))),
  };
}
