import type { AgentTask } from "@quine/plugin-sdk";

const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
/** Nur eine Formprüfung (kein Abruf der Modellliste zur Laufzeit, Entscheidung 0046); führendes `-` ist ausgeschlossen. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;

/** Marke in `McpServerSpec.tools`: nur Werkzeuge mit readOnlyHint (Entscheidung 0037). Dieses Plugin kann sie nicht auflösen und lässt den Server dann weg. */
export const READ_TOOLS_MARKER = "@read";

/**
 * Feste Anweisung für `-p`. Der eigentliche Prompt kommt über stdin (nie auf die Befehlszeile); die CLI hängt stdin an den
 * Wert von `-p` an.
 */
export const PROMPT_ARG = "Carry out the task described below.";

/** Kleine feste Modellliste für die Oberfläche (Entscheidung 0046, Annahme 3); die Eingabe bleibt Freitext. */
export const SUGGESTED_MODELS = ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"] as const;

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgumentError";
  }
}

export interface McpConfig {
  /** Inhalt von `settings.json` im frischen Home (`.gemini/settings.json`); enthält Umgebungswerte, gehört also nie auf eine Befehlszeile */
  settings: Record<string, unknown>;
  /** Anzahl der übergebenen MCP-Server */
  count: number;
  /** Server, die nicht übergeben wurden (Name und Grund) */
  skipped: { name: string; reason: string }[];
}

/**
 * `mcpServers` für die `settings.json` der Gemini CLI (stdio: `command`, `args`, `env`; Werkzeugauswahl über `includeTools`).
 * HTTP-Server werden nicht übergeben (`mcpHttp: false`, nicht belegt), ebenso `@read`.
 */
export function buildSettings(servers: AgentTask["mcpServers"], authType: "oauth-personal" | "gemini-api-key"): McpConfig {
  const mcpServers: Record<string, unknown> = {};
  const skipped: McpConfig["skipped"] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (!SERVER_NAME.test(name)) throw new ArgumentError(`MCP-Server-Name ungültig: ${JSON.stringify(name).slice(0, 60)}`);
    if (server.kind === "http") {
      skipped.push({ name, reason: "HTTP-Server werden von diesem Plugin nicht unterstützt" });
      continue;
    }
    if (server.tools?.includes(READ_TOOLS_MARKER)) {
      skipped.push({ name, reason: "Werkzeugauswahl @read wird von diesem Plugin nicht unterstützt" });
      continue;
    }
    if (typeof server.command !== "string" || server.command === "") throw new ArgumentError(`MCP-Server ${name}: command fehlt`);
    const entry: Record<string, unknown> = { command: server.command };
    if (server.args !== undefined) entry["args"] = server.args;
    if (server.env !== undefined && Object.keys(server.env).length > 0) {
      for (const key of Object.keys(server.env)) if (!ENV_NAME.test(key)) throw new ArgumentError(`MCP-Server ${name}: Name der Umgebungsvariable ungültig`);
      entry["env"] = server.env;
    }
    if (server.tools !== undefined) entry["includeTools"] = server.tools.filter((t) => TOOL_NAME.test(t));
    mcpServers[name] = entry;
  }
  const settings: Record<string, unknown> = {
    security: { auth: { selectedType: authType } },
    // Der Lauf ist nicht interaktiv: keine Rückfragen, keine Telemetrie, keine Update-Prüfung
    general: { disableAutoUpdate: true },
    privacy: { usageStatisticsEnabled: false },
  };
  if (Object.keys(mcpServers).length > 0) settings["mcpServers"] = mcpServers;
  return { settings, count: Object.keys(mcpServers).length, skipped };
}

/**
 * Argumente für `gemini` (ohne das Programm):
 *
 * ```
 * gemini --output-format stream-json --yolo [-m <Modell>] -p "<feste Anweisung>"
 * ```
 *
 * Der Prompt kommt über stdin. `--yolo` (automatische Freigabe aller Werkzeuge) ist nur vertretbar, weil die Quine-Sandbox
 * (Container, Egress-Allowlist, nur der eigene Klon) die Isolation ist. Das Arbeitsverzeichnis des Prozesses ist der Klon
 * (die Sandbox startet dort); `workspace` wird nur geprüft.
 */
export function buildGeminiArgs(task: Pick<AgentTask, "model">, workspace: string): string[] {
  if (!workspace.startsWith("/")) throw new ArgumentError("Der Arbeitsbaum muss ein absoluter Pfad sein");
  const args = ["--output-format", "stream-json", "--yolo"];
  if (task.model !== undefined) {
    if (!MODEL.test(task.model)) throw new ArgumentError(`Modellname ungültig: ${JSON.stringify(task.model).slice(0, 60)}`);
    args.push("-m", task.model);
  }
  args.push("-p", PROMPT_ARG);
  return args;
}

/**
 * Umgebung des Prozesses: frisches Home (Anmeldung als Datei dort), keine Farbcodes. Der API-Schlüssel steht nur in der
 * Umgebung (`spawn.env` wird nie geloggt), nie auf der Befehlszeile. Mit Konto-Anmeldung gibt es keinen Schlüssel.
 */
export function buildEnv(home: string, apiKey?: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, GEMINI_CLI_HOME: home, NO_COLOR: "1", CI: "1" };
  if (apiKey !== undefined && apiKey !== "") env["GEMINI_API_KEY"] = apiKey;
  return env;
}
