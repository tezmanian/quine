import type { AgentEvent } from "@quine/plugin-sdk";

/**
 * Werkzeuge, die ein Lauf ohne Rückfrage benutzen darf (`--allowedTools`). Die Sicherheitsgrenze ist
 * die Sandbox (kein Netz außer der Allowlist, kein Zugriff auf den Host, nur der eigene Klon),
 * nicht diese Liste; sie hält den Agenten nur bei der Arbeit am Code:
 *
 * - `Read`, `Glob`, `Grep`: Dateien lesen und suchen
 * - `Edit`, `Write`, `NotebookEdit`: Dateien im Klon ändern
 * - `Bash`: Tests, Build, Git (alles im Container)
 *
 * Nicht freigegeben und deshalb bei `--permission-prompts none` automatisch abgelehnt: `WebFetch` und
 * `WebSearch` (das Netz ist ohnehin gesperrt), `Task` (Unteragenten; bleibt gesperrt, solange die Definitionen des Arbeitsbaums nicht ausgeblendet werden können, siehe VERIFIED.md), `Workflow`, Cron-Werkzeuge
 * und alles Weitere. Die Werkzeuge der MCP-Server der Aufgabe (`mcp__<name>`) kommen dazu.
 *
 * `Skill` ist nur für die Skills freigegeben, die `AgentTask.skills` erlaubt (Entscheidung 0029, Baustein B): je Skill eine Regel
 * `Skill(quine-skills:<name>)` (`allowedTools(servers, skills)` in args.ts), nie das bloße `Skill`. Bei `none` bleibt das Werkzeug
 * abgelehnt und alle Skills sind abgeschaltet.
 */
export const BASE_ALLOWED_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "Bash"] as const;

/** Name des Plugins mit den Skills aus dem Repo: Claude Code nennt sie `quine-skills:<name>` */
export const SKILLS_PLUGIN_NAME = "quine-skills";

/** `Skill(<plugin>:<name>)` für `--allowedTools` */
export const skillRule = (name: string): string => `Skill(${SKILLS_PLUGIN_NAME}:${name})`;

/** Werkzeuge, die Dateien ändern: nach erfolgreicher Ausführung meldet das Plugin ein `file_change`. */
export const FILE_TOOLS: Record<string, "file_path" | "notebook_path"> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

const LOW_RISK = new Set(["Read", "Glob", "Grep", "Edit", "MultiEdit", "Write", "NotebookEdit", "TodoWrite", "LS"]);

/** `low` für Werkzeuge, die nur im Klon lesen oder schreiben; alles andere (Befehle, Netz, MCP, Unbekanntes) ist `high`. */
export function riskOf(tool: string): "low" | "high" {
  return LOW_RISK.has(tool) ? "low" : "high";
}

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
const clip = (s: string, n = 200): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Kurzbeschreibung eines Werkzeugaufrufs für das Live-Log; URLs nur mit Host (Parameter können Tokens enthalten). */
export function describeCall(tool: string, input: unknown): string {
  // MCP-Aufrufe (Entscheidung 0037): nur Server und Werkzeug, nie Argumente
  const mcp = /^mcp__([A-Za-z0-9_-]+?)__(.+)$/.exec(tool);
  if (mcp !== null) return `MCP ${mcp[1]}/${mcp[2]}`;
  const i = asRecord(input);
  const first = (...keys: string[]): string | undefined => {
    for (const k of keys) if (typeof i[k] === "string" && i[k] !== "") return i[k] as string;
    return undefined;
  };
  const command = first("command");
  if (command !== undefined) return `${tool}: ${clip(command.split("\n")[0] ?? "")}`;
  const path = first("file_path", "notebook_path", "path");
  if (path !== undefined) return `${tool}: ${clip(path)}`;
  const url = first("url");
  if (url !== undefined) {
    try {
      return `${tool}: ${new URL(url).host}`;
    } catch {
      return `${tool}: (ungültige URL)`;
    }
  }
  const query = first("query", "pattern");
  if (query !== undefined) return `${tool}: ${clip(query)}`;
  return tool;
}

/** Pfad relativ zum Klon, wenn er darin liegt. */
export function relativeToWorkspace(path: string, workspace: string): string {
  const prefix = workspace.endsWith("/") ? workspace : `${workspace}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export type ApprovalRequest = Extract<AgentEvent, { type: "approval_request" }>;

export function approvalFor(tool: string, input: unknown): ApprovalRequest {
  return { type: "approval_request", action: describeCall(tool, input), risk: riskOf(tool) };
}
