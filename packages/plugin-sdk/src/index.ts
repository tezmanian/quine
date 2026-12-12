/**
 * @quine/plugin-sdk
 *
 * Der Vertrag zwischen Kern und Plugins. Diese Datei ist in Phase 0 von Hand
 * geschrieben und gilt als stabil: Agents dürfen sie NICHT ändern, ohne dass
 * ein Mensch das freigibt (siehe AGENTS.md).
 */

// ---------------------------------------------------------------------------
// Grundtypen
// ---------------------------------------------------------------------------

export type Id = string; // UUID v7 als Text
export type IsoDate = string; // ISO-8601, UTC

export type ExtensionPoint =
  | "agent"
  | "scm"
  | "tracker"
  | "storage"
  | "sandbox"
  | "analyzer"
  | "notifier"
  | "trigger"
  | "workflow-step"
  | "auth";

/** Inhalt von quine-plugin.json */
export interface PluginManifest {
  name: string; // z. B. "@quine/plugin-github-scm"
  version: string; // semver
  extensionPoint: ExtensionPoint;
  displayName: string;
  description?: string;
  /** Rechte, die der Plugin-Host durchsetzt */
  permissions: {
    network?: string[]; // erlaubte Hosts, z. B. ["api.github.com"]
    filesystem?: "none" | "workspace" | "data-dir";
    spawn?: string[]; // erlaubte Programme, z. B. ["claude"]
    secrets?: string[]; // Namen benötigter Secrets, z. B. ["GITHUB_TOKEN"]
  };
  /** JSON Schema der Konfiguration; die UI erzeugt daraus das Formular */
  configSchema?: Record<string, unknown>;
  /** Optional: MCP-Server, den das Plugin den Agents bereitstellt */
  mcp?: { command: string; args?: string[] };
}

export interface PluginContext {
  config: Record<string, unknown>;
  secrets: (name: string) => Promise<string | undefined>;
  log: Logger;
  events: EventBus;
  /** Nur für Plugins mit `extensionPoint: "auth"`, wenn der Server Passwörter verwaltet (Entscheidung 0023). */
  credentials?: CredentialCheck;
}

export interface Logger {
  debug(msg: string, data?: unknown): void;
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
}

export interface EventBus {
  emit(event: FactoryEvent): void;
}

/** Jedes Plugin-Paket exportiert default eine Fabrik dieser Form. */
export type PluginFactory<T> = (ctx: PluginContext) => Promise<T> | T;

// ---------------------------------------------------------------------------
// Domäne
// ---------------------------------------------------------------------------

export type TaskStatus =
  | "new"
  | "triage"
  | "waiting-for-info"
  | "planning"
  | "awaiting-approval"
  | "approved" // nur Stufe "suggest": Plan freigegeben, Build wartet auf manuellen Start
  | "queued"
  | "running"
  | "in-review"
  | "done"
  | "rejected" // Zwischenzustand, führt über "replan" zurück nach "planning"
  | "failed"
  | "cancelled"; // Endzustand, von Hand abgebrochen oder PR geschlossen

/** Ereignisse, die die Workflow-Engine zwischen TaskStatus-Werten bewegen. */
export type WorkflowEvent =
  | "triage"
  | "triaged"
  | "need-info"
  | "info-received"
  | "plan-ready"
  | "plan-approved"
  | "plan-rejected"
  | "replan"
  | "start-requested" // Stufe "suggest": Mensch startet den Build
  | "run-started"
  | "run-paused" // Abo-Limit: Aufgabe zurück nach "queued"
  | "run-succeeded"
  | "run-failed"
  | "step-failed" // Triage oder Planung endgültig gescheitert
  | "retry"
  | "changes-requested" // Review: Änderungen angefordert
  | "checks-failed" // CI des PR ist rot: in-review → queued (Reparatur, Entscheidung 0022)
  | "fix-requested" // Nachbesserung auf dem PR-Branch: in-review → queued, Entscheidung 0027
  | "merged"
  | "pr-closed"
  | "cancel";

export type AutomationLevel = "suggest" | "semi-auto" | "autopilot";

export interface Project {
  id: Id;
  name: string;
  repoUrl: string;
  scmPlugin: string;
  trackerPlugin?: string;
  automation: AutomationLevel;
  intakeLabel: string; // Standard "factory"
  maxParallelRuns: number; // Standard 2
}

