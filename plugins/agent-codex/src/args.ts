import type { AgentTask } from "@quine/plugin-sdk";

const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,128}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;
const EFFORTS = ["low", "medium", "high"] as const;

/** Marke in `McpServerSpec.tools`: nur Werkzeuge mit readOnlyHint (Entscheidung 0037). Dieses Plugin kann sie nicht auflösen (siehe VERIFIED.md) und lässt den Server dann weg. */
export const READ_TOOLS_MARKER = "@read";

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgumentError";
  }
}

/** Zeichenkette als TOML-Basisstring (JSON-Escapes sind in TOML gültig). */
const tomlString = (value: string): string => JSON.stringify(value);
const tomlTable = (entries: Record<string, string>): string => `{ ${Object.entries(entries).map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`).join(", ")} }`;

export interface McpConfig {
  /** Inhalt von `config.toml` im frischen CODEX_HOME; enthält Umgebungswerte und Kopfzeilen, gehört also nie auf eine Befehlszeile */
  toml: string;
  /** Server, die nicht übergeben wurden (Name und Grund) */
  skipped: { name: string; reason: string }[];
}

/**
 * `config.toml` für Codex mit den MCP-Servern der Aufgabe (`[mcp_servers.<name>]`):
 * stdio: `command`, `args`, `env`; http: `url`, `http_headers`; `tools` → `enabled_tools`.
 */
export function mcpConfigToml(servers: AgentTask["mcpServers"]): McpConfig {
  const blocks: string[] = [];
  const skipped: McpConfig["skipped"] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (!SERVER_NAME.test(name)) throw new ArgumentError(`MCP-Server-Name ungültig: ${JSON.stringify(name).slice(0, 60)}`);
    if (server.tools?.includes(READ_TOOLS_MARKER)) {
      skipped.push({ name, reason: "Werkzeugauswahl @read wird von diesem Plugin nicht unterstützt" });
      continue;
    }
    const lines = [`[mcp_servers.${name}]`];
    if (server.kind === "http") {
      let url: URL;
      try {
        url = new URL(server.url);
      } catch {
        throw new ArgumentError(`MCP-Server ${name}: url ungültig`);
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new ArgumentError(`MCP-Server ${name}: url muss http(s) sein`);
      lines.push(`url = ${tomlString(server.url)}`);
      if (server.headers !== undefined && Object.keys(server.headers).length > 0) {
        for (const key of Object.keys(server.headers)) if (!HEADER_NAME.test(key)) throw new ArgumentError(`MCP-Server ${name}: Kopfzeilenname ungültig`);
        lines.push(`http_headers = ${tomlTable(server.headers)}`);
      }
    } else {
      if (typeof server.command !== "string" || server.command === "") throw new ArgumentError(`MCP-Server ${name}: command fehlt`);
      lines.push(`command = ${tomlString(server.command)}`);
      if (server.args !== undefined) lines.push(`args = [${server.args.map(tomlString).join(", ")}]`);
      if (server.env !== undefined && Object.keys(server.env).length > 0) {
        for (const key of Object.keys(server.env)) if (!ENV_NAME.test(key)) throw new ArgumentError(`MCP-Server ${name}: Name der Umgebungsvariable ungültig`);
        lines.push(`env = ${tomlTable(server.env)}`);
      }
    }
    if (server.tools !== undefined) lines.push(`enabled_tools = [${server.tools.filter((t) => TOOL_NAME.test(t)).map(tomlString).join(", ")}]`);
    blocks.push(lines.join("\n"));
  }
  return { toml: blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`, skipped };
}

/**
 * Argumente für `codex` (ohne das Programm):
 *
 * ```
 * codex exec --json --skip-git-repo-check --ephemeral --ignore-rules
 *   --dangerously-bypass-approvals-and-sandbox -C <Arbeitsbaum> [-m <Modell>] [-c model_reasoning_effort="<low|medium|high>"] -
 * ```
 *
 * Der Prompt kommt über stdin (`-`). `--dangerously-bypass-approvals-and-sandbox` ist nur vertretbar, weil die Quine-Sandbox
 * (Container, Egress-Allowlist) die Isolation ist; Codex' eigene Sandbox (Landlock/seccomp) läuft im Container nicht (README.md).
 */
export function buildCodexArgs(task: Pick<AgentTask, "model" | "effort">, workspace: string): string[] {
  if (!workspace.startsWith("/")) throw new ArgumentError("Der Arbeitsbaum muss ein absoluter Pfad sein");
  const args = ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "--ignore-rules", "--dangerously-bypass-approvals-and-sandbox", "-C", workspace];
  if (task.model !== undefined) {
    if (!MODEL.test(task.model)) throw new ArgumentError(`Modellname ungültig: ${JSON.stringify(task.model).slice(0, 60)}`);
    args.push("-m", task.model);
  }
  if (task.effort !== undefined) {
    if (!(EFFORTS as readonly string[]).includes(task.effort)) throw new ArgumentError(`effort ungültig: ${String(task.effort)}`);
    args.push("-c", `model_reasoning_effort=${tomlString(task.effort)}`);
  }
  args.push("-");
  return args;
}

/** Umgebung des Prozesses: nur das frische CODEX_HOME (und keine Farbcodes). Die Anmeldung steht als Datei dort, nicht in der Umgebung. */
export function buildEnv(codexHome: string): Record<string, string> {
  return { CODEX_HOME: codexHome, NO_COLOR: "1" };
}
