import type { AgentTask } from "@quine/plugin-sdk";
import { BASE_ALLOWED_TOOLS } from "./tools.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;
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

/** `--mcp-config`-Inhalt: `{ "mcpServers": { <name>: { type, command, args?, env? } } }`. Enthält Umgebungswerte, also nie auf eine Befehlszeile. */
export function mcpConfigJson(servers: AgentTask["mcpServers"]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (!SERVER_NAME.test(name)) throw new ArgumentError(`MCP-Server-Name ungültig: ${JSON.stringify(name).slice(0, 60)}`);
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

/** Freigegebene Werkzeuge: die feste Liste plus alle Werkzeuge der MCP-Server dieser Aufgabe. */
export function allowedTools(servers: AgentTask["mcpServers"]): string[] {
  return [...BASE_ALLOWED_TOOLS, ...Object.keys(servers).map((name) => `mcp__${name}`)];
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
 * Der Prompt kommt über stdin. `mcpConfig` ist der Pfad einer Datei im Container oder (ohne Server) ein JSON-Text.
 * Nie dabei: `--bare` (liest nur `ANTHROPIC_API_KEY`, kein Abo-Token) und `--dangerously-skip-permissions`.
 */
export function buildClaudeArgs(task: Pick<AgentTask, "runId" | "mcpServers" | "model" | "effort">, mcpConfig: string): string[] {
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
    "--allowedTools",
    allowedTools(task.mcpServers).join(","),
  ];
  if (task.model !== undefined) {
    if (!MODEL.test(task.model)) throw new ArgumentError(`Modellname ungültig: ${JSON.stringify(task.model).slice(0, 60)}`);
    args.push("--model", task.model);
  }
  if (task.effort !== undefined) {
    if (!(EFFORTS as readonly string[]).includes(task.effort)) throw new ArgumentError(`effort ungültig: ${String(task.effort)}`);
    args.push("--effort", task.effort);
  }
  return args;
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
