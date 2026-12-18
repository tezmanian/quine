import type { AgentEvent, Plan, Project, Run, Task } from "@quine/plugin-sdk";

/** Summe der Kosten einer Aufgabe (`TaskView.usage`, Entscheidung 0035): Beträge in USD, Schätzung zum API-Preis */
export interface UsageTotals {
  runs: number;
  tokens: number;
  costUsd: number;
  /** mindestens ein Lauf hat Tokens, aber keine Kostenangabe */
  incomplete: boolean;
  byStage: Record<string, { runs: number; tokens: number; costUsd: number }>;
  byModel: Record<string, { tokens: number; costUsd: number }>;
}

/** Übersicht der Kosten eines Projekts (`GET /api/projects/:id/usage`); Tage JJJJ-MM-TT in UTC */
export interface ProjectUsageView {
  projectId: string;
  from?: string;
  to?: string;
  total: UsageTotals;
  byDay: { day: string; runs: number; tokens: number; costUsd: number; incomplete: boolean }[];
  byStage: { stage: string; runs: number; tokens: number; costUsd: number; incomplete: boolean }[];
  byModel: { model: string; tokens: number; costUsd: number }[];
  /** Die teuersten Aufgaben, absteigend (höchstens fünf); `title`: `null`, wenn die Aufgabe nicht mehr existiert */
  topTasks: { taskId: string; title: string | null; runs: number; tokens: number; costUsd: number; incomplete: boolean }[];
  /** Je Rolle bzw. Agent (Entscheidung 0035/0036); fehlt bei älteren Servern. `overridden`: Läufe mit Abweichung im Zeitraum, fehlt bei 0 */
  byRole?: AttributedUsage[];
  byAgent?: (AttributedUsage & { agentId: string; byHash?: Record<string, { runs: number; tokens: number; costUsd?: number }> })[];
  /** Läufe ohne Zuordnung zu einem Agenten; nur wenn vorhanden */
  unassigned?: { runs: number; tokens: number; costUsd?: number; incomplete: boolean };
}

export interface AttributedUsage {
  role: string;
  runs: number;
  tokens: number;
  /** fehlt, wenn kein Lauf eine Kostenangabe hat */
  costUsd?: number;
  incomplete: boolean;
  overridden?: number;
}

/** Aufgabe, wie die API des Servers sie ausliefert (`blockedBy`, `externalBlockers` und der PR des jüngsten Laufs kommen dazu). */
/** Ein Zuständiger aus CODEOWNERS; `username` und `userId` nur, wenn der Login einem Quine-Benutzer zugeordnet ist */
export interface OwnerRef {
  ref: string;
  kind: "user" | "team" | "email";
  userId?: string;
  username?: string;
  canApprove: boolean;
  canReview: boolean;
}
/** Betroffener Bereich (Muster der CODEOWNERS-Regel) mit Dateien und Zuständigen */
export interface OwnerArea {
  area: string;
  files: string[];
  owners: OwnerRef[];
}

/** Fortschritt der Teil-Tickets einer Zerlegung (Entscheidung 0040); `problem` (abgebrochen/abgelehnt/fehlgeschlagen) zählt zu `open` */
export interface SplitProgress {
  total: number;
  done: number;
  active: number;
  open: number;
  problem: number;
}

/** Freigegebene Zerlegung („zerlegt“): Teile mit Status der zugehörigen Aufgabe (fehlt, solange das Teil-Ticket nicht übernommen ist) */
export interface SplitView {
  planId: string;
  approvedBy: string;
  approvedAt: string;
  parts: { index: number; title: string; dependsOn: number[]; externalId?: string; url?: string; taskId?: string; status?: string }[];
  progress: SplitProgress;
  /** alle Teil-Tickets angelegt, verknüpft und die Liste kommentiert */
  complete: boolean;
  error?: string;
}

/** Zerlegung zur Freigabe (nur Einzelansicht, solange der Plan nicht entschieden ist). Texte sind Fremdtext des Planers: nur als Text anzeigen. */
export interface PendingSplit {
  planId: string;
  reason: string;
  sharedContext?: string;
  parts: { index: number; title: string; goal: string; scope: string; acceptance: string; files: string[]; dependsOn: number[]; kind?: string }[];
}

export type TaskView = Task & {
  /** „zerlegt“ (Entscheidung 0040): der freigegebene Plan ist eine Zerlegung; fehlt sonst und bei älteren Servern */
  split?: SplitView;
  /** Zerlegung zur Freigabe (nur Einzelansicht); fehlt sonst und bei älteren Servern */
  pendingSplit?: PendingSplit;
  /** Die Aufgabe ist ein Teil-Ticket einer Zerlegung: Eltern-Ticket (`externalId`) und Nummer */
  splitChild?: { parent: string; index: number };
  /** Zuständige je betroffenem Bereich (CODEOWNERS); fehlt bei `owners.mode` = off und bei älteren Servern */
  owners?: OwnerArea[];
  /** `ignorable`: Der Blocker ist abgebrochen, abgelehnt oder fehlgeschlagen und darf ignoriert werden (Entscheidung 0028); fehlt bei älteren Servern */
  blockedBy: { id: string; status: string; ignorable?: boolean }[];
  /** Summe der Kosten der Läufe; fehlt ohne Angaben und bei älteren Servern */
  usage?: UsageTotals;
  /** Wer wann welche Abhängigkeit ignoriert hat; fehlt bei älteren Servern */
  ignoredLog?: { dependencyId: string; by: string; at: string }[];
  /** Entscheidungs-Labels im Ticket, die länger als eine Runde nicht angewendet werden konnten (mit Grund); fehlt bei älteren Servern */
  notices?: { at: string; text: string }[];
  /** Offene Blocker aus dem Ticket ohne Quine-Aufgabe (`externalId`s); fehlt bei älteren Servern */
  externalBlockers?: string[];
  /** Anzeigename, wenn `createdBy` die ID eines Benutzers ist (nur mit auth-Plugin) */
  createdByName?: string;
  /** `ci`: letzter bekannter CI-Zustand des PR; fehlt, solange der Server ihn nicht liefert */
  pullRequest?: { number: number; url: string; ci?: "running" | "failed" | "passed" };
  /** PR-Gruppe (Entscheidung 0039): ein Pull Request je Repo; fehlt, bis der Server sie liefert (Baustein B/C), und bei älteren Servern */
  prGroup?: PrGroupMember[];
  /** Status der PR-Gruppe (nur mit `prGroup`); fehlt bei älteren Servern */
  prGroupStatus?: PrGroupStatus;
  /** Grund des Stopps (nur bei `stopped`) */
  prGroupReason?: string;
  /** Start des laufenden Laufs (ISO); fehlt, wenn kein Lauf läuft */
  runningSince?: string;
  /** Auto-Merge (Entscheidung 0030): warum der PR in der Prüfung (noch) nicht automatisch gemergt wird; fehlt ohne Grund und bei älteren Servern */
  autoMerge?: { code: string; text: string };
  /** Veralteter Pull Request (`merge.updateBranch`): `updating` = main wird nachgezogen, `waiting-ci` = Kopf aktualisiert, CI läuft noch; fehlt sonst und bei älteren Servern */
  stale?: { state: "updating" | "waiting-ci" | "update-failed" };
  /** Qualitäts-Scorecard (Standard aus): Ampel je Prüfung des letzten gemessenen Kopfs; fehlt, solange sie aus ist, kein Ergebnis vorliegt und bei älteren Servern */
  quality?: QualityView;
  /** Archiviert nach `board.archiveAfterDays` (Regel im Server); fehlt bei älteren Servern */
  archived?: boolean;
  /** Aufgabe pausiert seit `at` von `by` (nur der Server speichert das); fehlt, wenn nicht pausiert oder bei älteren Servern */
  paused?: { at: string; by: string };
  /** Herkunft der Archivierung (nur wenn `archived`): von Hand (`at`, `by`) oder automatisch (`at` = Ende der Frist); fehlt bei älteren Servern */
  archive?: { mode: "manual" | "auto"; at: string; by?: string };
  /** Zugewiesene Worker des Projekts und ob einer erreichbar ist (letzte Meldung höchstens 10 Minuten alt); fehlt ohne Zuweisung und bei älteren Servern */
  workerAssignment?: WorkerAssignment;
  /** Warum die wartende Aufgabe (`queued`/`planning`) noch nicht startet; fehlt, wenn sie startbar ist und bei älteren Servern */
  waitReason?: WaitReason;
  /** Typ des Tickets (z. B. `Bug`), wenn bekannt (Quine hat ihn gesetzt oder vorgefunden); fehlt sonst und bei älteren Servern */
  kind?: string;
};

