import type { AgentTask } from "@quine/plugin-sdk";
import type { SkillArgs } from "./skills.js";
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
export function buildClaudeArgs(task: Pick<AgentTask, "runId" | "mcpServers" | "model" | "effort">, mcpConfig: string, skills?: SkillArgs, readOnly?: Readonly<Record<string, readonly string[]>>, agentsJson?: string): string[] {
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
    ...skillArgs(skills),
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
 * Argumente für die Skills (Entscheidung 0029, Baustein B): `--disable-slash-commands` schaltet alle Skills ab; sonst
 * `--plugin-dir` mit den erlaubten Skills und `--settings` (blendet die Skills des Arbeitsbaums und die mitgelieferten Skills von Claude Code aus).
 * Ohne Angabe nichts (wie bisher).
 */
function skillArgs(skills: SkillArgs | undefined): string[] {
  if (skills === undefined) return [];
  if (skills.disable || skills.pluginDir === undefined) return ["--disable-slash-commands"];
  return ["--plugin-dir", skills.pluginDir, ...(skills.settings === undefined ? [] : ["--settings", skills.settings])];
}

/** Umgebung des Prozesses: Anmeldung, frisches Konfigurationsverzeichnis und zwei Schalter gegen unnötigen Netzverkehr. */
export function buildEnv(token: string, configDir: string): Record<string, string> {
  return {
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CONFIG_DIR: configDir,
    // Die Sandbox hat kein Netz außer der Allowlist: keine Selbstaktualisierung, keine Telemetrie.
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}
