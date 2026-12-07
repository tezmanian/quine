import type { AgentEvent, Plan, Project, Run, Task } from "@quine/plugin-sdk";

/** Aufgabe, wie die API des Servers sie ausliefert (`blockedBy` und der PR des jüngsten Laufs kommen dazu). */
export type TaskView = Task & {
  blockedBy: { id: string; status: string }[];
  pullRequest?: { number: number; url: string };
};

export interface HistoryEntry {
  /** Fortlaufende Nummer je Lauf, ab 1 */
  seq: number;
  at: string;
  event: AgentEvent;
}

export interface RunHistory {
  events: HistoryEntry[];
  /** Der Verlauf wurde bei der Größengrenze des Servers abgeschnitten */
  truncated: boolean;
}

export interface PluginSummary {
  name: string;
  version?: string;
  extensionPoint?: string;
  displayName?: string;
  status: "loaded" | "failed" | "skipped";
  error?: { code: string; message: string };
  permissions?: { network?: string[]; spawn?: string[]; filesystem?: string; secrets?: string[] };
  configSchema?: Record<string, unknown>;
  /** Nur Name und gesetzt/nicht gesetzt, nie der Wert */
  secrets?: { name: string; set: boolean }[];
}

export interface PluginConfigView {
  name: string;
  config: Record<string, unknown>;
  active: Record<string, unknown> | null;
  restartRequired: boolean;
}

/** Lauf, wie `GET /api/runs/:id` ihn liefert: mit Angabe zum Patch (Datei im Datenordner des Servers) oder `null`. */
export type RunView = Run & { patch: { bytes: number; createdAt: string } | null };

export type { AgentEvent, Plan, Project, Run, Task };