/** Grund, warum eine Aufgabe wartet (Server: `wait-reason.ts`); die Texte stehen in `messages/<sprache>/queue.json` */
export type WaitReason =
  | { code: "paused-project" | "paused-task" | "paused-system" | "no-worker"; params: Record<string, never> }
  | { code: "worker-not-assigned"; params: { allowed: string[] } }
  | { code: "project-limit"; params: { max: number; running: number } }
  | { code: "outside-hours"; params: { next?: string; scope: "plan" | "build" } }
  | { code: "agent-limit"; params: { until?: string } }
  | { code: "dependency-open"; params: { dependencies: { id: string; title: string; status: string }[] } }
  | { code: "external-blocker"; params: { blockers: string[] } }
  | { code: "planner-variants"; params: { number: number; of: number } }
  | { code: "variants-review"; params: Record<string, never> }
  | { code: "behind-priority"; params: { count: number; ahead: { taskId: string; title: string; priority: number; prWork: boolean }[] } }
  | { code: "slots-busy"; params: { workers: { workerId: string; capacity: number; busyWith: { taskId: string; runId: string; kind: string; prWork?: boolean }[] }[]; reserved?: number } };

export interface QueueEntry {
  /** Nacharbeit an einem offenen PR: Vorrang vor Planung und neuem Build */
  prWork?: boolean;
  taskId: string;
  projectId: string;
  title: string;
  status: string;
  priority: number;
  createdAt: string;
  waitReason?: WaitReason;
}

/** Antwort von `GET /api/queue` */
export interface QueueView {
  workers: { workerId: string; reachable: boolean; capacity: number; busy: number; jobs: { taskId: string; runId: string; kind: string; startedAt: string }[] }[];
  running: QueueEntry[];
  waiting: QueueEntry[];
}

/** Zuweisung eines Projekts an Worker (`workers.allowed`) */
export interface WorkerAssignment {
  allowed: string[];
  reachable: boolean;
}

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
  /** Die Aufbewahrung hat den Verlauf gelöscht (fehlt, wenn nicht) */
  deleted?: boolean;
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
  /** Nur bei auth-Plugins (Aussperr-Schutz): eingeschaltet, wirksam, gibt es einen Admin; älterer Server: fehlt */
  authStatus?: AuthStatus;
  /** Nur bei Agent-Plugins (`quine-plugin.json`, Entscheidung 0036): was das Plugin kann; fehlt = alles erlaubt */
  capabilities?: PluginCapabilities;
  /** Eingeschaltet laut `plugins.json`; fehlt, wenn das Plugin kein Feld `enabled` kennt (oder älterer Server) */
  enabled?: boolean;
  /** Gespeicherte Konfiguration weicht von der aktiven ab: gilt erst nach Neustart */
  restartRequired?: boolean;
  /** Anzahl nicht gesetzter Secrets */
  secretsMissing?: number;
}

/** Eintrag im Verlauf eines Plugins (Audit-Log, ohne Werte) */
export interface PluginHistoryEntry {
  id: string;
  at: string;
  actor: { kind: string; id: string; name: string };
  action: string;
  result: "ok" | "denied" | "failed";
  detail?: string;
}

/** Fähigkeiten eines Agent-Plugins (Entscheidung 0036, Abschnitt 8) */
export interface PluginCapabilities {
  /** Muster (RegExp-Quelltext) erlaubter Modellnamen */
  models?: string[];
  efforts?: string[];
  skills?: boolean;
  subagents?: boolean;
  /** Kann Server mit `kind: "http"` anbinden (Entscheidung 0037); `false` blendet die Zuordnung aus */
  mcpHttp?: boolean;
}

export const AGENT_ROLE_IDS = ["planner", "plan-critic", "answerer", "implementer", "ci-fixer", "conflict-resolver", "reviewer", "learner"] as const;
export type AgentRoleId = (typeof AGENT_ROLE_IDS)[number];
export const AGENT_FIELDS = ["name", "plugin", "model", "effort", "focus", "prompt", "skills", "invokeSkills", "subagents", "maxSubagents", "mcpServers", "enabled"] as const;
export type AgentField = (typeof AGENT_FIELDS)[number];

/** Vererbbare Felder eines Agenten (wirksame Werte bzw. Standard einer Rolle) */
export interface AgentFields {
  name: string;
  plugin: string;
  model: string;
  effort: "" | "low" | "medium" | "high";
  focus: string;
  prompt: string;
  skills: string;
  invokeSkills: boolean;
  subagents: "off" | "on";
  maxSubagents: number;
  /** Kennungen der zugeordneten MCP-Server des Projekts (höchstens 5; Entscheidung 0037) */
  mcpServers: string[];
  enabled: boolean;
}

/** Abgleich der Skills eines Agenten mit dem Repo des Projekts (Stand des zuletzt gelaufenen Jobs) */
/** Ein Skill-Eintrag des Abgleichs (Server, Baustein D): Quelle, Stand in der Sammlung, Verfügbarkeit; `conflict`: gibt es im Repo und in der Sammlung (Repo gilt) */
export interface SkillCheckItem {
  name: string;
  source: "repo" | "quine";
  stand?: string;
  available: boolean;
  conflict?: boolean;
}

export interface SkillsCheck {
  available: string[];
  missing: string[];
  /** Je Eintrag mit Quelle; die Sammlung wird live befragt, das Repo hat den Stand des letzten Jobs */
  items?: SkillCheckItem[];
  /** false: noch kein Job hat die Skills des Repos gemeldet */
  known: boolean;
  checkedAt?: string;
}