export interface Task {
  id: Id;
  projectId: Id;
  title: string;
  body: string;
  source: { kind: "chat" | "tracker" | "schedule" | "api"; externalId?: string; url?: string };
  status: TaskStatus;
  priority: number; // 0 = höchste
  dependsOn: Id[];
  /** Abhängigkeiten, die ein Mensch bewusst ignoriert (abgebrochener, abgelehnter oder fehlgeschlagener Blocker). */
  ignoredDependencies?: Id[];
  /** Wer die Aufgabe angelegt hat: Benutzer-ID, `system` oder `github:<login>` (Entscheidung 0017). */
  createdBy?: string;
  createdAt: IsoDate;
  updatedAt: IsoDate;
}

export interface Plan {
  id: Id;
  taskId: Id;
  summary: string;
  steps: string[];
  files: string[];
  tests: string[];
  risks: string[];
  evidenceIds: Id[];
  author: { agent: string };
  approval?: { by: string; at: IsoDate; decision: "approved" | "rejected"; comment?: string };
}

export interface EvidenceRecord {
  id: Id;
  projectId: Id;
  claim: string; // was festgestellt wurde
  source: string; // Werkzeug oder URL
  confidence: number; // 0..1
  coverage: string; // was geprüft wurde
  limits: string; // was NICHT geprüft wurde
  createdAt: IsoDate;
}

export interface Run {
  id: Id;
  taskId: Id;
  /** `plan-review`: Ein Prüfer bewertet den Plan nur lesend (Entscheidung 0029, Baustein C) */
  phase: "analyze" | "plan" | "plan-review" | "build" | "check" | "review";
  agent: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "limit-paused";
  startedAt?: IsoDate;
  finishedAt?: IsoDate;
  summary?: string;
  /** Pull Request, den ein `build`-Lauf geöffnet oder weiterbenutzt hat. */
  pullRequest?: { number: number; url: string };
}

export type FactoryEvent =
  | { type: "task.created"; task: Task }
  | { type: "task.status"; taskId: Id; status: TaskStatus; via: WorkflowEvent; reason?: string }
  | { type: "plan.ready"; plan: Plan }
  /** `seq`: fortlaufend je Lauf, ab 1, vom Server vergeben; `at`: Zeitpunkt beim Server. */
  | { type: "run.event"; runId: Id; event: AgentEvent; seq?: number; at?: IsoDate }
  | { type: "approval.requested"; runId: Id; action: string; risk: "low" | "high" }
  /** Fehler im Server, z. B. in einem Abonnenten des Event-Bus. Ohne Stacktrace und ohne Secrets. */
  | { type: "server.error"; message: string; source?: string; at: IsoDate };

// ---------------------------------------------------------------------------
// Erweiterungspunkt: Coding-Agent
// ---------------------------------------------------------------------------

export type McpServerSpec =
  | { kind?: "stdio"; command: string; args?: string[]; env?: Record<string, string>; tools?: string[] }
  | { kind: "http"; url: string; headers?: Record<string, string>; tools?: string[] };

export interface AgentTask {
  runId: Id;
  phase: Run["phase"];
  prompt: string;
  /**
   * MCP-Server, die der Agent bekommt (Factory-Werkzeuge + Plugin-Werkzeuge; Entscheidung 0037, Abschnitt 6).
   * `kind` fehlt = `stdio` (bisherige Form). `tools` fehlt = alle Werkzeuge des Servers.
   * Plugins, die `http` nicht können, melden das in `capabilities` (`mcpHttp: false`).
   */
  mcpServers: Record<string, McpServerSpec>;
  model?: string;
  effort?: "low" | "medium" | "high";
  /**
   * Skills aus dem Repo (Entscheidung 0029, Baustein B), die der Agent sehen darf. Ohne Angabe: wie bisher, keine Skills freigegeben.
   * `names` (nur bei `list`) sind die erlaubten Skill-Namen; der Worker hat sie schon mit den Skills im Standard-Branch
   * geschnitten. Skills des PR-Branches gelten nie. Agent-Plugins ohne Skills dürfen das Feld ignorieren.
   */
  skills?: { mode: "all" | "none" | "list"; names?: string[] };
}

