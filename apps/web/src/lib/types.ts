import type { AgentEvent, Plan, Project, Run, Task } from "@quine/plugin-sdk";

/** Aufgabe, wie die API des Servers sie ausliefert (`blockedBy`, `externalBlockers` und der PR des jüngsten Laufs kommen dazu). */
export type TaskView = Task & {
  blockedBy: { id: string; status: string }[];
  /** Offene Blocker aus dem Ticket ohne Quine-Aufgabe (`externalId`s); fehlt bei älteren Servern */
  externalBlockers?: string[];
  /** Anzeigename, wenn `createdBy` die ID eines Benutzers ist (nur mit auth-Plugin) */
  createdByName?: string;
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

/** Einstellungen der Web-UI (`GET /api/settings`, Entscheidung 0019, Baustein B; Register: Entscheidung 0021, Baustein A) */
export type SettingSource = "env" | "file" | "default";
export type SettingUnit = "count" | "minutes" | "seconds";

/** Eintrag im Register des Servers (ohne Schema). Werte in der Basiseinheit (Anzahl bzw. Millisekunden). */
export interface SettingDef {
  key: string;
  scope: "global" | "project" | "both";
  type: "int";
  min: number;
  max?: number;
  default: number;
  label: string;
  description: string;
  unit: SettingUnit;
  /** `id` eines Abschnitts aus `SettingsView.sections` */
  section: string;
  zeroMeansOff?: boolean;
  notYetEffective?: string;
}

export interface SettingsSectionDef {
  id: string;
  title: string;
  description: string;
}

export interface WorkerSettingsReport {
  workerId: string;
  /** Zeitpunkt der letzten Meldung (ISO) */
  reportedAt: string;
  effective: {
    "worker.concurrency": { value: number; source: SettingSource };
    "agent.timeoutMs": { value: number; source: SettingSource };
    /** Harte Obergrenze des Agent-Plugins in ms */
    "agent.maxTimeoutMs"?: number | null;
  };
}

export interface SettingsView {
  /** `ui`: in der UI gesetzter Wert (`null` = nicht gesetzt); `default`: Standard des Workers; je Einstellung mit globalem Bereich */
  global: Record<string, { ui: number | null; default: number }>;
  /** Werte je Projekt; nur Projekte mit gesetztem Wert */
  projects: Record<string, Record<string, number>>;
  /** Letzte Meldungen der Worker (nur Arbeitsspeicher des Servers) */
  workers: WorkerSettingsReport[];
  registry: SettingDef[];
  sections: SettingsSectionDef[];
}

/** Eintrag aus `GET /api/projects/:id/settings`: wirksamer Wert samt Quelle (Vorrang: Projekt > global > Worker > Standard) */
export interface ProjectSettingEntry extends SettingDef {
  value: number;
  source: "project" | "global" | "worker" | "default";
  workerSource?: SettingSource;
  own: number | null;
  global: number | null;
}

export interface ProjectSettingsView {
  projectId: string;
  project: { name: string; automation: Project["automation"]; intakeLabel: string; trackerPlugin: string | null; maxParallelRuns: number };
  settings: ProjectSettingEntry[];
}

/** Anmeldeanbieter (`GET /api/auth/providers`). */
export interface ProviderInfo {
  id: string;
  displayName: string;
  kind: "redirect" | "form";
}

export type UserRoleName = "viewer" | "member" | "admin";

/** Aktionen der Oberfläche; die Namen kommen vom Server (`UI_ACTIONS` in `apps/server/src/roles.ts`). */
export type UiActionName =
  | "createTask"
  | "decidePlan"
  | "cancelTask"
  | "retryTask"
  | "startTask"
  | "requestChanges"
  | "manageProjects"
  | "configurePlugins"
  | "saveSettings"
  | "deletePatch"
  | "manageUsers";

/** Wer ich bin (`GET /api/me`); ohne auth-Plugin `system`/`admin`. */
export interface MeView {
  id: string;
  displayName: string;
  role: UserRoleName;
  disabled?: boolean;
  createdAt?: string;
  lastLoginAt?: string;
  /** Erlaubte UI-Aktionen aus `ROUTE_ACCESS` des Servers; fehlt das Feld, ist nichts erlaubt */
  actions?: Partial<Record<UiActionName, boolean>>;
  /** Je Aktion die nötige Rolle (für Hinweise) */
  requiredRoles?: Partial<Record<UiActionName, UserRoleName>>;
}

/** Benutzer für die Verwaltung (`GET /api/users`, nur admin). */
export interface UserView {
  id: string;
  displayName: string;
  role: UserRoleName;
  disabled: boolean;
  createdAt: string;
  lastLoginAt?: string;
  identities: { provider: string; login?: string; email?: string; avatarUrl?: string }[];
}

/** Schlanke Namensliste für alle Rollen (`GET /api/users/names`). */
export interface UserName {
  id: string;
  displayName: string;
  avatarUrl?: string;
}

export type StartLoginResult = { kind: "redirect"; url: string; state: string } | { kind: "form"; fields: { name: string; label: string; type: "text" | "password" }[] };

export interface SessionResult {
  sessionToken: string;
  expiresAt: string;
  user: MeView;
}