/** Kosten eines Agenten (0035); der Server liefert sie je Agent der letzten 30 Tage; ohne Preis fehlt `costUsd` */
export interface AgentUsage {
  costUsd?: number;
  tokens?: number;
  runs?: number;
  /** Läufe ohne Kostenangabe: die Summe der Kosten ist unvollständig bzw. fehlt */
  incomplete?: boolean;
  /** Läufe mit Abweichung (anderer Agent, Modell oder Aufwand nur für den Lauf); fehlt, wenn es keine gibt */
  overridden?: number;
}

/** Wirksamer Agent eines Projekts (`GET /api/projects/:id/agents`) */
export interface AgentView extends AgentFields {
  id: string;
  role: AgentRoleId;
  hash: string;
  /** Felder, die das Projekt überschreibt („angepasst“) */
  overridden: AgentField[];
  skillsCheck?: SkillsCheck;
  usage?: AgentUsage;
  /** Modell des jüngsten Laufs der letzten 30 Tage (aus der Nutzung); fehlt ohne Läufe mit Modellangabe */
  lastModel?: string;
  lastModelAt?: string;
}

/** Vom Server ignorierte Felder (Plugin kann sie nicht), mit Grund */
export interface IgnoredField {
  agentId: string;
  field: AgentField;
  reason: string;
}

export interface AgentsView {
  projectId: string;
  /** Version der eigenen Liste (Stand beim Anzeigen); beim Speichern mitschicken, sonst keine Prüfung auf gleichzeitige Änderung */
  version?: string;
  /** true: eigene Liste fehlt, es gelten die Standards */
  inherited: boolean;
  agents: AgentView[];
  skillSources: { paths: string[]; names: string[] };
  defaults: Record<AgentRoleId, AgentFields>;
  problems: string[];
  ignored?: IgnoredField[];
}

export interface AgentDefaultsView {
  /** Version der Standards (siehe `AgentsView.version`) */
  version?: string;
  defaults: Record<AgentRoleId, AgentFields>;
  roles: AgentRoleId[];
  /** Zuletzt genutztes Modell je Rolle (alle Projekte, 30 Tage) */
  lastModels?: Partial<Record<AgentRoleId, { model: string; at: string }>>;
  ignored?: IgnoredField[];
}

/** Eintrag der Liste eines Projekts: Kennung, Rolle und nur die überschriebenen Felder */
export type ProjectAgentEntry = { id: string; role: AgentRoleId } & Partial<AgentFields>;

export interface AuthStatus {
  enabled: boolean;
  effective: boolean;
  hasAdmin: boolean;
  bootstrapAdmin: boolean;
}

export const LOCAL_AUTH_PLUGIN = "@quine/plugin-auth-local";

/** Schaltet man dieses auth-Plugin jetzt ein, würde sich niemand mehr anmelden können (kein Admin, kein Bootstrap). */
export const lacksAdmin = (status: AuthStatus | undefined): boolean => status !== undefined && !status.hasAdmin && !status.bootstrapAdmin;

export interface PluginConfigView {
  name: string;
  config: Record<string, unknown>;
  active: Record<string, unknown> | null;
  restartRequired: boolean;
}

/** Lauf, wie `GET /api/runs/:id` ihn liefert: mit Angabe zum Patch (Datei im Datenordner des Servers) oder `null`. */
/** Abweichung nur für diesen Lauf; `from` = der Standard, der sonst gegolten hätte */
export interface RunOverride {
  agentId?: string;
  model?: string;
  effort?: "low" | "medium" | "high";
  from: { agentId?: string; model?: string; effort?: "low" | "medium" | "high" };
}

/** `model`, `effort`: womit der Server den Lauf vergeben hat (fehlt: Standard des Agents oder ältere Läufe); `agentId`, `role`, `hash`, `projectId`: Agent und Hash seiner Konfiguration (Entscheidung 0036 A) */
/** `usage`: letzte Meldung des Agenten zu Tokens, Kosten und Modellen (Entscheidung 0035, Baustein B zeigt sie) */
export type RunView = Run & { usage?: { stage: string; at: string; tokens?: number; costUsd?: number; models?: { model: string; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; costUsd?: number }[] } | null; patch: { bytes: number; createdAt: string } | null; patchDeleted?: boolean; /** Genutzte Modelle (aus der Nutzung des Laufs) */ models?: string[]; /** Artefakte des Laufs: Anzahl und Summe (nur Zusammenfassung; die Liste liefert `/api/runs/:id/artifacts`) */ artifacts?: { files: number; bytes: number } | null; /** Die Artefakte wurden von der Aufbewahrung gelöscht */ artifactsDeleted?: boolean; model?: string; effort?: "low" | "medium" | "high"; projectId?: string; role?: string; agentId?: string; hash?: string; override?: RunOverride };

export type { AgentEvent, Plan, Project, Run, Task };

/** Einstellungen der Web-UI (`GET /api/settings`, Entscheidung 0019, Baustein B; Register: Entscheidung 0021, Baustein A) */
export type SettingSource = "env" | "file" | "default";
export type SettingUnit = "count" | "minutes" | "seconds";

/** Wert einer Einstellung: Zahl (`int`), Schalter (`bool`), Text (`string`) oder eine von festen Optionen (`choice`) */
export type SettingValue = number | boolean | string;

interface SettingDefBase {
  key: string;
  scope: "global" | "project" | "both";
  label: string;
  description: string;
  /** `id` eines Abschnitts aus `SettingsView.sections` */
  section: string;
  notYetEffective?: string;
}

/** Zahl in der Basiseinheit (Anzahl bzw. Millisekunden) */
export interface IntSettingDef extends SettingDefBase {
  type: "int";
  min: number;
  max?: number;
  default: number;
  unit: SettingUnit;
  zeroMeansOff?: boolean;
}

/** Schalter, ohne Einheit und Grenzen */
export interface BoolSettingDef extends SettingDefBase {
  type: "bool";
  default: boolean;
}

/** Text; mit `format: "repo-path"` ein streng geprüfter Pfad im Repo */
export interface StringSettingDef extends SettingDefBase {
  type: "string";
  default: string;
  maxLength: number;
  format?:
    | "chat-channels"
    | "glob-list"
    | "host-list"
    | "https-url"
    | "label-list"
    | "liquid-template"
    | "model-name"
    | "path-list"
    | "preview-routes"
    | "repo-path"
    | "schedule-windows"
    | "secret-name"
    | "skill-invoke"
    | "skill-list"
    | "teams-public-url"
    | "time-zone"
    | "worker-list";
  /** Mehrzeiliger Text (Textarea) */
  multiline?: boolean;
}


/** Auswahl aus festen Optionen (Text) */
export interface ChoiceSettingDef extends SettingDefBase {
  type: "choice";
  options: string[];
  /** Beschriftung je Option (Schlüssel = Option) */
  optionLabels?: Record<string, string>;
  default: string;
}