export interface Workspace {
  path: string; // Git-Worktree im Container
  /** Pfad des Klons auf dem Rechner des Workers, falls es ihn gibt (für Commit und Push auf dem Host). */
  hostPath?: string;
  branch: string;
  exec(cmd: string[], opts?: { timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  /**
   * Startet einen Prozess und liefert seine Ausgabe fortlaufend (für Agent-CLIs mit JSON-Stream).
   * `env` gilt nur für diesen Prozess und wird nie geloggt.
   */
  spawn(cmd: string[], opts?: { env?: Record<string, string>; stdin?: string; timeoutMs?: number }): SpawnedProcess;
}

export interface SpawnedProcess {
  /** stdout zeilenweise, ohne Zeilenende. */
  lines: AsyncIterable<string>;
  /** stderr gesammelt, höchstens die letzten 64 KiB. */
  stderr(): string;
  /** Wartet auf das Ende; `code` 124 bei Zeitüberschreitung. */
  wait(): Promise<{ code: number }>;
  /** Beendet den Prozess (SIGTERM, nach 5 s SIGKILL). */
  kill(): Promise<void>;
}

export type AgentEvent =
  | { type: "message"; text: string }
  | { type: "tool_call"; name: string; input: unknown }
  | { type: "approval_request"; action: string; risk: "low" | "high" }
  | { type: "file_change"; path: string }
  | {
      type: "usage";
      /** Summe aller Tokens inklusive Cache. */
      tokens?: number;
      limitHit?: boolean;
      resetsAt?: IsoDate;
      /** API-Preis des Laufs laut Agent (Schätzung, keine Rechnung). */
      costUsd?: number;
      models?: Array<{
        /** z. B. "claude-sonnet-5-5" */
        model: string;
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        costUsd?: number;
      }>;
    }
  | { type: "done"; ok: boolean; summary: string };

export interface AgentAdapter {
  id: string; // "claude-code", "codex", "acp:gemini" …
  detect(): Promise<{ installed: boolean; version?: string; auth: "subscription" | "apikey" | "none" }>;
  run(task: AgentTask, ws: Workspace): AsyncIterable<AgentEvent>;
  cancel(runId: Id): Promise<void>;
}

// ---------------------------------------------------------------------------
// Erweiterungspunkt: Repo-Hoster
// ---------------------------------------------------------------------------

export interface PullRequest {
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  /** false = nicht mergebar wegen Konflikten mit dem Ziel-Branch; undefined = unbekannt (Hoster rechnet noch) */
  mergeable?: boolean;
}

/** Ein CI-Lauf zum Kopf-Commit eines Pull Requests (Entscheidung 0022). */
export interface CheckRun {
  id: string;
  name: string;
  status: "queued" | "in_progress" | "completed";
  /** Nur bei `completed` gesetzt */
  conclusion?: "success" | "failure" | "cancelled" | "timed_out" | "skipped" | "neutral" | "action_required";
  url?: string;
}

/**
 * Ein Beitrag aus dem Review eines Pull Requests (Entscheidung 0022, Baustein B).
 * `id`: bei einem Review (`kind: "review"`) die Review-ID, bei einem Zeilen-Kommentar (`kind: "comment"`) `"<reviewId>:<commentId>"`;
 * so lässt sich ein Kommentar über den Teil vor dem Doppelpunkt seinem Review zuordnen.
 */
export interface ReviewFeedback {
  id: string;
  author: string;
  kind: "review" | "comment";
  /** Nur bei `review` */
  state?: "changes_requested" | "approved" | "commented";
  body: string;
  /** Nur bei Zeilen-Kommentaren: Datei und Zeile */
  path?: string;
  line?: number;
  createdAt: IsoDate;
}

export interface ScmProvider {
  id: string; // "github", "gitlab" …
  cloneUrl(repoUrl: string): Promise<string>;
  /**
   * Zugangsdaten für Git (fetch/push) als Umgebungsvariablen, z. B. `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/
   * `GIT_CONFIG_VALUE_n` mit einem Authorization-Header. Nie als URL mit Token, nie als Befehlszeilenargument,
   * nie in `.git/config`. Die Werte gelten nur für den einen Git-Prozess und werden nie geloggt.
   */
  gitAuth(repoUrl: string): Promise<{ env: Record<string, string> }>;
  openPullRequest(input: { repoUrl: string; branch: string; base: string; title: string; body: string }): Promise<PullRequest>;
  getPullRequest(repoUrl: string, number: number): Promise<PullRequest>;
  comment(repoUrl: string, number: number, body: string): Promise<void>;
  /** CI-Läufe zum Kopf-Commit eines PR (Entscheidung 0022). */
  getChecks?(repoUrl: string, number: number): Promise<{ headSha: string; runs: CheckRun[] }>;
  /** Log eines fehlgeschlagenen Laufs, nur das Ende (höchstens maxBytes). Ohne Token, ohne Farbsequenzen. */
  getCheckLog?(repoUrl: string, checkId: string, opts: { maxBytes: number }): Promise<string>;
  /** Fehlgeschlagene Läufe eines PR einmal neu starten (gegen wackelige Tests). */
  rerunFailedChecks?(repoUrl: string, number: number): Promise<void>;
  /**
   * Reviews und Zeilen-Kommentare eines PR (Entscheidung 0022, Baustein B), keine normalen PR-Kommentare. `since` filtert Reviews
   * nach `createdAt`, nicht deren Zeilen-Kommentare (sie entstehen vor dem Absenden); Kommentare kommen nur zu gelieferten Reviews.
   * Das Plugin liefert nur Beiträge von Personen, die der Hoster als berechtigt einstuft (bei GitHub: OWNER, MEMBER, COLLABORATOR).
   */
  listReviewFeedback?(repoUrl: string, number: number, opts?: { since?: IsoDate }): Promise<ReviewFeedback[]>;
  /** PR mergen (Squash; Entscheidung 0030). Scheitert, wenn der Kopf nicht mehr `expectedHeadSha` ist. Gibt den Merge-Commit zurück. */
  mergePullRequest?(repoUrl: string, number: number, opts: { method: "squash"; expectedHeadSha: string; title?: string }): Promise<{ sha: string }>;
  /** Geänderte Dateien eines PR (Pfade, höchstens die ersten 3000; Entscheidung 0030). */
  listPullRequestFiles?(repoUrl: string, number: number): Promise<string[]>;
  /** CI-Läufe zu einem Commit, z. B. dem Merge-Commit auf dem Standard-Branch (Entscheidung 0030). */
  getCommitChecks?(repoUrl: string, sha: string): Promise<CheckRun[]>;
  /** Löscht einen Branch. Idempotent: ein fehlender Branch gilt als gelöscht. Nur für `quine-wip/*` (Entscheidung 0031). */
  deleteBranch?(repoUrl: string, branch: string): Promise<void>;
  /** Branches mit diesem Präfix, mit Datum des letzten Commits; höchstens 1000 (Entscheidung 0031). */
  listBranches?(repoUrl: string, prefix: string): Promise<{ name: string; committedAt?: string }[]>;
}

// ---------------------------------------------------------------------------
// Erweiterungspunkt: Ticketsystem
// ---------------------------------------------------------------------------

export interface TrackerIssue {
  externalId: string;
  url: string;
  title: string;
  body: string;
  labels: string[];
  updatedAt: IsoDate;
}

export interface TrackerComment {
  id: string;
  author: string; // Login beim Tracker
  body: string;
  createdAt: IsoDate;
}

export interface TrackerLabelEvent {
  label: string;
  actor: string; // Login beim Tracker
  action: "added" | "removed";
  at: IsoDate;
}

export interface TrackerBlocker {
  externalId: string; // wie TrackerIssue.externalId, z. B. "owner/name#31"
  closed: boolean;
  /** Grund beim Schließen, wenn der Tracker ihn kennt (GitHub: state_reason). Fehlt er, gilt das Ticket nicht als erledigt. */
  closeReason?: "completed" | "not_planned";
}

export interface TrackerProvider {
  id: string; // "github-issues", "jira", "linear" …
  /** Pull: Tickets mit Label seit Zeitpunkt */
  listIssues(query: { project: string; label: string; since?: IsoDate }): Promise<TrackerIssue[]>;
  /** Push: rohen Webhook in ein Ticket übersetzen, null = ignorieren */
  parseWebhook?(headers: Record<string, string>, body: unknown): Promise<TrackerIssue | null>;
  comment(externalId: string, body: string): Promise<void>;
  setStatus(externalId: string, status: TaskStatus): Promise<void>;
  link(externalId: string, url: string, title: string): Promise<void>;
  /** Kommentare eines Tickets, optional nur ab `since` (für Ablehnungsgründe). */
  listComments?(externalId: string, opts?: { since?: IsoDate }): Promise<TrackerComment[]>;
  /** Wer hat wann welches Label gesetzt oder entfernt (für Freigaben per Label). */
  listLabelEvents?(externalId: string, opts?: { since?: IsoDate }): Promise<TrackerLabelEvent[]>;
  /** Tickets, die dieses Ticket blockieren (bei GitHub: „blocked by“). */
  listBlockers?(externalId: string): Promise<TrackerBlocker[]>;
}

// ---------------------------------------------------------------------------
// Erweiterungspunkt: Speicher
// ---------------------------------------------------------------------------

export interface Job {
  id: Id;
  kind: string;
  payload: unknown;
  status: "queued" | "locked" | "done" | "failed";
  attempts: number;
  lockedUntil?: IsoDate;
  /** Neu bei jeder Vergabe durch `claim`; nur der aktuelle Inhaber kann den Job abschließen. */
  lockToken?: string;
  runAfter?: IsoDate;
  /** Letzte Fehlermeldung aus `fail`. */
  lastError?: string;
}

export interface Repo<T extends { id: Id }> {
  get(id: Id): Promise<T | undefined>;
  list(filter?: Partial<T>, opts?: { limit?: number; orderBy?: keyof T }): Promise<T[]>;
  insert(item: T): Promise<T>;
  update(id: Id, patch: Partial<T>): Promise<T>;
}

export interface StorageProvider {
  id: string; // "sqlite", "postgres"
  migrate(): Promise<void>;
  projects: Repo<Project>;
  tasks: Repo<Task>;
  plans: Repo<Plan>;
  runs: Repo<Run>;
  evidence: Repo<EvidenceRecord>;
  jobs: {
    enqueue(kind: string, payload: unknown, opts?: { runAfter?: IsoDate }): Promise<Job>;
    /** Holt und sperrt den nächsten Job atomar. Nur der Server ruft das auf. */
    claim(kinds: string[], lockMs: number): Promise<Job | undefined>;
    /** Job nachschlagen, z. B. nach einem Neustart des Servers. */
    get(id: Id): Promise<Job | undefined>;
    /** Sperre verlängern (Herzschlag). Wirft wie `complete`, wenn `lockToken` nicht passt. */
    extend(id: Id, lockToken: string, lockMs: number): Promise<Job>;
    /** Wirft, wenn `lockToken` nicht zur aktuellen Vergabe passt (Sperre abgelaufen und neu vergeben). */
    complete(id: Id, lockToken: string): Promise<void>;
    /** Wie `complete`; mit `retryAfter` zurück in die Warteschlange, sonst endgültig `failed`. */
    fail(id: Id, lockToken: string, error: string, retryAfter?: IsoDate): Promise<void>;
  };
  /** Benutzer, Sitzungen und Anmelde-States; nur nötig, wenn ein `auth`-Plugin aktiv ist (Entscheidung 0017). */
  auth?: AuthStore;
  transaction<R>(fn: (s: StorageProvider) => Promise<R>): Promise<R>;
}


// ---------------------------------------------------------------------------
// Erweiterungspunkt: Anmeldung (Entscheidung 0017)
// ---------------------------------------------------------------------------

export type UserRole = "admin" | "member" | "viewer";

export interface User {
  id: Id;
  displayName: string;
  role: UserRole;
  disabled: boolean;
  createdAt: IsoDate;
  lastLoginAt?: IsoDate;
}

/** Zugang eines Benutzers über einen Anbieter; `provider` + `subject` sind zusammen eindeutig. */
export interface UserIdentity {
  id: Id;
  provider: string;
  subject: string;
  userId: Id;
  login?: string;
  email?: string;
  avatarUrl?: string;
}

/** Sitzung; gespeichert wird nur der SHA-256 des Tokens (hex), nie das Token. */
export interface Session {
  id: Id;
  tokenHash: string;
  userId: Id;
  createdAt: IsoDate;
  expiresAt: IsoDate;
  lastSeenAt: IsoDate;
}

/** Einmaliger Wert gegen CSRF beim Rückruf eines Anbieters. */
export interface AuthState {
  id: Id;
  state: string;
  provider: string;
  expiresAt: IsoDate;
}

export interface AuthStore {
  users: Repo<User>;
  identities: Repo<UserIdentity>;
  sessions: Repo<Session>;
  states: Repo<AuthState>;
  /** Passwort-Hashes; nur der Server greift darauf zu (Entscheidung 0023). */
  credentials: Repo<UserCredential>;
  findCredentialByLogin(login: string): Promise<UserCredential | undefined>;
  findIdentity(provider: string, subject: string): Promise<UserIdentity | undefined>;
  findSessionByHash(tokenHash: string): Promise<Session | undefined>;
  /** Atomar und einmalig: löscht den State und gibt ihn zurück, wenn er existiert, zum Anbieter passt und nicht abgelaufen ist; sonst `undefined`. */
  consumeState(state: string, provider: string, now: IsoDate): Promise<AuthState | undefined>;
  /** Löscht alle Sitzungen eines Benutzers (Sperre). */
  deleteSessionsOf(userId: Id): Promise<void>;
  /** Löscht eine Sitzung (Abmelden). Eine unbekannte ID ist kein Fehler. */
  deleteSession(id: Id): Promise<void>;
  /** Löscht alle Sitzungen und States, deren `expiresAt` nicht nach `now` liegt (Aufräumen). */
  deleteExpired(now: IsoDate): Promise<void>;
}

/** Passwort eines Benutzers; der Hash verlässt den Server nie (Entscheidung 0023). */
export interface UserCredential {
  id: Id; // = userId
  login: string; // eindeutig, in Kleinbuchstaben gespeichert
  hash: string; // PHC-Format: $scrypt$ln=17,r=8,p=1$<salt b64>$<hash b64>
  mustChange: boolean;
  updatedAt: IsoDate;
}

/** Schmale Prüf-Schnittstelle für auth-Plugins; das Passwort wird im Server geprüft. */
export interface CredentialCheck {
  /** Prüft Login und Passwort gegen die im Server gespeicherten Daten. Unbekannt oder falsch: undefined (gleiche Antwortzeit). */
  verify(
    login: string,
    password: string,
  ): Promise<{ subject: string; login: string; name?: string; mustChange: boolean } | undefined>;
}

export interface ExternalIdentity {
  provider: string; // Kennung des Plugins, z. B. "github"
  subject: string; // stabile ID beim Anbieter (bei GitHub die numerische Benutzer-ID, nie der Login-Name)
  login?: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  groups?: string[]; // z. B. GitHub-Organisationen/Teams oder OIDC-Gruppen, für Freigaberegeln
}

export type AuthStartResult =
  | { kind: "redirect"; url: string; state: string } // GitHub, OIDC
  | { kind: "form"; fields: { name: string; label: string; type: "text" | "password" }[] }; // auth-local

export interface AuthProvider {
  id: string;
  displayName: string; // Text auf dem Login-Knopf
  /** Art der Anmeldung, ohne Nebenwirkung abfragbar; gleich dem `kind` aus `start`. */
  kind: "redirect" | "form";
  start(opts: { callbackUrl: string }): Promise<AuthStartResult>;
  /**
   * Redirect: Parameter des Rückrufs (code, state …). Formular: die eingegebenen Felder.
   * Wirft bei jedem Fehler mit deutscher Meldung ohne Secrets. Ein Plugin speichert nichts selbst.
   */
  complete(input: Record<string, string>, opts: { callbackUrl: string; expectedState?: string }): Promise<ExternalIdentity>;
}
// ---------------------------------------------------------------------------
// Erweiterungspunkt: Sandbox
// ---------------------------------------------------------------------------

export interface SandboxProvider {
  id: string; // "docker", "firecracker" …
  create(input: {
    repoUrl: string;
    branch: string;
    image?: string;
    networkAllow: string[];
    mounts?: { host: string; container: string; readOnly: boolean }[];
    /** Umgebung nur für das Klonen auf dem Host (z. B. aus `ScmProvider.gitAuth`); nie in den Container, nie geloggt. */
    gitEnv?: Record<string, string>;
  }): Promise<Workspace & { id: Id }>;
  destroy(id: Id): Promise<void>;
}

// ---------------------------------------------------------------------------
// Weitere Erweiterungspunkte
// ---------------------------------------------------------------------------

export interface AnalyzerProvider {
  id: string; // "craft-anything" …
  /** MCP-Server, den Agents in der Analyse-Phase bekommen */
  mcpServer(mode: "clean-room" | "deep"): { command: string; args?: string[] };
}

export interface Notifier {
  id: string;
  notify(input: { title: string; body: string; url?: string; level: "info" | "action" | "error" }): Promise<void>;
}

export interface TriggerSource {
  id: string; // "chat", "webhook", "schedule" …
  start(onTrigger: (input: { projectId: Id; title: string; body: string; source: Task["source"] }) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkflowStep {
  id: string;
  phase: Run["phase"] | "custom";
  run(input: { task: Task; plan?: Plan; ws: Workspace; agent: AgentAdapter; storage: StorageProvider }): Promise<{ ok: boolean; summary: string; evidenceIds?: Id[] }>;
}