/** Eintrag im Register des Servers (ohne Schema) */
export type SettingDef = IntSettingDef | BoolSettingDef | StringSettingDef | ChoiceSettingDef;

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
  /** Laufende Jobs laut Meldung des Workers (der Server ordnet Jobs keinem Worker zu) */
  jobs: { jobId: string; runId: string; taskId: string; kind: string; startedAt: string }[];
  /** Ergebnis des Selbsttests des Sandbox-Netzes; fehlt, solange der Worker keins gemeldet hat (ältere Worker nie) */
  sandboxNet?: SandboxNetReport;
  /** Freier Platz des Workers (nur Labels docker und data); fehlt bei älteren Workern */
  disk?: WorkerDiskReport;
  /** CPU, RAM und Container des Rechners; fehlt bei älteren Workern (einzelne Felder können fehlen) */
  host?: WorkerHostReport;
  /** Zähler des Aufräumens verwaister Sandboxes; fehlt bei älteren Workern */
  sandboxCleanup?: { removedTotal: number; failedTotal: number; lastSweepAt?: string };
  /** Vom Server berechnet: letzte Meldung jünger als 5 Minuten */
  reachable: boolean;
  /** In der UI für diesen Worker gesetzte Kapazität (`null` = nicht gesetzt; fehlt bei älteren Servern) */
  concurrencyUi?: number | null;
}

/X = unter der Grenze, der Worker holt keine Jobs */
export interface WorkerDiskReport {
  entries: { label: string; freeBytes: number; totalBytes: number; freePercent: number }[];
  accepting: boolean;
  minFreePercent?: number;
}

export type SandboxNetReason = "not-allowed" | "not-public" | "dns" | "timeout" | "port" | "error" | "not-checked";

/** Selbsttest des Sandbox-Netzes (Meldung des Workers, Werte vom Server begrenzt, in der UI nur als Text ausgeben) */
export interface SandboxNetReport {
  /** ISO */
  checkedAt: string;
  ok: boolean;
  /** `registry.npmjs.org` ist freigegeben */
  npmAllowed: boolean;
  hosts: { host: string; ok: boolean; reason?: SandboxNetReason }[];
  error?: string;
}

export interface SettingsView {
  /** `ui`: in der UI gesetzter Wert (`null` = nicht gesetzt); `default`: Standard des Workers; je Einstellung mit globalem Bereich */
  global: Record<string, { ui: SettingValue | null; default: SettingValue }>;
  /** Werte je Projekt; nur Projekte mit gesetztem Wert */
  projects: Record<string, Record<string, SettingValue>>;
  /** Letzte Meldungen der Worker (nur Arbeitsspeicher des Servers) */
  workers: WorkerSettingsReport[];
  /** Kapazität je Worker (`worker.concurrency` ist keine globale Einstellung): UI-Werte je Kennung, Standard und Grenzen */
  workerConcurrency?: { ui: Record<string, number>; default: number; min: number; max: number };
  /** Je Worker-Kennung die Projekte (IDs), die ihn ausdrücklich erlauben, auch nie gemeldete Kennungen; fehlt bei älteren Servern */
  workerAssignments?: Record<string, string[]>;
  registry: SettingDef[];
  sections: SettingsSectionDef[];
  /** Messaging-Endpunkt für die Teams-Bot-Registrierung (`<chat.teams.publicUrl>/api/chat/teams/messages`); fehlt ohne Adresse */
  teamsMessagingEndpoint?: string;
}

/** Eintrag aus `GET /api/projects/:id/settings`: wirksamer Wert samt Quelle (Vorrang: Projekt > global > Worker > Standard) */
export type ProjectSettingEntry = SettingDef & {
  value: SettingValue;
  source: "project" | "global" | "worker" | "default";
  workerSource?: SettingSource;
  own: SettingValue | null;
  global: SettingValue | null;
};

/** Eintrag im Verlauf eines Agenten (`GET /api/projects/:id/agents/:agentId/history`); Texte gekürzt, alte Einträge nur mit Länge */
export interface AgentHistoryEntry {
  action: "set" | "reset";
  /** Geändertes Feld; fehlt bei alten Einträgen und beim Entfernen des Agenten */
  field?: string;
  old?: string;
  /** Fehlt bei `reset` (das Feld erbt wieder) */
  new?: string;
  length?: number;
  by: string;
  byId: string;
  at: string;
}

/** Ein bekannter Wackler eines Projekts (`GET /api/projects/:id/flaky-tests`) */
export interface FlakyTestEntry {
  name: string;
  firstSeen: string;
  lastSeen: string;
  count: number;
}

/** Regeln mit Wirkung (`GET /api/projects/:id/learning`, Entscheidung 0033, Baustein B) */
export interface LearningOverview {
  projectId: string;
  mode: "off" | "suggest" | "use-only";
  rules: {
    id: string;
    since: string;
    ageDays: number;
    roles: string[];
    evidence: number;
    hits: { before: number; after: number; lastAt?: string };
    lastCheckedAt?: string;
    removeSuggested: boolean;
  }[];
  pullRequest?: { number: number; url: string };
  lastRunAt?: string;
  removeAfterDays: number;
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

/** Eine Frage der Klärung (Entscheidung 0034) */
export interface ClarificationQuestion {
  number: number;
  text: string;
  options: string[];
  assumption: string;
  requiresHuman: boolean;
}

/** Antwort eines Beantworters (Modus auto, Entscheidung 0034 B): Sicherheit 0–100, Quellen, Begründung; fremder Text */
export interface ClarificationAutoInfo {
  confidence: number;
  sources: string[];
  reason: string;
}

export interface ClarificationAnswer {
  number: number | null;
  text: string;
  /** Nur bei automatischer Antwort */
  auto?: ClarificationAutoInfo;
}

/** Verlauf der Klärung einer Aufgabe (`GET /api/tasks/:id/clarification`); `null`, wenn es keinen gibt */
export interface ClarificationView {
  open: boolean;
  /** Modus auto: Ein Agent beantwortet die Fragen gerade (die Aufgabe bleibt in der Planung) */
  answering?: boolean;
  /** `suggestions`: Antworten des Beantworters unter der Schwelle (nur Vorschläge, zählen nicht) */
  round?: { n: number; askedAt: string; questions: ClarificationQuestion[]; remindedAt?: string; suggestions?: ClarificationAnswer[] };
  history: {
    round: number;
    askedAt: string;
    resolvedAt?: string;
    resolution: "open" | "answers" | "proceed" | "timeout" | "cancelled";
    questions: ClarificationQuestion[];
    answers: ClarificationAnswer[];
  }[];
  maxRounds: number;
  unverified: number;
  /** Ignorierte Kommentare des eigenen Kontos (ohne Marker, tickets.sharedAccount aus); fehlt bei älteren Servern */
  ownIgnored?: number;
  /** Darf der Aufrufer antworten (Rolle, nicht Ticket-Login)? Nur Anzeigehinweis; der Server setzt es durch */
  canAnswer: boolean;
}

export type UserRoleName = "viewer" | "member" | "maintainer" | "admin";

/** Rolle in einem Projekt (Entscheidung 0038): wie die globale, dazu `none` = kein Zugang; gespiegelt von `ProjectRole` des Servers. */
export type ProjectRoleName = UserRoleName | "none";

/** Rechte eines Benutzers in einem Projekt (`GET /api/me`, `projects[id]`); `actions` wie die globalen, aber für die Projektrolle. */
export interface ProjectRights {
  role: ProjectRoleName;
  rights: string[];
  actions: Partial<Record<UiActionName, boolean>>;
}

/** Eine Zeile der Mitgliederliste (`GET /api/projects/:id/members`) */
export interface MemberView {
  userId: string;
  displayName: string;
  disabled: boolean;
  globalRole: UserRoleName;
  /** Eintrag im Projekt; `null`: keiner, es gilt die globale Rolle */
  projectRole: ProjectRoleName | null;
  effectiveRole: ProjectRoleName;
}

/** Eintrag im Verlauf der Projektrollen (`GET /api/projects/:id/members/history`, neueste zuerst) */
export interface MemberHistoryEntry {
  userId: string;
  userName: string;
  /** Vorherige Projektrolle; `null`: es gab keine */
  from: ProjectRoleName | null;
  /** Neue Projektrolle; `null`: entfernt */
  to: ProjectRoleName | null;
  by: string;
  byId: string;
  at: string;
}

/** Aktionen der Oberfläche; die Namen kommen vom Server (`UI_ACTIONS` in `apps/server/src/roles.ts`). */
export type UiActionName =
  | "analyzeProject"
  | "configureAutomations"
  | "createTask"
  | "decidePlan"
  | "decideProposal"
  | "ignoreDependency"
  | "answerQuestions"
  | "cancelTask"
  | "retryTask"
  | "startTask"
  | "pauseTask"
  | "archiveTask"
  | "requestChanges"
  | "mergePullRequest"
  | "manageProjects"
  | "manageRepos"
  | "manageMembers"
  | "configurePlugins"
  | "saveSettings"
  | "configureAgentSecrets"
  | "configureAgents"
  | "configureNotifications"
  | "manageNotificationTemplates"
  | "checkNetwork"
  | "pauseSystem"
  | "deletePatch"
  | "manageUsers"
  | "transferData"
  | "manageSkills"
  | "configureMcp"
  | "viewSystem"
  | "viewAudit";

/** Wer ich bin (`GET /api/me`); ohne auth-Plugin `system`/`admin`. */
export interface MeView {
  id: string;
  displayName: string;
  role: UserRoleName;
  disabled?: boolean;
  createdAt?: string;
  lastLoginAt?: string;
  /** Lokales Passwort muss geändert werden (Entscheidung 0023); fehlt, wenn nicht nötig */
  mustChange?: boolean;
  /** Erlaubte UI-Aktionen aus `ROUTE_ACCESS` des Servers; fehlt das Feld, ist nichts erlaubt */
  actions?: Partial<Record<UiActionName, boolean>>;
  /** Je Aktion die nötige Rolle (für Hinweise) */
  requiredRoles?: Partial<Record<UiActionName, UserRoleName>>;
  /** Rechte je Projekt mit Zugang (Entscheidung 0038); ein fehlendes Projekt heißt: kein Zugang */
  projects?: Record<string, ProjectRights>;
  /** Globale Rechte (Namen aus der Rechte-Tabelle des Servers) */
  globalRights?: string[];
  /** Admin: Die einmalige Übernahme member → maintainer wartet auf Quittierung */
  roleMigrationNotice?: boolean;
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
  /** Nur bei `true` gesetzt: sofort zu „Passwort ändern“ */
  mustChange?: boolean;
  user: MeView;
}

/** Befund des Review-Agenten (Entscheidung 0022, Baustein C) */
export interface ReviewFinding {
  severity: "important" | "minor";
  file: string;
  line?: number;
  reason: string;
  /** Einordnung (`review.changes = auto`): innerhalb des freigegebenen Plans oder darüber hinaus; fehlt bei älteren Ergebnissen */
  scope?: "plan" | "beyond";
}

/** Antwort von `GET /api/runs/:id/review`: Befunde oder ein Hinweis (`notice`) */
export interface RunReview {
  runId: string;
  taskId: string;
  commit: string;
  at: string;
  findings: ReviewFinding[];
  /** Prüfliste des Agenten (fehlt bei älteren Ergebnissen und ungültigen Reviews) */
  checked?: { item: string; ok: boolean; note: string }[] | null;
  notice: string | null;
  /** Dieses Review löste eine Nachbesserung aus: Runde `round` von `of` (`review.agent` = `fix`, Entscheidung 0027 C) */
  fix?: { round: number; of: number } | null;
}

// ---- Export und Import (Entscheidung 0024); gespiegelt von `apps/server/src/transfer/import.ts` und `format.ts`

export type TransferState = "new" | "existing" | "conflict";

export interface PreviewProject {
  /** ID in der Datei (darauf beziehen sich die Entscheidungen) */
  id: string;
  name: string;
  repoUrl: string;
  state: TransferState;
  existingId?: string;
  tasks: number;
  newTasks: number;
  plans: number;
  runs: number;
  eventLines: number;
  patches: number;
  settings: number;
  missingPlugins: string[];
}

export interface PreviewUser {
  id: string;
  displayName: string;
  role: string;
  state: TransferState;
  roleDiffers: boolean;
}

export interface PreviewPlugin {
  name: string;
  loaded: boolean;
  state: "new" | "same" | "different";
  /** Schlüssel (nie Werte), die sich unterscheiden */
  differingKeys: string[];
}

export interface ImportPreview {
  importId: string;
  expiresAt: string;
  file: { exportedAt: string; quineVersion: string; included: string[]; packedBytes: number };
  projects: PreviewProject[];
  users?: { items: PreviewUser[]; authActive: boolean };
  global?: { differences: { key: string; file: number | boolean; current: string | number | boolean | null }[]; onlyHere: string[] };
  plugins?: PreviewPlugin[];
  /** Skills der Sammlung in der Datei (Entscheidung 0036 D) */
  skills?: PreviewSkill[];
  warnings: string[];
}

export interface PreviewSkill {
  name: string;
  stand: string;
  status: "new" | "same" | "differs" | "invalid";
  files: number;
  bytes: number;
  source: string;
  problem?: string;
}

export type ProjectDecision = "uebernehmen" | "ueberspringen" | "einstellungen-ueberschreiben";

/** Entscheidungen, wie der Server sie erwartet (`importDecisions`) */
export interface ImportDecisions {
  projects: Record<string, ProjectDecision>;
  global: boolean;
  plugins: boolean;
  users: Record<string, { create: boolean; role: boolean }>;
  /** Skill-Name → übernehmen; nur gesendet, wenn die Datei Skills enthält */
  skills?: Record<string, boolean>;
}

export interface ImportCounts {
  projects: number;
  tasks: number;
  plans: number;
  runs: number;
  patches: number;
  eventLines: number;
  users: number;
  usersRoleChanged: number;
  projectSettings: number;
  global: boolean;
  plugins: number;
  /** Neu übernommene Stände der Skill-Sammlung (ältere Server melden es nicht) */
  skills?: number;
  interruptedTasks: number;
  interruptedRuns: number;
}

export interface SkippedEntry {
  kind: "project" | "task" | "plan" | "run" | "user" | "plugin" | "agent" | "skill";
  id: string;
  reason: string;
}

export interface ImportReport {
  imported: ImportCounts;
  skipped: SkippedEntry[];
  skippedTotal: number;
  warnings: string[];
  filesIncomplete: boolean;
}

/** Anfrage des Exports (`exportRequest`) */
export interface ExportRequest {
  projects: { id: string; tasks: boolean; events: boolean }[];
  global: boolean;
  plugins: boolean;
  users: boolean;
}

/** Antwort von `POST /api/users` und `POST /api/users/:id/password-reset`: das Einmalpasswort steht nur hier, einmal. */
export interface OneTimePasswordResult {
  oneTimePassword: string;
  mustChange: boolean;
  user?: { id: string; login: string; displayName: string; role: UserRoleName };
}

// ---- Planung mit Prüfern (Entscheidung 0029, Baustein C); gespiegelt von `apps/server/src/plan-review.ts`

export interface PlanReviewFinding {
  severity: "important" | "minor";
  file: string;
  line?: number;
  reason: string;
}

export interface PlanReviewEntry {
  round: number;
  /** Variante (ab 1) im Variantenmodus (mehrere Planer); fehlt oder 0 = der eine Plan */
  variant?: number;
  critic: number;
  /** Schwerpunkt des Prüfers (Name der Datei oder Standard-Schwerpunkt) */
  focus?: string;
  /** Fehlt, wenn der Lauf scheiterte oder kein gültiges Ergebnis lieferte (zählt als nicht bestanden) */
  score?: number;
  findings: PlanReviewFinding[];
  requiresHuman: boolean;
  reason?: string;
  notice?: string;
  at: string;
}

export interface PlanReviewView {
  planId: string;
  status: "reviewing" | "revising" | "done";
  /** aktuelle bzw. letzte Runde (ab 1) */
  round: number;
  /** höchste Rundenzahl = `planning.maxRounds` + 1 */
  maxRounds: number;
  critics: number;
  threshold: number;
  outcome?: "accepted" | "auto-approved" | "human";
  humanReasons: string[];
  reviews: PlanReviewEntry[];
  /** Nur im Variantenmodus (mehrere Planer, Entscheidung 0036 C): alle Varianten, nach Rang sortiert, sobald bewertet */
  variants?: PlanVariant[];
}

/** Eine Variante der Planer; `planId` wird bei der Freigabe zur Plan-ID; `variant` ist die Nummer in `reviews[].variant` */
export interface PlanVariant {
  planId: string;
  variant: number;
  number: number;
  agent: string;
  name: string;
  focus: string;
  plan: { summary: string; steps: string[]; files: string[]; tests: string[]; risks: string[] };
  rank?: number;
  /** Durchschnitt der Punkte (fehlende Bewertung = 0) */
  score?: number;
  passed?: boolean;
  /** Die Variante, die zur Freigabe steht (oder freigegeben wurde) */
  chosen: boolean;
}

/** Antwort von `GET /api/system/version` (nur admin): Stand von Server und Workern und der Vergleich mit main */
export interface VersionInfo {
  server: { sha: string | null };
  /** `matchesServer: null` = unbekannt (älterer Worker oder Server ohne Stand), nicht abweichend */
  workers: { workerId: string; sha: string | null; matchesServer: boolean | null }[];
  update: {
    state: "current" | "behind" | "diverged" | "unknown" | "not-configured";
    reason?: "no-build-sha" | "unsupported" | "error";
    checkedAt?: string;
    deployedSha?: string;
    mainSha?: string;
    behind: number;
    changes: { number: number; title: string; url: string; notes: { kind: "env" | "restart-worker" | "migration" | "other"; text: string }[] }[];
    notes: { kind: "env" | "restart-worker" | "migration" | "other"; text: string; number: number }[];
    commands: string[];
    error?: string;
  };
}

/** Abgleich der Skills eines Agenten mit dem Repo (Entscheidung 0036 A): Stand des zuletzt gelaufenen Jobs im Standard-Branch; `known: false` = noch nicht geprüft */
export type AgentSkillsCheck = { available: string[]; missing: string[]; known: boolean; checkedAt?: string };
/** Vom Worker gemeldete Skill-Ordner und -Namen des Projekts (`GET /api/projects/:id/agents`, Feld `skillSources`) */
export type ProjectSkillSources = { paths: string[]; names: string[] };

/** Trefferquote der Reviews (`GET /api/projects/:id/review-stats`, Entscheidung 0033) */
export interface ReviewStatsOverview {
  projectId: string;
  weeks: { week: string; reviews: number; findings: { important: number; minor: number }; adopted: number; ignored: number; missed: number }[];
  agents: { agentId: string; name: string; reviews: number; findings: { important: number; minor: number }; adopted: number; missed: number; hitRate?: number }[];
}

/** Antwort von `GET /api/cockpit` (Startseite, spiegelt `apps/server/src/cockpit.ts`) */
export type NeedsYouKind = "approval" | "question" | "merge" | "abandoned";
export interface CockpitTaskRef {
  taskId: string;
  projectId: string;
  title: string;
  source: { kind: "chat" | "tracker" | "schedule" | "api"; externalId?: string; url?: string };
}
export interface CockpitNeedsYou extends CockpitTaskRef {
  kind: NeedsYouKind;
  since: string;
  pullRequest?: { number: number; url: string };
  openQuestions?: number;
  autoMerge?: { code: string; text: string };
}
export interface CockpitRunning extends CockpitTaskRef {
  /** Genutzte bzw. gesetzte Modelle; fehlt, wenn unbekannt */
  models?: string[];
  stage?: string;
  agent?: string;
  startedAt?: string;
}
export interface CockpitNext extends CockpitTaskRef {
  status: string;
  priority: number;
  waitReason?: WaitReason;
}
export interface CockpitMerged extends CockpitTaskRef {
  mergedAt: string;
  pullRequest?: { number: number; url: string };
}
export interface CockpitSection<T> {
  items: T[];
  total: number;
}
export interface CockpitView {
  generatedAt: string;
  timeZone: string;
  todaySince: string;
  needsYou: CockpitSection<CockpitNeedsYou>;
  running: CockpitSection<CockpitRunning>;
  next: CockpitSection<CockpitNext>;
  recentlyMerged: CockpitSection<CockpitMerged>;
  today: { merged: number; failed: number; apiCost: { costUsd: number; runs: number; incomplete: boolean } };
  workers: { slots: number; busy: number; reachable: number; total: number };
}

/** Antwort von `GET /api/runs/:id/artifacts` */
export interface ArtifactListing {
  files: { path: string; bytes: number }[];
  totalBytes: number;
  createdAt: string;
}

/** Last des Rechners laut Meldung des Workers (`host`); alles optional */
export interface WorkerHostReport {
  cpuPercent?: number;
  memTotalBytes?: number;
  memFreeBytes?: number;
  containers?: number;
}

/** Ein Punkt im Verlauf eines Workers (`GET /api/workers/metrics`, höchstens einer je 5 Minuten, 24 h) */
export interface WorkerMetricPoint {
  at: string;
  cpu?: number;
  ramFreePercent?: number;
  /** Freie Platte in Prozent je Ort (Label `docker`/`data`) */
  disk?: Record<string, number>;
  containers?: number;
}

export interface WorkerMetrics {
  workers: Record<string, WorkerMetricPoint[]>;
}

/** Globale Pause (`GET /api/system/pause`) */
export interface SystemPauseView {
  paused: boolean;
  at?: string;
  by?: string;
  reason?: string;
}

/* ---- Externe MCP-Server und Geheimnisse (Entscheidung 0037, Baustein B) ---- */

export type McpToolMode = "read" | "list" | "all";

/** Server eines Projekts (`GET /api/projects/:id/mcp-servers`); enthält nie Geheimnisse, nur Verweise `secret:<name>` */
export interface McpServerView {
  id: string;
  name: string;
  kind: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  tools: McpToolMode;
  toolNames?: string[];
  network: string[];
  enabled: boolean;
  internal: boolean;
}

/** Metadaten eines Geheimnisses; der Wert ist nirgends lesbar */
export interface SecretMeta {
  scope: string;
  name: string;
  updatedBy: string;
  updatedAt: string;
  /** Kennungen der Server, die das Geheimnis verwenden */
  usedBy: string[];
}

export interface SecretsView {
  /** `false`: kein gültiger `QUINE_SECRETS_KEY`, Geheimnisse lassen sich nicht anlegen */
  available: boolean;
  secrets: SecretMeta[];
}

/** Zugangsdaten eines Agenten (`GET /api/agent-secrets`, Entscheidung 0048): nur Name, Quelle und Metadaten; der Wert ist nirgends lesbar */
export interface AgentSecretView {
  name: string;
  /** Agent-Plugins, die den Namen in `permissions.secrets` deklarieren */
  plugins: string[];
  /** Erneuert sich beim Lauf (z. B. `CODEX_AUTH_JSON`) */
  rotating: boolean;
  /** Quelle der gültigen Angabe */
  source: "project" | "global" | "env" | "none";
  /** `.env` laut Meldung des Workers */
  env: "set" | "unset" | "unknown";
  global: { updatedBy: string; updatedAt: string } | null;
  overrides: { projectId: string; updatedBy: string; updatedAt: string }[];
}

export interface AgentSecretsView {
  /** `false`: kein gültiger `QUINE_SECRETS_KEY` */
  available: boolean;
  /** Einstellung `agentSecrets.enabled` */
  enabled: boolean;
  secrets: AgentSecretView[];
}

/** Ergebnis von „Anmeldung testen“: nur Form geprüft (`format`), Wert aus `.env` (`env`, nicht prüfbar) oder nichts gesetzt (`none`) */
export interface AgentSecretTestView {
  ok: boolean;
  mode: "format" | "env" | "none";
}

export interface McpToolInfo {
  name: string;
  readOnly: boolean;
}

/** Ergebnis des Testaufrufs (`GET .../mcp-servers/:sid/test`); liegt nur im Speicher des Servers */
export interface McpTestView {
  status: "none" | "pending" | "running" | "done";
  id?: string;
  requestedAt?: string;
  result?: { ok: boolean; tools?: McpToolInfo[]; error?: string; warnings?: string[] };
}

export interface McpServersView {
  projectId: string;
  servers: McpServerView[];
  limit: number;
}

/** Akteur eines Audit-Eintrags (`GET /api/audit`, Server: `apps/server/src/audit-log.ts`) */
export interface AuditActorView {
  kind: "user" | "token" | "ticket" | "chat" | "system";
  id: string;
  name: string;
  tokenId?: string;
}

/** Ein Eintrag des Audit-Logs: wer hat was geändert oder ausgelöst */
export interface AuditEntryView {
  id: string;
  at: string;
  actor: AuditActorView;
  /** Stabiler Schlüssel wie `task.cancel` */
  action: string;
  projectId?: string;
  target: { type: string; id: string };
  result: "ok" | "denied" | "failed";
  status?: number;
  code?: string;
  /** Nur Namen von Feldern und Längen, nie Werte */
  detail?: string;
}

export interface AuditPageView {
  entries: AuditEntryView[];
  /** Cursor für die nächste Seite; fehlt, wenn es keine gibt */
  next?: string;
}

// ---- Reiter „Änderungen“ (GET /api/tasks/:id/changes, `apps/server/src/review-diff.ts`) ----

export type ChangesFileStatus = "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "other";
export type ChangesCi = "failed" | "passed" | "running";

export interface ChangesFinding {
  severity: "important" | "minor";
  file: string;
  line?: number;
  reason: string;
  scope?: "plan" | "beyond";
  /** Das Review gehört zu einem anderen Commit als dem Kopf des PR */
  stale: boolean;
}

export interface ChangesFile {
  path: string;
  previousPath?: string;
  status: ChangesFileStatus;
  additions: number;
  deletions: number;
  /** Unified-Diff-Hunks (ab `@@`); fremder Text, nie als HTML anzeigen */
  patch?: string;
  truncated?: boolean;
  binary?: boolean;
  findings: ChangesFinding[];
  ci?: ChangesCi;
}

export interface ChangesCheck {
  id: string;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: string;
  url?: string;
}

export interface ChangesRepo {
  repoId: string;
  repoUrl: string;
  pullRequest: { number: number; url: string };
  headSha?: string;
  source: "scm" | "run-patch" | "unavailable";
  note?: "no-method" | "scm-failed" | "no-diff" | "no-pr";
  truncated: boolean;
  omittedFiles: number;
  files: ChangesFile[];
  general: ChangesFinding[];
  checks: ChangesCheck[];
  review: { commit: string; at: string; notice?: string; mode?: "delta"; stale: boolean } | null;
}

export interface ChangesView {
  taskId: string;
  repos: ChangesRepo[];
}

/** Statistik einer Stufe (`GET /api/projects/:id/stage-stats`); Zeiten in ms, Kosten in USD (Schätzung zum API-Preis) */
export interface StageStatView {
  stage: string;
  count: number;
  succeeded: number;
  failed: number;
  /** 0–1; `null` ohne Läufe */
  successRate: number | null;
  medianMs: number | null;
  p90Ms: number | null;
  /** `null`: kein Lauf mit Kostenangabe */
  costUsd: number | null;
  incomplete: boolean;
  flags: { lowSuccess: boolean; slow: boolean };
}
/** Eine Prüfung der Scorecard: Stufe, Ergebnis und Werte (alt = Stand von main) */
export interface QualityCheck {
  id: string;
  level: string;
  status: string;
  value?: number;
  previous?: number;
  detail?: string;
}
export interface QualityView {
  head: string;
  /** Anteil grüner Prüfungen in Prozent; fehlt, wenn nichts bewertet wurde */
  health?: number;
  checks: QualityCheck[];
}
/** Gesundheitswert je Tag der letzten 30 Tage (`GET /api/projects/:id/quality`) */
export interface ProjectQualityView {
  projectId: string;
  enabled: boolean;
  days: { date: string; health: number }[];
  current?: number;
}
export interface StageStatsView {
  projectId: string;
  days: number;
  stages: StageStatView[];
}

/** Entwurf eines Folge-Tickets für offene Review-Befunde (`GET /api/tasks/:id/follow-up`, `review.followUps`) */
export interface FollowUpView {
  taskId: string;
  status: "draft" | "creating" | "created" | "dismissed";
  title: string;
  body: string;
  findings: { severity: "important" | "minor"; file: string; line?: number; reason: string; scope?: "plan" | "beyond" }[];
  note?: string;
  ticket?: { externalId: string; url: string };
  /** Nur Anzeigehinweis; durchgesetzt wird serverseitig */
  canDecide?: boolean;
}

export type PrGroupStatus = "open" | "merging" | "stopped" | "merged";

/**
 * Ein Pull Request der Gruppe. `ci` und `review` fehlen, wenn der Server den Stand nicht kennt (in der Board-Liste immer, sonst nur der
 * gespeicherte Stand): fehlend heißt „unbekannt“, nie „grün“. `review`: `done` = Review-Ergebnis für den Kopf liegt vor, `pending` = noch nicht geprüft.
 */
export interface PrGroupMember {
  repo: string;
  number: number;
  url: string;
  ci?: "running" | "failed" | "passed";
  review?: "done" | "pending";
  merged?: boolean;
  mergeOrder?: number;
  main?: boolean;
}

/** Ein weiteres Repo eines Projekts (`GET/PUT /api/projects/:id/repos`, Entscheidung 0039); das Haupt-Repo bleibt `Project.repoUrl` */
export interface ProjectRepo {
  id: string;
  repoUrl: string;
  scmPlugin: string;
  base: string;
  description: string;
  setupCommand: string;
  checks: { command: string };
  mergeOrder: number;
}

/** Antwort von `GET/PUT /api/projects/:id/repos` */
export interface ProjectRepos {
  projectId: string;
  mainRepoId: string;
  repos: ProjectRepo[];
  limit: number;
}

/** Ergebnis des Verbindungstests je Repo (`POST /api/projects/:id/repos/check`); nie mit Zugangsdaten */
export interface RepoCheckResult {
  id: string;
  ok: boolean;
  code: "ok" | "plugin_missing" | "invalid_url" | "host_not_allowed" | "unreachable" | "base_missing" | "timeout";
  text: string;
}

/** Teilprüfung des Verbindungstests eines Plugins (Gitea, GitLab); nur Kennung und Zustand, nie Rohtexte der Instanz */
export interface PluginCheckPart {
  id: "rights" | "reachable" | "token" | "version";
  status: "failed" | "ok" | "skipped" | "unknown";
}

/** Ergebnis von `POST /api/plugins/<name>/check`; nie mit Zugangsdaten. `version` und `user` stammen von der Instanz: nur als Text zeigen. */
export interface PluginCheckResult {
  name: string;
  ok: boolean;
  code:
    | "disabled"
    | "forbidden"
    | "insufficient_scope"
    | "invalid_url"
    | "not_configured"
    | "not_found"
    | "ok"
    | "redirect"
    | "secret_missing"
    | "timeout"
    | "tls_error"
    | "unauthorized"
    | "unreachable"
    | "unsupported_plugin";
  text: string;
  version?: string;
  user?: string;
  checks: PluginCheckPart[];
}

/** Plugins, für die es einen Verbindungstest gibt (Entscheidung 0041, Baustein E); der Server prüft dieselbe Liste */
export const CONNECTION_TEST_PLUGINS: readonly string[] = [
  "@quine/plugin-scm-gitea",
  "@quine/plugin-scm-gitlab",
  "@quine/plugin-tracker-gitea-issues",
  "@quine/plugin-tracker-gitlab-issues",
];

/** Ein Vorschlag des Analyse-Laufs (Entscheidung 0043, Baustein C); Titel und Text sind Fremdtext: nur als Text anzeigen */
export interface ProposalView {
  id: string;
  runId: string;
  title: string;
  body: string;
  priority: number;
  /** Volle IDs der Nachweise */
  evidenceIds: string[];
  status: "proposed" | "confirmed" | "dismissed";
  /** Nur bei `confirmed`: die angelegte Aufgabe */
  taskId?: string;
  createdAt: string;
  decidedAt?: string;
}

/** `GET /api/projects/:id/proposals`: Einstellung, laufender Lauf (nur Modus clean-room), Vorschläge und die zitierten Nachweise */
export interface ProposalsOverview {
  enabled: boolean;
  running: boolean;
  mode: "clean-room";
  proposals: ProposalView[];
  evidence: EvidenceView[];
}

/** Ein Nachweis (`GET /api/evidence/:id`, Entscheidung 0043); Texte sind Fremdtext: nur als Text anzeigen */
export interface EvidenceView {
  id: string;
  projectId: string;
  claim: string;
  confidence: number;
  coverage: string;
  limits: string;
  createdAt: string;
  kind: "snippet" | "run" | "test" | "screenshot" | "note" | "legacy";
  /** `true`: gelöscht (Löschmarker; Inhalt und Datei sind weg) */
  deleted: boolean;
  ref?: Record<string, unknown> & { file?: { name: string; sha256: string; bytes: number } };
  legacySource?: string;
}

/** Herkunft einer Aufgabe aus dem Chat (`GET /api/tasks/:id/chat`): nur Dienst, Kanal und Direktnachricht, nie Nutzer oder Text */
export interface ChatOrigin {
  service: string;
  /** Fehlt bei Direktnachrichten */
  channel?: string;
  direct: boolean;
}

// ---- Automatisierungen (Entscheidung 0047, Baustein C) ----

export type AutomationTriggerView = { kind: "schedule"; every: "daily" | "weekly" } | { kind: "after-merge" };
export type AutomationFormatName = "composer-audit" | "npm-audit" | "osv";
export type AutomationRunStatus = "ok" | "error" | "not-run";
export type AutomationSeverity = "low" | "moderate" | "high" | "critical";

/** Eine Automatisierung (`GET /api/projects/:id/automations`); der Befehl kommt geschwärzt vom Server */
export interface AutomationView {
  id: string;
  projectId: string;
  name: string;
  type: string;
  trigger: AutomationTriggerView;
  command: string;
  format: AutomationFormatName;
  timeoutMinutes: number;
  enabled: boolean;
  createdAt: string;
  enabledAt?: string;
  createdBy: string;
}

/** Befund eines Audit-Laufs (Tabelle der Entscheidung 0047, Abschnitt 3); der Server liefert sie ab Baustein B, daher optional */
export interface AutomationFindingView {
  package: string;
  version: string;
  severity: AutomationSeverity;
  advisoryId: string;
  fixedVersion?: string;
  path?: string;
}

export interface AutomationRunView {
  id: string;
  automationId: string;
  trigger: "schedule" | "after-merge" | "manual";
  status: AutomationRunStatus;
  /** Grund bei `error` und `not-run` */
  reason?: string;
  exitCode: number | null;
  durationMs: number;
  /** Gekürzte, entschärfte Rohausgabe: fremder Text, nur als Text anzeigen */
  output: string;
  outputTruncated: boolean;
  finishedAt: string;
  /** Nur wenn der Server Befunde liefert (ab Baustein B); fehlt das Feld, gibt es keine Befund-Tabelle */
  findings?: AutomationFindingView[];
}

export interface AutomationsView {
  /** Projekteinstellung `automations.enabled` */
  enabled: boolean;
  automations: AutomationView[];
}

/** Eingabe zum Anlegen oder Ändern (Körper von POST/PATCH) */
export interface AutomationInputBody {
  name: string;
  type: string;
  trigger: AutomationTriggerView;
  command: string;
  format: AutomationFormatName;
  timeoutMinutes?: number;
  enabled?: boolean;
}
