import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PluginHost, TypedEventBus, envSecretSource, type DiscoveredPlugin } from "@quine/core";
import type { Id, Logger, StorageProvider, Task } from "@quine/plugin-sdk";
import { Access } from "./access.js";
import { ProjectRoleStore, type ProjectRoles } from "./project-roles.js";
import { migrateMemberRoles } from "./role-migration.js";
import { ApiTokenStore } from "./api-tokens.js";
import { SavedViewStore } from "./saved-views.js";
import { AuthService } from "./auth.js";
import { ApiError } from "./errors.js";
import { CredentialService, LOCAL_PROVIDER, type CredentialDeps } from "./credentials.js";

const LOCAL_PLUGIN = "@quine/plugin-auth-local";
/** Älter als das darf eine Belegungsmeldung nicht sein, damit die Reserve für Nacharbeit sie berücksichtigt (sonst keine Reserve-Prüfung) */
export const RESERVE_REPORT_FRESH_MS = 15_000;
import { AutoMerge } from "./auto-merge.js";
import { QualityScorecard } from "./quality-scorecard.js";
import { QualityStore } from "./quality-store.js";
import { BranchNames } from "./branch-names.js";
import { TicketKinds } from "./ticket-kind.js";
import { CapabilityCache, auditedTrackerExtensions } from "./tracker-extensions.js";
import { ChatAccounts } from "./chat-accounts.js";
import { chatExtensions } from "./chat-extensions.js";
import { ChatService, type ChatEventsMode } from "./chat.js";
import { ChatStore } from "./chat-store.js";
import { StaleBranch } from "./stale-branch.js";
import { RUN_RETENTION_DELAY_MS, RUN_RETENTION_INTERVAL_MS, RunRetention } from "./run-retention.js";
import { AUDIT_RETENTION_DELAY_MS, AUDIT_RETENTION_INTERVAL_MS, AuditRetention } from "./audit-retention.js";
import { CheckOutcomeReports } from "./check-outcome.js";
import { CiHoldReports } from "./ci-hold.js";
import { AuditLog, SYSTEM_AUDIT_ACTOR } from "./audit-log.js";
import { AuditTickets, FindingStore, parseLabelList, type AuditTicketSettings, type Grouping } from "./audit-tickets.js";
import { SEVERITIES, type Severity } from "./audit-parsers.js";
import { PrunedStore } from "./run-files.js";
import { RUN_STATE_PRUNE_DELAY_MS, RUN_STATE_PRUNE_INTERVAL_MS, RunStatePruner } from "./run-state-prune.js";
import { WIP_CLEANUP_DELAY_MS, WIP_CLEANUP_INTERVAL_MS, WipCleanup } from "./wip-cleanup.js";
import { CiRepair } from "./ci-repair.js";
import { FlakyTests } from "./flaky-tests.js";
import { Analyzer, AnalyzerRegistry, ProposalStore } from "./analyzer.js";
import { AutomationStore, Automations } from "./automations.js";
import { Learning } from "./learning.js";
import { LearningEvents, type LearningMode } from "./learning-events.js";
import { isSystemTask } from "./learning-system.js";
import { DependencyIgnoreLog } from "./dependency-ignore-log.js";
import { Conflicts } from "./conflicts.js";
import { loadConfig, type Env, type ServerConfig } from "./config.js";
import { EventHub } from "./hub.js";
import { Intake, TrackerRegistry, trackerProjectFromRepoUrl } from "./intake.js";
import { ReviewFollowUps } from "./review-follow-ups.js";
import { TicketIdentities } from "./ticket-identity.js";
import { UsageSummary } from "./usage-summary.js";
import { TicketStatusSync } from "./ticket-status-sync.js";
import { latestTaskFor } from "./dependencies.js";
import { consoleLogger } from "./log.js";
import { PluginAdmin, type PluginEntry } from "./plugin-admin.js";
import { PullRequests, ScmRegistry } from "./pull-requests.js";
import { Clarifications } from "./clarifications.js";
import { PlanOutcomes } from "./plan-outcomes.js";
import { PlanReviews } from "./plan-review.js";
import { PlanVariants } from "./plan-variants.js";
import { ReviewAgent } from "./review-agent.js";
import { ReviewChanges } from "./review-diff.js";
import { RunUsage } from "./run-usage.js";
import { ReviewFeedbackIntake } from "./review-feedback.js";
import { PluginsConfigStore } from "./plugins-config.js";
import { PatchStore } from "./patch-store.js";
import { ArtifactStore } from "./artifact-store.js";
import { EvidenceStore } from "./evidence-store.js";
import { PreviewReports } from "./preview-comment.js";
import { RunHistory } from "./run-history.js";
import { AgentStore, clampMaxSubagents, defaultAgent, isSubagentRole } from "./agents.js";
import { AgentSecrets } from "./agent-secrets.js";
import { SecretsVault } from "./secrets-vault.js";
import { McpStore } from "./mcp-servers.js";
import { ReposStore } from "./project-repos.js";
import { PrGroupStore } from "./pr-groups.js";
import { checkRepoConnection, type GitRunner, type RepoCheckInput, type RepoCheckResult } from "./repo-check.js";
import { McpRuns, McpTests } from "./mcp-runs.js";
import { quineHostsOf } from "./mcp-network.js";
import { NotificationStore } from "./notification-store.js";
import { NotificationService } from "./notifications.js";
import { Owners, type OwnersMode } from "./owners.js";
import { TaskSplits } from "./task-split.js";
import { ProjectSkills } from "./project-skills.js";
import { SkillStore } from "./skill-collection.js";
import { GitFetcher, SkillUpdates } from "./skill-git.js";
import { migrateAgents } from "./agent-migration.js";
import { ReviewStats } from "./review-stats.js";
import { RunOverrideStore } from "./run-override.js";
import { RunAgentStore, legacyRoleOf, roleForPhase, toAgentOptions, type AgentOptions, type RoleKind } from "./agent-options.js";
import { isOutsideHours, nextOpen } from "./schedule.js";
import { Scheduler, type JobKind } from "./scheduler.js";
import { OIDC_PLUGIN, withOidcSettings } from "./oidc-config.js";
import { SettingsHistory } from "./settings-history.js";
import { REGISTRY, SettingsService, parseChatChannels, parseHostList, skillRefOf, type BoolSettingDef, type ChoiceSettingDef, type IntSettingDef, type SettingDef, type StringSettingDef } from "./settings.js";
import { TaskService } from "./task-service.js";
import { TaskArchiveStore } from "./task-archive.js";
import { TaskPauseStore } from "./task-pause.js";
import { SystemPauseStore } from "./system-pause.js";
import { WorkerMetricsStore } from "./worker-metrics.js";
import { ExportService, readQuineVersion } from "./transfer/export.js";
import { ImportService } from "./transfer/import.js";
import { maskingValuesOf, type KnownSecret } from "./transfer/secrets.js";
import { TicketStore } from "./tickets.js";
import { buildSha } from "./build-info.js";
import { UpdateCheck } from "./update-check.js";
import { UnitOfWork } from "./unit.js";
import { TaskWorkflow } from "./workflow.js";
import { WorkerService, type DecisionsSettings } from "./worker-service.js";

export interface QuineOptions {
  /** Tracker-Plugin → Anbieter der Identität für Ticket-Logins (Standard: `TICKET_PROVIDERS`); für Tests */
  ticketIdentityProviders?: Record<string, string>;
  /** Umgebung, aus der gelesen wird. Standard `process.env`; Tests übergeben ein eigenes Objekt. */
  env?: Env;
  /** Überschreibt einzelne Einstellungen (für Tests, z. B. `dbPath: ":memory:"`). */
  config?: Partial<ServerConfig>;
  /** Logger des Servers. Standard: Konsole. */
  logger?: Logger;
  /** Logger je Plugin. Standard: Konsole mit Plugin-Namen. */
  pluginLogger?: (pluginName: string) => Logger;
  now?: () => Date;
  /** Neue Aufgaben gehen sofort von `new` über `triage` nach `planning` (Standard `true`, Phase 1 hat keinen Triage-Agenten). */
  autoTriage?: boolean;
  /** Neue Projekte bekommen `review.changes = auto` (Standard: an); Tests schalten es aus, damit leere Projektwerte leer bleiben */
  seedProjectDefaults?: boolean;
  /** Register der Einstellungen (Standard: `REGISTRY`); Tests erweitern es um eigene Einträge. */
  settingsRegistry?: readonly SettingDef[];
  /** Ausgabe der Konsole für Einmalpasswörter (Standard: `process.stdout`). Nie der Logger, nie die Logdatei, nie ein Ereignis. */
  consoleOut?: (text: string) => void;
  /** Nur für Tests: andere scrypt-Parameter bzw. -Funktion für lokale Passwörter (schnellere Läufe, Zähler) */
  credentialOptions?: Pick<CredentialDeps, "params" | "scrypt">;
  /** Nur für Tests: anderes Git für den Verbindungstest der Repos */
  repoCheckGit?: GitRunner;
  /** Nur für Tests: anderes Zeitlimit des Verbindungstests (ms) */
  repoCheckTimeoutMs?: number;
  /** Nur für Tests: andere `fetch`-Funktion und Zeitlimit für den Verbindungstest der Plugins (Gitea, GitLab) */
  pluginCheckFetch?: typeof fetch;
  pluginCheckTimeoutMs?: number;
}

/** Alles, was der laufende Server braucht, verdrahtet. */
export type AuthSetup = import("./plugin-admin.js").AuthSetup;

export interface Quine {
  config: ServerConfig;
  log: Logger;
  bus: TypedEventBus;
  hub: EventHub;
  /**
   * Meldet einen Fehler: ins Log und als `server.error` über den Event-Bus (ohne Stacktrace,
   * Secrets geschwärzt, gekürzt). Wirft nie.
   */
  reportError(error: unknown, source: string): void;
  host: PluginHost;
  /** Der einzige Schreiber der Datenbank. Nur der Server benutzt ihn. */
  storage: StorageProvider;
  plugins: PluginAdmin;
  uow: UnitOfWork;
  workflow: TaskWorkflow;
  scheduler: Scheduler;
  worker: WorkerService;
  tasks: TaskService;
  /** Pull Requests öffnen und (alle `prPollMs`) abfragen; `start()` macht `main.ts` */
  pullRequests: PullRequests;
  conflicts: Conflicts;
  /** CI-Reparatur und Nachbesserungsaufträge (`<dataDir>/ci.json`) */
  ci: CiRepair;
  /** Bekannte Wackler je Projekt (flaky.json) */
  flaky: FlakyTests;
  /** Rohdaten für den Lernlauf (`<dataDir>/learning-events.json`, Entscheidung 0033) */
  learningEvents: LearningEvents;
  reviewStats: ReviewStats;
  /** Lernlauf und Vorschlag per Pull Request (`<dataDir>/learning.json`, Entscheidung 0033) */
  learning: Learning;
  /** Analyzer-Lauf mit Vorschlagsliste (Entscheidung 0043, Baustein C): `<dataDir>/projects/<id>/proposals.json`; nur Modus clean-room */
  analyzer: Analyzer;
  /** Automatisierungen je Projekt (Entscheidung 0047, Baustein A): `automations.json` und `automation-runs.json` unter `<dataDir>/projects/<id>/` */
  automations: Automations;
  /** Verlauf des Ignorierens von Abhängigkeiten (`<dataDir>/ignored-dependencies.json`, Entscheidung 0028) */
  ignoreLog: DependencyIgnoreLog;
  /** Pause einzelner Aufgaben (`<dataDir>/task-pause.json`); kein Teil der Datenbank */
  taskPauses: TaskPauseStore;
  /** Globale Pause („Alle Jobs pausieren“, `<dataDir>/system-pause.json`); kein Teil der Datenbank und des Exports */
  systemPause: SystemPauseStore;
  /** Verlauf der Last der Worker der letzten 24 h (`<dataDir>/worker-metrics.json`) */
  workerMetrics: WorkerMetricsStore;
  /** Handarchivierung einzelner Aufgaben (`<dataDir>/task-archive.json`); kein Teil der Datenbank */
  taskArchive: TaskArchiveStore;
  /** Ticket-Typ je Aufgabe (`<dataDir>/ticket-kinds.json`); kein Teil der Datenbank */
  ticketKinds: TicketKinds;
  /** Uhr des Servers (in Tests einstellbar) */
  now: () => Date;
  /** Modell und Aufwand je Lauf (`<dataDir>/run-agent.json`) für die Laufkarte; kein Teil der Datenbank */
  runAgents: RunAgentStore;
  /** Abweichung nur für den nächsten Lauf einer Aufgabe (`<dataDir>/run-override.json`); kein Teil der Datenbank */
  runOverrides: RunOverrideStore;
  /** Standards und Agenten je Projekt (`<dataDir>/agents.json`, `projects/<id>/agents.json`) */
  agents: AgentStore;
  /** Tresor für Geheimnisse (`<dataDir>/secrets.json`, Entscheidung 0037); Werte nie über die API lesbar */
  vault: SecretsVault;
  /** Externe MCP-Server je Projekt (`projects/<id>/mcp.json`) und globale Vorlagen */
  mcp: McpStore;
  /** Weitere Repos je Projekt (Entscheidung 0039) */
  repos: ReposStore;
  /** Ziele für Benachrichtigungen je Projekt (`projects/<id>/notifications.json`) und globale Vorlagen */
  notificationStore: NotificationStore;
  /** Benachrichtigungen (Webhook, ntfy, E-Mail) für „braucht dich“, Fehler und Merges */
  notifications: NotificationService;
  /** Aufgaben aus dem Chat (Entscheidung 0042, Baustein A); `start()` macht `main.ts` */
  chat: ChatService;
  /** Chat-Konten ↔ Benutzer (Einmalcode, Bindung) */
  chatAccounts: ChatAccounts;
  /** Zuständigkeit aus CODEOWNERS (`owners.mode`) */
  owners: Owners;
  /** Zerlegung großer Aufgaben in Teil-Tickets (`planning.split`, Entscheidung 0040) */
  taskSplits: TaskSplits;
  /** Kennzeichnung „Prüfaufgabe“ je Plan */
  planOutcomes: PlanOutcomes;
  /** Abgabe der MCP-Server je Lauf (einmal) */
  mcpRuns: McpRuns;
  /** Testaufrufe „Verbindung testen“ */
  mcpTests: McpTests;
  /** Zugangsdaten der Agenten aus dem Tresor: Ausgabe beim Claim, Rückgabe, Sperre je Zugang (Entscheidung 0048) */
  agentSecrets: AgentSecrets;
  /** Zuletzt vom Worker gemeldete Skills je Projekt (`<dataDir>/projects/<id>/skills-seen.json`) */
  projectSkills: ProjectSkills;
  /** Skill-Sammlung (`<dataDir>/skills`, Entscheidung 0036 D) */
  skillStore: SkillStore;
  skillUpdates: SkillUpdates;
  /** Verwendung der Skills der Sammlung (Profile, laufende Läufe) */
  skillUsage: { profiles: (name: string) => Promise<string[]> };
  /** Ticket-Annahme (Issues abfragen, Rückmeldung an den Tracker); `start()` macht `main.ts` */
  intake: Intake;
  /** Tickets für den WebSocket `/events` (60 s, einmal nutzbar) */
  tickets: TicketStore;
  /** Verlauf der Lauf-Ereignisse (JSON-Zeilen je Lauf im Datenordner) */
  history: RunHistory;
  /** Marker „Verlauf gelöscht“ (`<dataDir>/runs-pruned.json`) */
  pruned: PrunedStore;
  /** Audit-Log (`<dataDir>/audit/JJJJ-MM-TT.jsonl`): wer hat was geändert oder ausgelöst; nur der Server schreibt */
  audit: AuditLog;
  /** Aufbewahrung der Lauf-Dateien (täglicher Job) */
  runRetention: RunRetention;
  /** Patches gescheiterter Läufe (`<dataDir>/runs/<runId>/changes.patch`) */
  patches: PatchStore;
  /** Artefakte je Lauf (`<dataDir>/runs/<runId>/artifacts/`) */
  artifacts: ArtifactStore;
  /** Nachweise (Entscheidung 0043, Baustein A): Datensätze in `storage.evidence`, Dateien unter `<dataDir>/evidence/<projectId>/<sha256>` */
  evidence: EvidenceStore;
  /** Benutzer, Sitzungen und Anmeldung; nur vorhanden, wenn mindestens ein auth-Plugin geladen ist (Entscheidung 0017) */
  auth?: AuthService;
  /** Persönliche API-Tokens für `/mcp` (Entscheidung 0032); nur mit auth-Plugin, Datei `<dataDir>/api-tokens.json` */
  apiTokens?: ApiTokenStore;
  /** Gespeicherte Ansichten von Board und Archiv je Benutzer, Datei `<dataDir>/saved-views.json`; nur mit auth-Plugin, nicht im Export */
  savedViews?: SavedViewStore;
  /** Projektrollen mit Verlauf (`<dataDir>/project-roles.json`, Entscheidung 0038); immer vorhanden, ohne auth-Plugin leer */
  projectRoles: ProjectRoles;
  /** Rechte und Sichtbarkeit je Projekt (Entscheidung 0038) */
  access: Access;
  /** Werte, die nie in einer Ausgabe stehen dürfen (Tokens, Secrets der Plugins); die Liste wächst, nie nach außen geben */
  secrets(): readonly string[];
  /**
   * Wartungsaufgaben der Anmeldung (nur mit auth-Plugin): `cleanup` löscht abgelaufene Sitzungen und States (stündlich),
   * `sweepSockets` schließt Live-Verbindungen beendeter Sitzungen (jede Minute). Die Intervalle rufen genau diese Funktionen;
   * Fehler werden nur gemeldet, nie geworfen.
   */
  authMaintenance?: { cleanup(): Promise<void>; sweepSockets(): Promise<void> };
  /** Zustand der auth-Plugins beim Start (Aussperr-Schutz): welche wirksam sind, welche mangels Admin wartend */
  authSetup: AuthSetup;
  /** Legt den allerersten Admin an (nur ohne wirksames auth-Plugin und ohne Benutzer); wirksam nach einem Neustart */
  firstAdmin(login: string, password: string): Promise<{ id: string; login: string }>;
  /** Lokale Passwörter (Entscheidung 0023); nur vorhanden, wenn das Plugin auth-local aktiv ist */
  credentials?: CredentialService;
  /** Auto-Merge (Entscheidung 0030): Zustand in `<dataDir>/auto-merge.json` */
  autoMerge: AutoMerge;
  /** Qualitäts-Scorecard je Projekt (Standard aus): Zustand in `<dataDir>/quality.json` */
  quality: QualityScorecard;
  /** Reiter „Änderungen“ der Aufgabenseite: Diff, Befunde, CI */
  changes: ReviewChanges;
  /** PR-Gruppen je Aufgabe (Entscheidung 0039, Baustein B): `<dataDir>/projects/<id>/pr-groups.json` */
  prGroups: PrGroupStore;
  /** Verbindungstest eines Repos (Entscheidung 0039, Baustein C): rein lesend, nie mit Zugangsdaten in der Antwort */
  checkRepo: (repo: RepoCheckInput) => Promise<RepoCheckResult>;
  /** Build-Commit dieses Servers (`QUINE_BUILD_SHA` oder `git rev-parse`), beim Start berechnet; `undefined` = unbekannt */
  buildSha: string | undefined;
  /** Hinweis auf neue Version (Vergleich mit main des Quine-Repos, höchstens alle 15 min) */
  updateCheck: UpdateCheck;
  /** Veraltete Pull Requests nachziehen (`merge.updateBranch`): Zustand in `<dataDir>/stale-branch.json` */
  staleBranch: StaleBranch;
  /** Review-Agent (Entscheidung 0022, Baustein C): Zustand in `<dataDir>/review-agent.json` */
  reviewAgent: ReviewAgent;
  /** Review-Rückmeldungen und /quine-Aufträge: Zustand in `<dataDir>/reviews.json` */
  reviewFeedback: ReviewFeedbackIntake;
  /** Offene Review-Befunde als Folge-Ticket: Zustand in `<dataDir>/review-follow-ups.json` */
  reviewFollowUps: ReviewFollowUps;
  /** Kosten je Lauf (Entscheidung 0035, Baustein A): Zustand in `<dataDir>/run-usage.json` */
  runUsage: RunUsage;
  /** Planung mit Prüfern (Entscheidung 0029, Baustein C) */
  planReviews: PlanReviews;
  /** Mehrere Planer als Varianten (Entscheidung 0036, Baustein C): Zustand in `plan-variants.json` */
  planVariants: PlanVariants;
  /** Klärung im Ticket (Entscheidung 0034, Baustein A): Zustand in `<dataDir>/clarifications.json`; `start()` macht `main.ts` */
  clarifications: Clarifications;
  /** Einstellungen der Web-UI (`<dataDir>/settings.json`, Entscheidung 0019 B) */
  settings: SettingsService;
  /** Export von Projekten, Einstellungen, Aufgaben und Benutzern (Entscheidung 0024) */
  exporter: ExportService;
  importer: ImportService;
  close(): Promise<void>;
}

/**
 * Startet den Kern: Datenordner und `.env`, Plugin-Host, Storage-Plugin
 * (Datenbank unter `<dataDir>/quine.db`) samt `migrate()`, Event-Bus und Dienste.
 * Öffnet keinen Port; das macht `main.ts`.
 */
export async function startQuine(options: QuineOptions = {}): Promise<Quine> {
  const { config, env } = loadConfig(options.env ?? process.env, options.config);
  const log = options.logger ?? consoleLogger("server", config.logLevel);
  const now = options.now ?? (() => new Date());
  const pluginLogger = options.pluginLogger ?? ((name: string) => consoleLogger(name, config.logLevel));

  const hub = new EventHub();
  /** Werte, die nie in Meldungen auftauchen dürfen; wird gefüllt, sobald die Plugins bekannt sind. */
  const secretValues: string[] = [config.workerToken, config.uiToken].filter((v): v is string => v !== undefined);
  const bus: TypedEventBus = new TypedEventBus({
    // Abonnentenfehler dürfen nie bis zum Aufrufer durchschlagen (Entscheidung 0001, Punkt 12).
    onError: (error, event) => reportError(error, `event-bus:${event.type}`, event.type === "server.error"),
  });
  function reportError(error: unknown, source: string, logOnly = false): void {
    try {
      const message = sanitizeMessage(error, secretValues);
      log.error("Fehler im Server", { source, message });
      // Ein fehlerhafter Abonnent von server.error darf keine Endlosschleife auslösen.
      if (!logOnly) bus.emit({ type: "server.error", message, source, at: now().toISOString() });
    } catch {
      // Fehlerbehandlung darf selbst nie werfen.
    }
  }
  bus.onAny((event) => hub.broadcast(event)); // zuerst, damit die UI jedes Ereignis sieht

  const pluginsStore = new PluginsConfigStore(config.pluginsFile);
  const host = new PluginHost({
    pluginsDir: config.pluginsDir,
    secrets: envSecretSource(env),
    events: bus,
    logger: pluginLogger,
    // Verzögert: Das Storage-Plugin wird zuerst geladen, erst dann gibt es einen Zugang zu den Passwörtern (Entscheidung 0023).
    credentials: () => credentialService(),
  });
  let credentials: CredentialService | undefined;
  const credentialService = (): CredentialService | undefined => {
    const loaded = host.get(config.storagePlugin)?.instance as StorageProvider | undefined;
    if (!loaded?.auth) return undefined;
    credentials ??= new CredentialService({
      storage: loaded,
      now,
      log,
      onSessionEnded: (end) => ("sessionId" in end ? hub.closeSession(end.sessionId) : hub.closeUser(end.userId)),
      ...options.credentialOptions,
    });
    return credentials;
  };

  // Die Einstellungen werden vor den Plugins gelesen: auth.oidc.* fließt in die Konfiguration von auth-oidc ein (Entscheidung 0044).
  const settings = new SettingsService(config.dataDir, log, async (id) => (await storage?.projects.get(id)) !== undefined, now, options.settingsRegistry ?? REGISTRY, new SettingsHistory({ dataDir: config.dataDir, log }));
  await settings.load();
  const entries = await loadPlugins(host, pluginsStore, config, log, (name, base) => (name === OIDC_PLUGIN ? withOidcSettings(base, settings, log, options.settingsRegistry ?? REGISTRY) : base));
  for (const entry of entries) {
    for (const name of entry.manifest?.permissions.secrets ?? []) {
      const value = env[name];
      if (value !== undefined && value !== "") secretValues.push(...maskingValuesOf(value));
    }
  }
  const storage = host.get(config.storagePlugin)?.instance as StorageProvider | undefined;
  if (!storage) throw new Error(`Storage-Plugin ${config.storagePlugin} ist nicht geladen`);
  await storage.migrate();
  log.info("Datenbank bereit", { storage: storage.id, path: config.dbPath });

  // Projektrollen und Rechte (Entscheidung 0038): geladen vor dem ersten Request, danach sind Prüfungen synchron.
  // Die einmalige Übernahme member → maintainer läuft hier, vor allem anderen und genau einmal (Merker in project-roles.json;
  // bei verlorenem Merker schützt der Stichtag MIGRATION_CUTOFF: nur davor angelegte member werden erfasst).
  const projectRoles = new ProjectRoleStore({ dataDir: config.dataDir, log, now });
  await projectRoles.load();
  const access = new Access(projectRoles);
  if (storage.auth) await migrateMemberRoles({ store: storage.auth, roles: projectRoles, now, log });
  // SSE: Zu welchem Projekt gehört ein Ereignis? Ereignisse ohne Projekt (server.error) bekommen nur Admins.
  hub.setProjectResolver(async (event) => {
    const taskProject = async (taskId: string): Promise<string | undefined> => (await storage.tasks.get(taskId))?.projectId;
    switch (event.type) {
      case "task.created":
        return event.task.projectId;
      case "task.status":
        return taskProject(event.taskId);
      case "plan.ready":
        return taskProject(event.plan.taskId);
      case "run.event":
      case "approval.requested": {
        const run = await storage.runs.get(event.runId);
        return run ? taskProject(run.taskId) : undefined;
      }
      default:
        return undefined;
    }
  });

  let closed = false;
  const uow = new UnitOfWork(storage, bus);
  const workflow = new TaskWorkflow(now);
  const scheduler = new Scheduler();
  const tickets = new TicketStore(now);
  const history = new RunHistory(config.dataDir, now, log, config.runLogMaxBytes);
  const patches = new PatchStore(config.dataDir, log, config.patchMaxBytes);
  const artifacts = new ArtifactStore(config.dataDir, log, config.artifactMaxBytes);
  const audit = new AuditLog({ dataDir: config.dataDir, log, now, secrets: () => secretValues, reportError: (error, source) => reportError(error, source) });
  const pruned = new PrunedStore({ dataDir: config.dataDir, log });
  await pruned.load();
  history.setPrunedLookup((runId) => pruned.get(runId));
  // Auth-Plugins (Entscheidung 0017): ohne eines bleibt alles wie bisher (UI-Token, QUINE_WEB_PASSWORD).
  // Aktiv ist ein auth-Plugin nur, wenn alle seine Secrets gesetzt sind (z. B. Client-ID und -Secret der OAuth App). Sonst würde
  // schon das Vorhandensein eines Plugins im Ordner plugins/ die Anmeldung einschalten und lokale Installationen ohne UI-Token aussperren.
  const isSet = (name: string): boolean => (env[name] ?? "") !== "";
  let authPlugins = host.list("auth").filter((p) => {
    // auth-local ist nur mit `enabled: true` in plugins.json aktiv (Entscheidung 0023): Es hat keine Secrets, die das sonst entscheiden.
    if (p.manifest.name === LOCAL_PLUGIN && p.config["enabled"] !== true) {
      log.info("auth-Plugin geladen, aber nicht aktiv: enabled fehlt in plugins.json", { plugin: p.manifest.name });
      return false;
    }
    // auth-oidc ohne Issuer gilt als nicht eingerichtet (Entscheidung 0044): kein Startfehler, nur nicht aktiv.
    if (p.manifest.name === OIDC_PLUGIN && (typeof p.config["issuer"] !== "string" || p.config["issuer"] === "")) {
      log.info("auth-Plugin geladen, aber nicht aktiv: Issuer fehlt (Einstellung auth.oidc.issuer)", { plugin: p.manifest.name });
      return false;
    }
    const missing = (p.manifest.permissions.secrets ?? []).filter((name) => !isSet(name));
    if (missing.length > 0) log.info("auth-Plugin geladen, aber nicht aktiv: Secrets fehlen", { plugin: p.manifest.name, fehlend: missing });
    return missing.length === 0;
  });
  for (const p of authPlugins) {
    const kind: unknown = p.instance.kind;
    if (kind !== "redirect" && kind !== "form") {
      (storage as StorageProvider & { close?: () => void }).close?.();
      throw new Error(
        `Das auth-Plugin ${p.manifest.name} meldet kein gültiges kind (erwartet "redirect" oder "form", gefunden: ${JSON.stringify(kind) ?? "nichts"}): Das Plugin muss AuthProvider.kind setzen (Plugin-SDK)`,
      );
    }
  }
  // Aussperren verhindern: Ein auth-Plugin wird erst wirksam, wenn es einen aktiven Admin gibt oder QUINE_BOOTSTRAP_ADMIN gesetzt ist.
  // Sonst bleibt QUINE_WEB_PASSWORD gültig. Ohne Storage-Unterstützung für auth bleibt es beim Fehler weiter unten.
  const authSetup: AuthSetup = { pending: [], hasAdmin: false, bootstrapAdmin: config.bootstrapAdmin !== undefined, effective: [] };
  if (storage.auth) {
    authSetup.hasAdmin = (await storage.auth.users.list({ role: "admin", disabled: false }, { limit: 1 })).length > 0;
    if (authPlugins.length > 0 && !authSetup.hasAdmin && !authSetup.bootstrapAdmin) {
      authSetup.pending = authPlugins.map((p) => p.manifest.name);
      for (const name of authSetup.pending) {
        log.warn(`${name.replace(/^@quine\/plugin-/, "")} eingeschaltet, aber noch kein Admin: QUINE_WEB_PASSWORD bleibt gültig. Zuerst den Admin anlegen (Web-UI, Plugin-Seite) oder QUINE_BOOTSTRAP_ADMIN setzen, dann neu starten`, { plugin: name });
      }
      authPlugins = [];
    }
  }
  authSetup.effective = authPlugins.map((p) => p.manifest.name);
  let auth: AuthService | undefined;
  let apiTokens: ApiTokenStore | undefined;
  let savedViews: SavedViewStore | undefined;
  let authMaintenance: Quine["authMaintenance"];
  let localCredentials: CredentialService | undefined;
  const timers: NodeJS.Timeout[] = [];
  if (authPlugins.length > 0) {
    if (!storage.auth) {
      (storage as StorageProvider & { close?: () => void }).close?.();
      throw new Error(
        `Das auth-Plugin ${authPlugins[0]?.manifest.name ?? ""} braucht ein Storage-Plugin mit auth-Unterstützung (StorageProvider.auth); ${storage.id} hat keine`,
      );
    }
    const authStore = storage.auth;
    apiTokens = new ApiTokenStore({
      dataDir: config.dataDir,
      log,
      now,
      users: async (id) => {
        const user = await authStore.users.get(id);
        return user ? { displayName: user.displayName, role: user.role, disabled: user.disabled } : undefined;
      },
      ceiling: (actor) => access.highestRole(actor),
    });
    savedViews = new SavedViewStore({ dataDir: config.dataDir, log, now });
    const tokens = apiTokens;
    auth = new AuthService({
      storage,
      store: storage.auth,
      onUserDisabled: (userId) => tokens.revokeAllOf(userId),
      plugins: authPlugins,
      config,
      now,
      onSessionEnded: (end) => ("sessionId" in end ? hub.closeSession(end.sessionId) : hub.closeUser(end.userId)),
      sanitize: (error, extra) => sanitizeMessage(error, [...secretValues, ...extra]),
    });
    const service = auth;
    if (authPlugins.some((p) => p.instance.id === LOCAL_PROVIDER)) {
      const local = credentialService();
      if (!local) {
        (storage as StorageProvider & { close?: () => void }).close?.();
        throw new Error("Das Plugin auth-local braucht ein Storage-Plugin mit auth-Unterstützung");
      }
      localCredentials = local;
      if (config.bootstrapAdmin !== undefined) {
        const created = await local.bootstrap(config.bootstrapAdmin);
        // Einmalpasswort nur auf die Konsole: nicht durch den Logger, nicht ins Log-File, nicht in Ereignisse.
        if (created) {
          const out = options.consoleOut ?? ((text: string) => void process.stdout.write(text));
          out(`\nEinmalpasswort für ${created.login}: ${created.oneTimePassword}\nEs gilt bis zur ersten Anmeldung mit Passwortwechsel und wird nirgends gespeichert; solange der Wechsel aussteht, erzeugt jeder Start ein neues.\n\n`);
          log.info("Einmalpasswort für den Bootstrap-Admin auf der Konsole ausgegeben", { login: created.login });
        }
      }
    }
    authMaintenance = {
      cleanup: async () => {
        try {
          await service.cleanup();
        } catch (error) {
          reportError(error, "auth-cleanup");
        }
      },
      sweepSockets: async () => {
        try {
          await hub.sweep((sessionId) => service.sessionActive(sessionId));
        } catch (error) {
          reportError(error, "auth-sweep");
        }
      },
    };
    void authMaintenance.cleanup(); // einmal direkt beim Start, danach stündlich
    timers.push(setInterval(() => void authMaintenance?.cleanup(), 3_600_000), setInterval(() => void authMaintenance?.sweepSockets(), 60_000));
    for (const t of timers) t.unref();
    log.info("Anmeldung über auth-Plugin aktiv: Sitzungen und Rollen gelten; QUINE_WEB_PASSWORD ist damit abgeschaltet", {
      plugins: authPlugins.map((p) => p.manifest.name),
    });
  }
  const screenshotsDef = REGISTRY.find((e) => e.key === "evidence.screenshots");
  const evidence = new EvidenceStore({
    storage,
    dataDir: config.dataDir,
    secrets: () => secretValues,
    screenshotsEnabled: (projectId) => (screenshotsDef ? settings.resolve(screenshotsDef, projectId).value === true : false),
    now,
    log,
  });
  bus.onAny((event) => {
    if (event.type === "run.event") history.append(event.runId, event.event, { seq: event.seq, at: event.at });
  });
  const scm = new ScmRegistry(host);
  // Hinweis auf neue Version: Stand einmal beim Start; im Image fehlt die .git, dort kommt er aus QUINE_BUILD_SHA
  const serverSha = buildSha(env, undefined, resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."));
  const updateCheck = new UpdateCheck({ scm: (name) => scm.get(name), repo: { repoUrl: config.quineRepoUrl, scmName: config.quineRepoScm }, deployedSha: serverSha, now, log });
  const trackers = new TrackerRegistry(host);
  // Projektwissen (Entscheidung 0033, Baustein A): Rohdaten nur bei `learning.mode` ≠ `off`; Fehler beim Schreiben stören nie
  const learningModeDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "learning.mode" && e.type === "choice");
  const learningMode = (projectId: string): LearningMode => {
    const value = learningModeDef ? settings.resolve(learningModeDef, projectId).value : "suggest";
    return value === "off" || value === "use-only" ? value : "suggest";
  };
  // Zuständigkeit aus CODEOWNERS (`owners.mode`, Standard aus); die Ticket-Logins gibt es erst weiter unten (`ticketIdentities`)
  const ownersModeDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "owners.mode" && e.type === "choice");
  let ticketIdentities: TicketIdentities | undefined;
  const owners = new Owners({
    dataDir: config.dataDir,
    mode: (projectId): OwnersMode => {
      const value = ownersModeDef ? settings.resolve(ownersModeDef, projectId).value : "off";
      return value === "info" || value === "route" ? value : "off";
    },
    identities: () => ticketIdentities,
    userName: async (userId) => (await storage.auth?.users.get(userId))?.displayName,
    getProject: (id) => storage.projects.get(id),
    plansOf: (taskId) => storage.plans.list({ taskId }),
    log,
  });
  const learningEvents = new LearningEvents({ dataDir: config.dataDir, now, log, mode: learningMode });
  const learning = new Learning({ uow, events: learningEvents, settings, scm, dataDir: config.dataDir, now, log });
  await learning.init();
  // Trefferquote der Reviews (Entscheidung 0033): misst unabhängig von `learning.mode` (bei `off` entsteht nur kein Ereignis)
  const reviewStats = new ReviewStats({ dataDir: config.dataDir, now, log, learning: learningEvents });
  const flaky = new FlakyTests({
    dataDir: config.dataDir,
    now,
    log,
    onRecord: (projectId, names) => learningEvents.record(projectId, { source: "ci", text: `Wackelnder Test (bekannter Wackler): ${names.join(", ")}` }),
  });
  const ci = new CiRepair({ uow, workflow, settings, trackers, scm, dataDir: config.dataDir, now, log, flaky, learning: learningEvents, stats: reviewStats });
  // Abgelehnte Pläne (mit Begründung) sowie abgebrochene, abgelehnte und gescheiterte Aufgaben mit Grund sind Rohdaten für den Lernlauf.
  bus.onAny((event) => {
    if (event.type !== "task.status") return;
    const ended = event.status === "cancelled" || event.status === "failed" || event.status === "rejected";
    if (event.via !== "plan-rejected" && !ended) return;
    void (async () => {
      const task = await storage.tasks.get(event.taskId);
      if (!task || isSystemTask(task)) return;
      const reason = event.reason?.trim() ?? "";
      if (event.via === "plan-rejected") {
        await learningEvents.record(task.projectId, { source: "rejection", text: `Plan abgelehnt${reason === "" ? " (ohne Begründung)" : `: ${reason}`}`, ref: { taskId: task.id } });
        return;
      }
      const checks = /Prüfung vor dem Push|checks\.(?:mode|command)/.test(reason);
      const label = event.status === "cancelled" ? "abgebrochen" : event.status === "failed" ? "gescheitert" : "abgelehnt";
      await learningEvents.record(task.projectId, { source: checks ? "ci" : "task-end", text: `${checks ? "Rote Prüfung vor dem Push; " : ""}Aufgabe ${label}${reason === "" ? " (ohne Grund)" : `: ${reason}`}`, ref: { taskId: task.id } });
    })().catch((error: unknown) => log.warn("Rohdaten für den Lernlauf konnten nicht festgehalten werden", { taskId: event.taskId, message: error instanceof Error ? error.message : String(error) }));
  });
  const review = new ReviewFeedbackIntake({ uow, trackers, dataDir: config.dataDir, now, log, ci, settings });
  const prGroups = new PrGroupStore({ dataDir: config.dataDir, log });
  const conflicts = new Conflicts({ uow, ci, settings, scm, log, groups: prGroups });
  // Ticket-Typ setzen, wenn er fehlt (`tickets.setType`, Standard aus); Typen je Aufgabe in ticket-kinds.json
  const ticketKinds = new TicketKinds({ settings, trackers, projectOf: (id) => storage.projects.get(id), audit, cache: new CapabilityCache({ log }), dataDir: config.dataDir, now, log });
  const branchNames = new BranchNames({ settings, dataDir: config.dataDir, log, kindOf: (id) => ticketKinds.kindOf(id) });
  const staleBranch = new StaleBranch({ ci, settings, dataDir: config.dataDir, log, now });
  const quality = new QualityScorecard({ store: new QualityStore({ dataDir: config.dataDir, log, now }), settings, scm, now, log, approvedPlanId: async (taskId) => (await storage.plans.list({ taskId })).filter((p) => p.approval?.decision === "approved").at(-1)?.id });
  const pullRequests = new PullRequests({ owners, uow, workflow, scm, config, log, quality, reportError: (error, source) => reportError(error, source), ci, review, conflicts, stale: staleBranch, stats: reviewStats, prGroups });
  // `decisions.record`/`decisions.path` je Projekt: gehen im claim an den Worker (Entscheidung 0021, Baustein B)
  const decisionsRecordDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "decisions.record" && e.type === "bool");
  const decisionsPathDef = REGISTRY.find((e): e is StringSettingDef => e.key === "decisions.path" && e.type === "string");
  const decisions = (projectId: string): DecisionsSettings => ({
    record: decisionsRecordDef ? settings.resolve(decisionsRecordDef, projectId).value : false,
    path: decisionsPathDef ? settings.resolve(decisionsPathDef, projectId).value : "docs/decisions",
  });
  // `agent.model.<rolle>`/`agent.effort.<rolle>`: Projekt vor global; leer = weggelassen (Entscheidung: Vorrang im Worker, QUINE_MODEL/QUINE_EFFORT danach)
  const runAgents = new RunAgentStore({ dataDir: config.dataDir, log });
  await runAgents.load();
  const runOverrides = new RunOverrideStore({ dataDir: config.dataDir, log, now });
  await runOverrides.load();
  // Agentenmodell (Entscheidung 0036, Baustein A): Übernahme beim ersten Start, danach gilt der erste aktive Agent der Rolle;
  // ein leeres Feld fällt auf die alten Einstellungen zurück (Fallback, damit nichts still verloren geht).
  const agents = new AgentStore({ dataDir: config.dataDir, log });
  const projectSkills = new ProjectSkills({ dataDir: config.dataDir, log, now });
  await agents.load();
  // Skill-Sammlung (Entscheidung 0036, Baustein D): Verwendung = Profile (global/Projekt) und laufende Läufe
  const usesCollection = (rule: string, name: string): boolean => rule.split(",").some((p) => { const r = skillRefOf(p.trim()); return r.name === name && r.source !== "repo"; });
  const skillUsage = {
    profiles: async (name: string): Promise<string[]> => {
      const out: string[] = [];
      for (const [role, d] of Object.entries(agents.getDefaults())) if (usesCollection(d.skills, name)) out.push(`global/${role}`);
      for (const p of (await storage.projects?.list?.()) ?? []) {
        for (const a of (await agents.projectAgents(p.id)) ?? []) if (a.skills !== undefined && usesCollection(a.skills, name)) out.push(`${p.id}/${a.id}`);
      }
      return out;
    },
    activeStands: async (): Promise<Set<string>> => {
      const set = new Set<string>();
      for (const run of await storage.runs.list({ status: "running" })) for (const s of runAgents.get(run.id).skills ?? []) set.add(`${s.name}@${s.stand}`);
      return set;
    },
  };
  const skillStore = new SkillStore({ dataDir: config.dataDir, log, now, usage: { profiles: skillUsage.profiles, activeStands: skillUsage.activeStands } });
  await skillStore.load();
  const skillUpdates = new SkillUpdates({ store: skillStore, fetcher: new GitFetcher({ dataDir: config.dataDir }), now });
  await migrateAgents({ store: agents, values: await settings.exportValues(), log });
  // Test-Storages ohne Projekte (Stubs) liefern keine Liste; dann bleibt der Speicher leer und es gelten die Standards
  await agents.preload(((await storage.projects?.list?.()) ?? []).map((p) => p.id));
  /** Aktive Agenten der Rolle `answerer` (Modus auto); keiner aktiv: der Standard-Agent der Rolle, wenn er an ist; sonst leer */
  const answererAgents = (projectId: string) => {
    const own = agents.effectiveCached(projectId).filter((a) => a.role === "answerer" && a.enabled);
    if (own.length > 0) return own;
    const defaults = agents.getDefaults();
    return defaults.answerer.enabled ? [defaultAgent(defaults, "answerer")] : [];
  };
  const vault = new SecretsVault({ dataDir: config.dataDir, key: env["QUINE_SECRETS_KEY"], log, now: () => now() });
  if (env["QUINE_SECRETS_KEY"]) secretValues.push(env["QUINE_SECRETS_KEY"]);
  const repos = new ReposStore({ dataDir: config.dataDir, log });
  const mcp = new McpStore({ dataDir: config.dataDir, vault, quineHosts: quineHostsOf(config.webPublicUrl, config.host), log });
  const quineHosts = quineHostsOf(config.webPublicUrl, config.host);
  if (config.smtp?.password) secretValues.push(config.smtp.password);
  const notificationStore = new NotificationStore({ dataDir: config.dataDir, vault, quineHosts, log });
  const notifications = new NotificationService({
    ownersNote: (task) => owners.noteFor(task),
    store: notificationStore,
    vault,
    getTask: (id) => storage.tasks.get(id),
    getProject: (id) => storage.projects.get(id),
    listProjects: async () => (await storage.projects?.list?.()) ?? [],
    workers: () => settings.workerReports().map((w) => ({ workerId: w.workerId, reachable: w.reachable })),
    allowedWorkers: (projectId) => settings.allowedWorkers(projectId),
    webPublicUrl: config.webPublicUrl,
    secrets: () => secretValues,
    quineHosts,
    smtp: config.smtp,
    now,
    log,
    reportError: (error, source) => reportError(error, source),
  });
  bus.onAny((event) => void notifications.handle(event));
  notifications.start();
  const mcpRuns = new McpRuns(mcp);
  const mcpTests = new McpTests({ store: mcp, now: () => now() });
  // Zugangsdaten der Agenten aus dem Tresor (Entscheidung 0048): Namen aus den Manifesten der Agent-Plugins, Standard aus
  const agentSecretsDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "agentSecrets.enabled" && e.type === "bool");
  const plainHostsDef = REGISTRY.find((e): e is StringSettingDef => e.key === "agentSecrets.allowPlainHttpHosts" && e.type === "string");
  const agentSecrets: AgentSecrets = new AgentSecrets({
    vault,
    log,
    enabled: () => (agentSecretsDef ? settings.resolve(agentSecretsDef).value : false),
    allowPlainHttpHosts: () => parseHostList(plainHostsDef ? settings.resolve(plainHostsDef).value : ""),
    declared: (plugin) =>
      entries
        .filter((e) => e.manifest?.extensionPoint === "agent")
        .map((e) => ({ plugin: (e.manifest?.name ?? "").replace(/^.*plugin-agent-/, ""), names: e.manifest?.permissions.secrets ?? [], full: e.manifest?.name ?? "" }))
        .filter((e) => plugin === undefined || e.full === plugin || e.plugin === plugin)
        .map(({ plugin: id, names }) => ({ plugin: id, names })),
    known: secretValues,
    jobLive: async (id) => {
      const job = await storage.jobs.get(id).catch(() => undefined);
      return job !== undefined && job.status === "locked" && job.lockedUntil !== undefined && Date.parse(job.lockedUntil) > now().getTime();
    },
  });
  vault.reserveNames(() => agentSecrets.declaredNames().map((d) => d.name));
  /** Skills der Sammlung, die die Regel nennt (`quine:` oder ohne Präfix und vorhanden); `all` meint nur das Repo */
  const collectionOf = (rule: string): Pick<AgentOptions, "collection"> => {
    const out: NonNullable<AgentOptions["collection"]> = [];
    for (const part of rule.split(",")) {
      const r = skillRefOf(part.trim());
      const ref = r.source === "repo" ? undefined : skillStore.ref(r.name);
      if (ref && !out.some((o) => o.name === ref.name)) out.push({ ...ref, ...(r.source === "quine" ? { forced: true as const } : {}) });
    }
    return out.length > 0 ? { collection: out } : {};
  };
  const agentOptions = (projectId: string, phase: Parameters<typeof roleForPhase>[0], kind?: RoleKind, index?: number, onlyAgentId?: string): AgentOptions => {
    const role = roleForPhase(phase, kind);
    const active = agents.effectiveCached(projectId);
    const ofRole = (r: typeof role) => active.filter((a) => a.role === r && a.enabled);
    // Prüfer und (im Variantenmodus) Planer: Nummer n des Jobs → n-ter aktiver Agent der Rolle (sonst der erste); leere Liste bei CI-Reparatur/Konfliktlöser/Lernlauf = erster Developer
    let candidates = ofRole(role);
    // Abweichung nur für diesen Lauf: genau dieser aktive Agent der Rolle (sonst leer, der Aufrufer behält den Standard)
    if (onlyAgentId !== undefined) candidates = candidates.filter((a) => a.id === onlyAgentId);
    if (candidates.length === 0 && (role === "ci-fixer" || role === "conflict-resolver" || role === "learner")) candidates = ofRole("implementer");
    // Beantworter: ohne aktiven Agenten der Standard-Agent der Rolle, sofern er an ist
    if (role === "answerer" && candidates.length === 0) candidates = answererAgents(projectId);
    const agent = role === "plan-critic" || role === "answerer" || role === "planner" ? (candidates[index ?? 0] ?? candidates[0]) : candidates[0];
    const legacyRole = legacyRoleOf(agent?.role ?? role);
    const value = (key: string): string | undefined => {
      const def = REGISTRY.find((e) => e.key === key);
      return def && (def.type === "string" || def.type === "choice") ? String(settings.resolve(def, projectId).value) : undefined;
    };
    const legacy = (prefix: string): string | undefined => (legacyRole === undefined ? undefined : value(`${prefix}.${legacyRole}`));
    const base = toAgentOptions(agent?.model || legacy("agent.model"), agent?.effort || legacy("agent.effort"));
    if (!agent) return base;
    // Alte Einstellungen bleiben Fallback: ein leerer Zusatz-Prompt bzw. Skills `all` (Standard) fallen auf `prompts.*`/`skills.*` zurück
    const legacySkills = legacy("skills");
    return {
      ...base,
      agentId: agent.id,
      role: agent.role,
      name: agent.name,
      plugin: agent.plugin,
      focus: agent.focus,
      prompt: agent.prompt || legacy("prompts") || "",
      skills: agent.skills !== "all" ? agent.skills : legacySkills || "all",
      ...collectionOf(agent.skills !== "all" ? agent.skills : legacySkills || "all"),
      invokeSkills: agent.invokeSkills,
      // Subagents nur, wenn das Plugin sie ausdrücklich kann (fail closed: unbekanntes Plugin oder fehlende Angabe = off)
      // und nur für Planer, Plan-Kritiker und Reviewer (Entscheidung 0049, Baustein E; die Umsetzung nie), Obergrenze 4
      subagents: agent.subagents === "on" && isSubagentRole(agent.role) && pluginAdmin.capabilitiesOf(agent.plugin)?.subagents === true ? "on" : "off",
      maxSubagents: clampMaxSubagents(agent.maxSubagents),
      hash: agent.hash,
      mcpServers: agent.mcpServers,
    };
  };
  const runUsage = new RunUsage({ dataDir: config.dataDir, now, log });
  const reviewAgent = new ReviewAgent({ uow, settings, scm, prGroups, dataDir: config.dataDir, now, log, learning: learningEvents, stats: reviewStats, runAgents, versions: () => ({ server: serverSha, workers: [...new Set(settings.workerReports().flatMap((w) => (w.buildSha ? [w.buildSha] : [])))] }) });
  const autoMerge = new AutoMerge({
    uow,
    ci,
    review,
    stale: staleBranch,
    reviewAgent,
    settings,
    scm,
    trackers,
    dataDir: config.dataDir,
    now,
    log,
    flaky,
    reportError: (error, source) => reportError(error, source),
    isLearningsPr: (projectId, prNumber) => learning.isLearningsPr(projectId, prNumber),
    markMerged: (taskId, prNumber, reason, mergedHead) => pullRequests.recordMerged(taskId, prNumber, reason, mergedHead),
    quality,
    onReadyToMerge: (task, project, headSha) => void notifications.readyToMerge(task, project, headSha),
    audit,
  });
  pullRequests.setAutoMerge(autoMerge);
  // PR-Gruppe angehalten (Entscheidung 0039, Baustein B): „braucht dich“ als Benachrichtigung (Ereignis „bereit zum Merge/Mensch nötig“, je Grund einmal)
  pullRequests.setGroupStopped((task, project, reason) => void notifications.readyToMerge(task, project, `gruppe-angehalten:${reason}`, reason));
  // Sicherungs-Branches quine-wip/* aufräumen (Entscheidung 0031): einmal kurz nach dem Start, dann alle 24 Stunden; nie blockierend
  const wipCleanup = new WipCleanup({ uow, settings, scm, now, log, reportError: (error, source) => reportError(error, source) });
  const runWipCleanup = (): void => void wipCleanup.run().catch((error: unknown) => reportError(error, "wip-cleanup"));
  timers.push(setTimeout(runWipCleanup, WIP_CLEANUP_DELAY_MS), setInterval(runWipCleanup, WIP_CLEANUP_INTERVAL_MS));
  // Lauf-Dateien (Verlauf, Patch, Dateieintrag) nach Frist und Obergrenze löschen: einmal kurz nach dem Start, dann alle 24 Stunden
  const runRetention = new RunRetention({
    uow,
    settings,
    dataDir: config.dataDir,
    kinds: [
      { name: "history", remove: (id) => history.deleteRun(id) },
      { name: "patch", remove: async (id) => { const had = (await patches.info(id)) !== null; await patches.delete(id); return had; } },
      { name: "agent", remove: (id) => runAgents.remove(id) },
      { name: "artifacts", remove: (id) => artifacts.delete(id) },
    ],
    pruned,
    now,
    log,
    reportError: (error, source) => reportError(error, source),
  });
  const runRunRetention = (): void => void runRetention.run().catch((error: unknown) => reportError(error, "run-retention"));
  // Audit-Log aufräumen (`audit.retentionDays`): einmal kurz nach dem Start, dann alle 24 Stunden
  const auditRetention = new AuditRetention({ audit, settings, log });
  const runAuditRetention = (): void => void auditRetention.run().catch((error: unknown) => reportError(error, "audit-retention"));
  // Nie referenzierte Nachweis-Uploads nach Schonfrist aufräumen: stündlich
  const runEvidenceSweep = (): void => void evidence.sweepAll().catch((error: unknown) => reportError(error, "evidence-sweep"));
  timers.push(setInterval(runEvidenceSweep, 3_600_000));
  timers.push(setTimeout(runAuditRetention, AUDIT_RETENTION_DELAY_MS), setInterval(runAuditRetention, AUDIT_RETENTION_INTERVAL_MS));
  timers.push(setTimeout(runRunRetention, RUN_RETENTION_DELAY_MS), setInterval(runRunRetention, RUN_RETENTION_INTERVAL_MS));
  for (const t of timers) t.unref();
  // `project.paused`: Pausierte Projekte bekommen keine neuen Jobs (Scheduler und `WorkerService.claim`); alles andere läuft weiter.
  const pausedDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "project.paused" && e.type === "bool");
  const isPaused = (projectId: string): boolean => (pausedDef ? settings.resolve(pausedDef, projectId).value : false);
  scheduler.setIsPaused(isPaused);
  // `schedule.*`: außerhalb der Betriebszeit keine neuen Jobs der gewählten Phasen (Scheduler und `WorkerService.claim`).
  scheduler.setIsClosed((projectId, kind) => isOutsideHours(settings.scheduleOf(projectId), kind, now()));
  const outsideHours = (projectId: string, kind: JobKind): { next?: Date } | undefined => {
    const config = settings.scheduleOf(projectId);
    if (!isOutsideHours(config, kind, now())) return undefined;
    const next = nextOpen(config.windows, config.timezone, now());
    return next ? { next } : {};
  };
  // Pause einzelner Aufgaben: server-eigene Datei, weil `Task`/`TaskStatus` im SDK nicht erweitert werden (inbox/2026-12-10-aufgabenpause-speicher.md)
  const taskPauses = new TaskPauseStore({ dataDir: config.dataDir, log, now });
  await taskPauses.load();
  await taskPauses.prune(async (id) => (await storage.tasks.get(id)) !== undefined);
  // Handarchivierung: ebenfalls server-eigene Datei (inbox/2026-12-10-aufgabenarchiv-speicher.md)
  const taskArchive = new TaskArchiveStore({ dataDir: config.dataDir, log, now });
  await taskArchive.load();
  await taskArchive.prune(async (id) => (await storage.tasks.get(id)) !== undefined);
  await runOverrides.prune(async (id) => (await storage.tasks.get(id)) !== undefined).catch((error: unknown) => reportError(error, "run-override"));
  // Dateien je Lauf (run-agent.json, run-usage.json) begrenzen: einmal kurz nach dem Start, dann täglich
  const runStatePruner = new RunStatePruner({
    files: [
      { name: "run-agent.json", runIds: () => runAgents.runIds(), removeRuns: (ids) => runAgents.removeRuns(ids) },
      { name: "run-usage.json", runIds: () => runUsage.runIds(), removeRuns: (ids) => runUsage.removeRuns(ids) },
    ],
    uow,
    settings,
    manual: (id) => taskArchive.get(id),
    now,
    log,
    reportError: (error, source) => reportError(error, source),
  });
  const runRunStatePrune = (): void => void runStatePruner.run().catch((error: unknown) => reportError(error, "run-state-prune"));
  timers.push(setTimeout(runRunStatePrune, RUN_STATE_PRUNE_DELAY_MS), setInterval(runRunStatePrune, RUN_STATE_PRUNE_INTERVAL_MS));
  for (const t of timers) t.unref();
  scheduler.setIsTaskPaused((id) => taskPauses.isPaused(id));
  // Globale Pause: keine neuen Jobs, weder durch den Scheduler noch durch fällige Jobs (`WorkerService.claim`); laufende laufen fertig.
  const systemPause = new SystemPauseStore({ dataDir: config.dataDir, log, now });
  await systemPause.load();
  scheduler.setIsSystemPaused(() => systemPause.isPaused());
  const workerMetrics = new WorkerMetricsStore({ dataDir: config.dataDir, log, now });
  await workerMetrics.load();
  const allowedWorkers = (projectId: string): string[] => settings.allowedWorkers(projectId);
  scheduler.setAllowedWorkers(allowedWorkers);
  // Planung mit Prüfern (Entscheidung 0029, Baustein C): Zustand in plan-review.json, Jobs der Phase plan-review
  // Große Aufgaben in Teil-Tickets zerlegen (Entscheidung 0040): Zerlegungen in task-split.json; `planning.split` je Projekt (Standard aus)
  const splitModeDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "planning.split" && e.type === "choice");
  const splitMaxDef = REGISTRY.find((e): e is IntSettingDef => e.key === "planning.split.maxChildren" && e.type === "int");
  const splitCloseDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "planning.split.closeParent" && e.type === "choice");
  const splitSummaryDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "usage.splitSummary" && e.type === "choice");
  const taskSplits = new TaskSplits({
    dataDir: config.dataDir,
    now,
    log,
    closeParent: (projectId) => (splitCloseDef ? settings.resolve(splitCloseDef, projectId).value === "on" : false),
    costSummary: (projectId) => (splitSummaryDef ? settings.resolve(splitSummaryDef, projectId).value === "on" : false),
    findTaskByExternalId: async (projectId, externalId) => (await storage.tasks.list({ projectId })).find((t) => t.source.kind === "tracker" && t.source.externalId === externalId),
    closeTask: async (taskId, reason) => {
      await uow.run(async (tx, out) => {
        await workflow.tryApply(tx, taskId, "merged", out, reason);
      });
    },
    mode: (projectId) => (splitModeDef && settings.resolve(splitModeDef, projectId).value === "suggest" ? "suggest" : "off"),
    maxChildren: (projectId) => (splitMaxDef ? settings.resolve(splitMaxDef, projectId).value : 6),
    getTask: (id) => storage.tasks.get(id),
    getProject: (id) => storage.projects.get(id),
    tracker: (name) => trackers.get(name),
    trackerProject: (project) => trackerProjectFromRepoUrl(project.repoUrl),
    audit,
    cache: new CapabilityCache({ log }),
  });
  scheduler.setSplitSource(taskSplits);
  const planReviews = new PlanReviews({ uow, settings, workflow, dataDir: config.dataDir, now, log, splits: taskSplits });
  scheduler.setPlanReviewSource(planReviews);
  // Klärung im Ticket (Entscheidung 0034): Zustand in clarifications.json; fehlt der Eintrag, geht `info-received` zurück nach triage.
  const clarifications = new Clarifications({ uow, workflow, settings, dataDir: config.dataDir, webPublicUrl: config.webPublicUrl, now, log, reportError: (error, source) => reportError(error, source), taskPausedSince: (id) => taskPauses.get(id)?.at, isProjectPaused: isPaused, answerers: (projectId) => answererAgents(projectId).map((a) => a.id) });
  workflow.setResumeFromOf((id) => clarifications.resumeFromOf(id));
  bus.on("task.status", (event) => void clarifications.onStatus(event.taskId, event.status).catch((error: unknown) => reportError(error, "clarifications")));
  scheduler.setLearnerSource(learning);
  // Analyzer (Entscheidung 0043, Baustein C): alles Standard aus; nur Modus clean-room, Start nur von Hand
  const analyzerEnabledDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "analyzer.enabled" && e.type === "bool");
  const analyzerProviderDef = REGISTRY.find((e): e is StringSettingDef => e.key === "analyzer.provider" && e.type === "string");
  const analyzerMaxDef = REGISTRY.find((e): e is IntSettingDef => e.key === "analyzer.maxProposals" && e.type === "int");
  const analyzer = new Analyzer({
    dataDir: config.dataDir,
    registry: new AnalyzerRegistry(host),
    store: new ProposalStore({ dataDir: config.dataDir, log }),
    evidence,
    storage: uow.read,
    createTask: (input, createdBy): Promise<Task> => tasks.createTask(input, createdBy),
    systemTask: (tx, project) => learning.systemTask(tx, project),
    audit,
    enabled: (projectId) => (analyzerEnabledDef ? settings.resolve(analyzerEnabledDef, projectId).value === true : false),
    provider: (projectId) => (analyzerProviderDef ? settings.resolve(analyzerProviderDef, projectId).value : ""),
    maxProposals: (projectId) => (analyzerMaxDef ? settings.resolve(analyzerMaxDef, projectId).value : 10),
    now,
    log,
  });
  scheduler.setAnalyzerSource(analyzer);
  // Automatisierungen (Entscheidung 0047, Baustein A): alles Standard aus; Zeitplan und „nach Merge auf main“, ein Befehl des Projekts in der Sandbox
  const automationsEnabledDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "automations.enabled" && e.type === "bool");
  const automationsTimeoutDef = REGISTRY.find((e): e is IntSettingDef => e.key === "automations.timeoutMinutes" && e.type === "int");
  // Tickets aus Audit-Befunden (Baustein B): Einstellungen `automations.audit.*`, Tracker des Projekts über die auditierte Hülle (`ticket.create`)
  const auditDef = <K extends SettingDef["type"]>(key: string, type: K): Extract<SettingDef, { type: K }> | undefined => REGISTRY.find((e) => e.key === key && e.type === type) as Extract<SettingDef, { type: K }> | undefined;
  const auditSetting = <K extends SettingDef["type"], V>(key: string, type: K, pick: (def: Extract<SettingDef, { type: K }>) => V, fallback: V): V => {
    const def = auditDef(key, type);
    return def ? pick(def) : fallback;
  };
  const auditCapabilities = new CapabilityCache({ log });
  const auditTickets = new AuditTickets({
    store: new FindingStore({ dataDir: config.dataDir, log }),
    log,
    target: async (projectId) => {
      const project = await storage.projects.get(projectId);
      if (!project?.trackerPlugin) return undefined;
      const provider = trackers.get(project.trackerPlugin);
      if (!provider) return undefined;
      let trackerProject: string;
      try {
        trackerProject = trackerProjectFromRepoUrl(project.repoUrl);
      } catch {
        return undefined;
      }
      const tracker = auditedTrackerExtensions(provider, { audit, projectId, actor: SYSTEM_AUDIT_ACTOR, pluginId: project.trackerPlugin, cache: auditCapabilities, allowedLabels: [project.intakeLabel], detailNote: "Automatisierung Audit" });
      return { tracker, project: trackerProject, intakeLabel: project.intakeLabel, comment: (externalId, body) => provider.comment(externalId, body) };
    },
  });
  const auditSettings = (projectId: Id): AuditTicketSettings => {
    const severity = auditSetting("automations.audit.minSeverity", "choice", (d) => settings.resolve(d, projectId).value, "high");
    const grouping = auditSetting("automations.audit.grouping", "choice", (d) => settings.resolve(d, projectId).value, "finding");
    return {
      createTickets: auditSetting("automations.audit.createTickets", "bool", (d) => settings.resolve(d, projectId).value === true, false),
      minSeverity: (SEVERITIES as readonly string[]).includes(severity) ? (severity as Severity) : "high",
      maxNewTickets: auditSetting("automations.audit.maxNewTickets", "int", (d) => settings.resolve(d, projectId).value, 5),
      grouping: grouping === "run" ? ("run" satisfies Grouping) : "finding",
      labels: parseLabelList(auditSetting("automations.audit.labels", "string", (d) => settings.resolve(d, projectId).value, "")),
      milestone: auditSetting("automations.audit.milestone", "string", (d) => settings.resolve(d, projectId).value, "").trim(),
      quineLabel: auditSetting("automations.audit.quineLabel", "bool", (d) => settings.resolve(d, projectId).value === true, false),
    };
  };
  const automations = new Automations({
    store: new AutomationStore({ dataDir: config.dataDir, log }),
    tickets: auditTickets,
    auditSettings,
    storage: uow.read,
    systemTask: (tx, project) => learning.systemTask(tx, project),
    audit,
    enabled: (projectId) => (automationsEnabledDef ? settings.resolve(automationsEnabledDef, projectId).value === true : false),
    maxTimeoutMinutes: (projectId) => (automationsTimeoutDef ? settings.resolve(automationsTimeoutDef, projectId).value : 10),
    redact: (text) => evidence.redact(text),
    now,
    log,
  });
  scheduler.setAutomationSource(automations);
  // „Nach Merge auf main“: Ein gemergter PR (auch von Hand gemergt oder beobachtet) merkt für die eingeschalteten Automatisierungen einen Wunsch.
  bus.onAny((event) => {
    if (event.type !== "task.status" || event.status !== "done" || event.via !== "merged") return;
    void (async () => {
      const task = await storage.tasks.get(event.taskId);
      if (!task || isSystemTask(task)) return;
      await automations.noteMerge(task.projectId);
    })().catch((error: unknown) => reportError(error, "automations"));
  });
  scheduler.setAnswererSource(clarifications);
  // Mehrere Planer als Varianten (Entscheidung 0036, Baustein C): ab zwei aktiven Planern je Planer ein Plan, die Prüfer bewerten alle
  const planOutcomes = new PlanOutcomes({ dataDir: config.dataDir, log });
  const planVariants = new PlanVariants({
    uow,
    workflow,
    reviews: planReviews,
    clarifications,
    planners: (projectId) => agents.effectiveCached(projectId).filter((a) => a.role === "planner" && a.enabled).map((a) => ({ id: a.id, name: a.name, focus: a.focus })),
    recordPlanFlag: (taskId, planId, value) => quality.recordPlanFlag(taskId, planId, value),
    recordPlanOutcome: (taskId, planId, outcome) => planOutcomes.record(taskId, planId, outcome),
    dataDir: config.dataDir,
    now,
    log,
  });
  scheduler.setPlanVariantsSource(planVariants);
  const previewReports = new PreviewReports({
    listRuns: (taskId) => storage.runs.list({ taskId }),
    artifacts,
    scm,
    webPublicUrl: config.webPublicUrl,
    dataDir: config.dataDir,
    vault,
    loginSecretName: (projectId) => String(settings.resolve(REGISTRY.find((e) => e.key === "preview.loginSecret") as (typeof REGISTRY)[number], projectId).value),
    agentCanSeeImages: (plugin) => pluginAdmin.capabilitiesOf(plugin)?.images === true,
    log,
  });
  // CI-Dateien (Entscheidung 0045): `ci.allowChanges` je Projekt, Standard aus; ein unbekannter Wert gilt als aus
  const ciAllowDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "ci.allowChanges" && e.type === "choice");
  const ciAllowChanges = (projectId: string): "off" | "on" => (ciAllowDef && settings.resolve(ciAllowDef, projectId).value === "on" ? "on" : "off");
  // Plan-Abgleich vor dem Push: `build.planCheck` je Projekt, Standard aus
  const planCheckDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "build.planCheck" && e.type === "choice");
  const planCheck = (projectId: string): boolean => (planCheckDef ? settings.resolve(planCheckDef, projectId).value === "on" : false);
  const ciHold = new CiHoldReports({ trackers, log });
  const checkOutcome = new CheckOutcomeReports({ trackers, log });
  const evidencePlannerDef = REGISTRY.find((e) => e.key === "evidence.planner");
  const evidencePlanner = (projectId: string): boolean => (evidencePlannerDef ? settings.resolve(evidencePlannerDef, projectId).value === true : false);
  const worker = new WorkerService({ analyzer, automations, evidence, evidencePlanner, ciAllowChanges, planCheck, ciHold, checkOutcome, planOutcomes, splits: taskSplits, owners, uow, branchNames, ticketKinds, scheduler, planReviews, planVariants, learning, clarifications, runUsage, paused: isPaused, systemPaused: () => systemPause.isPaused(), outsideHours, allowedWorkers, taskPaused: (id) => taskPauses.isPaused(id), workflow, config, pullRequests, history, patches, artifacts, preview: previewReports, quality, ci, fixes: conflicts, decisions, agentOptions, runAgents, overrides: runOverrides, projectSkills, mcp, repos, prGroups, mcpRuns, agentSecrets, review: reviewAgent, now, log });
  pullRequests.setWorker(worker);
  const ignoreLog = new DependencyIgnoreLog({ dataDir: config.dataDir, log });
  const tasks = new TaskService({ onArchived: (taskId) => quality.forgetTask(taskId), uow, workflow, worker, planReviews, splits: taskSplits, scm, trackers, log, now, ignoreLog, pauses: taskPauses, archive: taskArchive, learning: learningEvents, stats: reviewStats, runOverrides, overrideAgentRole: (projectId, agentId) => agents.effectiveCached(projectId).find((a) => a.id === agentId && a.enabled)?.role, autoTriage: options.autoTriage ?? true });
  // `deps.planEarly`: Plant das Projekt schon vor den Abhängigkeiten? Der Scheduler und die Ticket-Annahme fragen dasselbe.
  const planEarlyDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "deps.planEarly" && e.type === "bool");
  const planEarly = (projectId: string): boolean => (planEarlyDef ? settings.resolve(planEarlyDef, projectId).value : false);
  // Ticket-Logins an Benutzer binden (Entscheidung 0038, Baustein C): nur mit wirksamem auth-Plugin
  const identities = ticketIdentities = auth && storage.auth ? new TicketIdentities({ store: storage.auth, access, log, ...(options.ticketIdentityProviders ? { providers: options.ticketIdentityProviders } : {}) }) : undefined;
  // Nativer Ticket-Status (Todo … Done) je Zustandswechsel; `tickets.syncStatus` je Projekt (Standard aus), Aufruf durch die Ticket-Annahme nach dem Label-Abgleich
  const syncStatusDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "tickets.syncStatus" && e.type === "choice");
  const ticketStatusSync = new TicketStatusSync({
    getTask: (id) => storage.tasks.get(id),
    getProject: (id) => storage.projects.get(id),
    enabled: (projectId) => (syncStatusDef ? settings.resolve(syncStatusDef, projectId).value === "on" : false),
    trackers,
    audit,
    cache: new CapabilityCache({ log }),
    isSuperseded: async (task) => {
      if (task.source.externalId === undefined) return false;
      const latest = latestTaskFor(await storage.tasks.list({ projectId: task.projectId }), task.source.externalId);
      return latest !== undefined && latest.id !== task.id;
    },
    log,
  });
  const intake = new Intake({ splits: taskSplits, owners, repos, prGroups, settings, audit, afterStatus: (id, status) => ticketStatusSync.handle(id, status), ...(identities ? { identities } : {}), uow, tasks, workflow, planReviews, clarifications, cancelTask: (id, reason) => tasks.cancelTask(id, reason), trackers, bus, config, log, now, planEarly, ignoreLog, pauses: taskPauses, stats: reviewStats, reportError: (error, source) => reportError(error, source) });
  // Kosten-Zusammenfassung am Ende einer Aufgabe (Entscheidung 0035, Baustein B); `usage.ticketSummary` je Projekt
  const ticketSummaryDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "usage.ticketSummary" && e.type === "choice");
  const usageSummary = new UsageSummary({
    getTask: (id) => storage.tasks.get(id),
    listRuns: (taskId) => storage.runs.list({ taskId }),
    entries: (taskId) => runUsage.list({ taskIds: [taskId] }),
    splitEnabled: (projectId) => (splitSummaryDef ? settings.resolve(splitSummaryDef, projectId).value === "on" : false),
    splitParts: (taskId) => taskSplits.partsOf(taskId),
    enabled: (projectId) => (ticketSummaryDef ? settings.resolve(ticketSummaryDef, projectId).value !== "off" : true),
    postComment: (id, key, body) => intake.postComment(id, key, body),
    log,
  });
  bus.onAny((event) => void usageSummary.handle(event));
  taskSplits.setPostCosts((id) => usageSummary.post(id));
  // Eltern-Ticket nach der Zerlegung schließen (Entscheidung 0040, Baustein C): jede Statusänderung einer Teil-Aufgabe gleicht ab
  bus.onAny((event) => {
    if (event.type === "task.status") void taskSplits.onTaskStatus(event.taskId);
  });
  // Offene Review-Befunde nach dem Merge als Folge-Ticket (`review.followUps`)
  const followUpsDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "review.followUps" && e.type === "choice");
  const trackerCapabilities = new CapabilityCache({ log });
  const reviewFollowUps = new ReviewFollowUps({
    dataDir: config.dataDir,
    now,
    log,
    webPublicUrl: config.webPublicUrl,
    getTask: (id) => storage.tasks.get(id),
    getProject: (id) => storage.projects.get(id),
    listRuns: (taskId) => storage.runs.list({ taskId }),
    latestReview: (taskId) => reviewAgent.latestFor(taskId),
    mode: (projectId) => {
      const value = followUpsDef ? settings.resolve(followUpsDef, projectId).value : "off";
      return value === "suggest" || value === "create" ? value : "off";
    },
    postComment: (id, key, body) => intake.postComment(id, key, body),
    tracker: (name) => trackers.get(name),
    audit,
    cache: trackerCapabilities,
    trackerProject: (project) => trackerProjectFromRepoUrl(project.repoUrl),
  });
  bus.onAny((event) => void reviewFollowUps.handle(event));
  // Aufgaben aus dem Chat (Entscheidung 0042, Baustein A): Standard aus (`chat.enabled` je Projekt)
  const boolOf = (key: string): BoolSettingDef | undefined => REGISTRY.find((e): e is BoolSettingDef => e.key === key && e.type === "bool");
  const chatEnabledDef = boolOf("chat.enabled");
  const chatDmDef = boolOf("chat.directMessages");
  const chatChannelsDef = REGISTRY.find((e): e is StringSettingDef => e.key === "chat.channels" && e.type === "string");
  const chatEventsDef = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "chat.events" && e.type === "choice");
  const chatAccounts = new ChatAccounts({ store: storage.auth, access, now, log });
  const chat = new ChatService({
    log,
    now,
    reportError: (error, source) => reportError(error, source),
    webPublicUrl: config.webPublicUrl,
    store: new ChatStore({ dataDir: config.dataDir, log }),
    accounts: chatAccounts,
    providers: () => host.list("trigger").flatMap((p) => {
      const ext = chatExtensions(p.instance);
      return ext ? [{ service: ext.service, ext }] : [];
    }),
    settings: {
      enabled: (id) => (chatEnabledDef ? settings.resolve(chatEnabledDef, id).value : false),
      channels: (id) => (chatChannelsDef ? parseChatChannels(settings.resolve(chatChannelsDef, id).value) : []),
      directMessages: (id) => (chatDmDef ? settings.resolve(chatDmDef, id).value : false),
      events: (id): ChatEventsMode => {
        const value = chatEventsDef ? settings.resolve(chatEventsDef, id).value : "all";
        return value === "off" || value === "needs-you" ? value : "all";
      },
    },
    listProjects: () => storage.projects.list(),
    getProject: (id) => storage.projects.get(id),
    getTask: (id) => storage.tasks.get(id),
    listPlans: (taskId) => storage.plans.list({ taskId }),
    clarificationView: (task) => clarifications.view(task),
    uow,
    tasks,
    clarifications,
    audit,
    tracker: (project) => {
      if (project.trackerPlugin === undefined) return undefined;
      const provider = trackers.get(project.trackerPlugin);
      if (!provider) return undefined;
      try {
        return { provider, pluginId: project.trackerPlugin, project: trackerProjectFromRepoUrl(project.repoUrl) };
      } catch {
        return undefined;
      }
    },
    cache: trackerCapabilities,
  });
  bus.onAny((event) => void chat.handleEvent(event));
  clarifications.bindTicket({ comment: (id, key, body) => intake.postComment(id, key, body), pull: (id) => intake.pullAnswersFor(id) });
  // Bekannte Secrets für die Prüfung des Exports: Secrets der Plugins laut Manifest, Worker-Token, UI-Token, Passwort der Web-UI.
  const known: KnownSecret[] = [];
  for (const entry of entries) {
    for (const name of entry.manifest?.permissions.secrets ?? []) known.push({ name, value: env[name] ?? "" });
  }
  known.push(
    { name: "QUINE_WORKER_TOKEN", value: config.workerToken ?? "" },
    { name: "QUINE_SECRETS_KEY", value: env["QUINE_SECRETS_KEY"] ?? "" },
    { name: "QUINE_UI_TOKEN", value: config.uiToken ?? "" },
    { name: "QUINE_WEB_PASSWORD", value: env["QUINE_WEB_PASSWORD"] ?? "" },
  );
  const pluginCheckDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "pluginConnectionTest.enabled" && e.type === "bool");
  const pluginAdmin = new PluginAdmin(
    entries,
    pluginsStore,
    host,
    (name) => {
      const value = env[name];
      return value !== undefined && value !== "";
    },
    authSetup,
    {
      enabled: () => (pluginCheckDef ? settings.resolve(pluginCheckDef).value : false),
      deps: {
        secret: (name) => env[name],
        knownSecrets: () => secretValues,
        log,
        ...(options.pluginCheckFetch ? { fetch: options.pluginCheckFetch } : {}),
        ...(options.pluginCheckTimeoutMs ? { timeoutMs: options.pluginCheckTimeoutMs } : {}),
      },
    },
  );
  const exporter = new ExportService({
    storage,
    settings,
    agents,
    mcp,
    repos,
    notifications: notificationStore,
    skills: skillStore,
    plugins: pluginAdmin,
    history,
    patches,
    intake,
    ci,
    ignoreLog,
    review,
    reviewAgent,
    runUsage,
    clarifications,
    auth,
    dataDir: config.dataDir,
    log,
    now,
    secrets: async () => [...known, ...(await agentSecrets.vaultKnown())],
    quineVersion: readQuineVersion(),
  });
  await exporter.cleanup(); // Reste eines Absturzes
  const importer = new ImportService({
    storage,
    settings,
    agents,
    mcp,
    repos,
    notifications: notificationStore,
    skills: skillStore,
    plugins: pluginAdmin,
    history,
    patches,
    intake,
    ci,
    ignoreLog,
    review,
    reviewAgent,
    runUsage,
    clarifications,
    auth,
    hasPlugin: (name) => host.get(name) !== undefined,
    dataDir: config.dataDir,
    log,
    now,
  });
  await importer.cleanup(); // verwaiste Uploads eines früheren Laufs
  review.setTasks(tasks);
  conflicts.setTasks(tasks);
  conflicts.setReview(reviewAgent);
  staleBranch.setReview(reviewAgent);
  staleBranch.setOrders(review);
  reviewAgent.setTasks(tasks);
  reviewAgent.setFixes(ci);
  ci.setReview(reviewAgent);
  review.setOnOrder((taskId) => reviewAgent.resetGate(taskId));
  tasks.setReviewAgent(reviewAgent);
  tasks.setProjectDefaults(options.seedProjectDefaults === false ? undefined : settings);
  scheduler.setReviewSource(reviewAgent);
  // Verlässt eine Aufgabe `in-review`, werden offene Läufe des Review-Agenten abgebrochen.
  workflow.setOnLeaveInReview((tx, taskId) => worker.cancelReviewRuns(tx, taskId));
  scheduler.setExternalBlocker((taskId, context) => intake.isExternallyBlocked(taskId, context));
  scheduler.setDependencySatisfied((taskId, dependencyId) => intake.isDependencyClosedCompleted(taskId, dependencyId));
  scheduler.setPlanEarly(planEarly);
  // Nacharbeit an offenen PRs (anstehender Fix, Review) geht vor Planung und neuem Build; `scheduler.reserveForPrWork` hält Plätze dafür frei
  const reserveDef = REGISTRY.find((e): e is IntSettingDef => e.key === "scheduler.reserveForPrWork" && e.type === "int");
  scheduler.setPrWork(async (taskId) => (await ci.pendingFor(taskId)) !== undefined);
  scheduler.setReserve(
    (workerId) => {
      // Nur eine frische Meldung zählt: eine ältere zeigt Kapazität/Belegung von früher und würde einen Worker aussperren, der Platz hat
      const report = workerId === undefined ? undefined : settings.workerReports().find((w) => w.workerId === workerId && w.reachable && now().getTime() - Date.parse(w.reportedAt) < RESERVE_REPORT_FRESH_MS);
      return report ? { capacity: report.effective["worker.concurrency"].value, busy: report.jobs.length } : undefined;
    },
    (projectId) => (reserveDef ? settings.resolve(reserveDef, projectId).value : 0),
  );
  // Nach einem Neustart: Prüfrunden nachholen, die vollständig bewertet, aber nicht entschieden sind
  void planReviews.recover().catch((error: unknown) => reportError(error, "plan-review"));
  void planVariants.recover().catch((error: unknown) => reportError(error, "plan-variants"));
  // Freigegebene Zerlegungen, deren Teil-Tickets noch nicht (vollständig) angelegt sind, weiter anlegen
  taskSplits.setPostComment((id, key, body) => intake.postComment(id, key, body));
  void taskSplits.resume().catch((error: unknown) => reportError(error, "task-split"));
  // Vorübergehende Tracker-Fehler: unvollständige Zerlegungen regelmäßig nachholen, nicht nur beim Start
  const splitRetry = setInterval(() => void taskSplits.resume().catch((error: unknown) => reportError(error, "task-split")), 300_000);
  splitRetry.unref();

  return {
    config,
    log,
    bus,
    hub,
    reportError: (error, source) => reportError(error, source),
    host,
    storage,
    plugins: pluginAdmin,
    uow,
    workflow,
    scheduler,
    worker,
    tasks,
    pullRequests,
    conflicts,
    ci,
    flaky,
    learningEvents,
    reviewStats,
    learning,
    analyzer,
    automations,
    ignoreLog,
    taskPauses,
    systemPause,
    workerMetrics,
    taskArchive,
    ticketKinds,
    now,
    runAgents,
    runOverrides,
    agents,
    vault,
    mcp,
    repos,
    notificationStore,
    notifications,
    chat,
    chatAccounts,
    owners,
    taskSplits,
    planOutcomes,
    mcpRuns,
    mcpTests,
    agentSecrets,
    projectSkills,
    skillStore,
    skillUpdates,
    skillUsage,
    intake,
    clarifications,
    tickets,
    history,
    pruned,
    runRetention,
    audit,
    patches,
    artifacts,
    evidence,
    reviewAgent,
    reviewFeedback: review,
    reviewFollowUps,
    runUsage,
    planReviews,
    planVariants,
    autoMerge,
    prGroups,
    checkRepo: (repo) => checkRepoConnection({ scmFor: (name) => scm.get(name), checkRepo: (plugin, url) => scm.checkRepo(plugin, url), ...(options.repoCheckGit ? { git: options.repoCheckGit } : {}), ...(options.repoCheckTimeoutMs ? { timeoutMs: options.repoCheckTimeoutMs } : {}) }, repo),
    quality,
    changes: new ReviewChanges({ storage: uow.read, scm, reviewAgent, patches, autoMerge, group: (task) => prGroups.refs(task), mergedRepos: async (task) => new Set((await prGroups.get(task))?.merged.map((m) => m.repoId) ?? []), mergeHooks: pullRequests.groupHooks(), log }),
    staleBranch,
    buildSha: serverSha,
    updateCheck,
    ...(auth ? { auth } : {}),
    ...(apiTokens ? { apiTokens } : {}),
    ...(savedViews ? { savedViews } : {}),
    projectRoles,
    access,
    secrets: () => secretValues,
    ...(localCredentials ? { credentials: localCredentials } : {}),
    authSetup,
    firstAdmin: async (login, password) => {
      const service = credentialService();
      if (!service) throw new ApiError(404, "local_unavailable", "Das Storage-Plugin hat keine auth-Unterstützung");
      if (authSetup.effective.length > 0) throw new ApiError(409, "auth_active", "Ein auth-Plugin ist schon wirksam");
      const user = await service.createFirstAdmin(login, password);
      authSetup.hasAdmin = true;
      return user;
    },
    ...(authMaintenance ? { authMaintenance } : {}),
    settings,
    exporter,
    importer,
    async close() {
      if (closed) return;
      closed = true;
      for (const t of timers) clearInterval(t);
      notifications.close();
      chat.stop();
      await importer.stop();
      await pullRequests.stop();
      clarifications.stop();
      await intake.stop();
      await history.flush();
      await branchNames.flush();
      await ticketKinds.flush();
      const closable = storage as StorageProvider & { close?: () => void };
      closable.close?.();
    },
  };
}

/** Lädt das Storage-Plugin zuerst (ohne es geht nichts), danach die übrigen; deren Fehler bleiben in der Liste. */
async function loadPlugins(
  host: PluginHost,
  store: PluginsConfigStore,
  config: ServerConfig,
  log: Logger,
  /** Ergänzt die Konfiguration aus plugins.json (z. B. um Einstellungen der Web-UI) */
  withSettings: (name: string, base: Record<string, unknown>) => Record<string, unknown> = (_name, base) => base,
): Promise<PluginEntry[]> {
  const { plugins, failures } = await host.discover();
  const entries: PluginEntry[] = failures.map((f) => ({
    dir: f.dir.split(/[\\/]/).pop() ?? f.dir,
    status: "failed",
    error: { code: f.error.code, message: f.error.message },
  }));

  const known = new Set(plugins.map((p) => p.manifest.name));
  for (const name of Object.keys(store.all())) {
    if (!known.has(name)) log.warn("plugins.json enthält ein unbekanntes Plugin", { plugin: name });
  }

  const ordered: DiscoveredPlugin[] = [
    ...plugins.filter((p) => p.manifest.name === config.storagePlugin),
    ...plugins.filter((p) => p.manifest.name !== config.storagePlugin),
  ];
  for (const plugin of ordered) {
    const { name, extensionPoint } = plugin.manifest;
    const dir = plugin.dir.split(/[\\/]/).pop() ?? plugin.dir;
    const isStorage = name === config.storagePlugin;
    if (extensionPoint === "storage" && !isStorage) {
      entries.push({ dir, manifest: plugin.manifest, status: "skipped" });
      continue;
    }
    // Den Pfad der Datenbank bestimmt der Server, nicht plugins.json.
    const pluginConfig = isStorage ? { ...store.get(name), path: config.dbPath } : withSettings(name, store.get(name) ?? {});
    try {
      await host.load(plugin, pluginConfig);
      entries.push({ dir, manifest: plugin.manifest, status: "loaded" });
    } catch (error) {
      if (isStorage) {
        throw new Error(`Storage-Plugin ${name} konnte nicht geladen werden: ${describeError(error)}`, {
          cause: error,
        });
      }
      const code = (error as { code?: unknown }).code;
      entries.push({
        dir,
        manifest: plugin.manifest,
        status: "failed",
        error: { code: typeof code === "string" ? code : "plugin_load_failed", message: describeError(error) },
      });
      log.warn("Plugin konnte nicht geladen werden", { plugin: name });
    }
  }
  if (!host.get(config.storagePlugin)) {
    throw new Error(`Storage-Plugin ${config.storagePlugin} nicht gefunden in ${config.pluginsDir}`);
  }
  return entries;
}

/** Meldung samt Ursachen („Plugin: Fabrik fehlgeschlagen: Absicht“), damit die UI den eigentlichen Grund sieht. */
function describeError(error: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = error; e !== undefined && parts.length < 5; e = e instanceof Error ? e.cause : undefined) {
    const message = e instanceof Error ? e.message : String(e);
    if (!parts.some((p) => p.includes(message))) parts.push(message);
  }
  return parts.join(": ");
}

/** Erste Zeile, Secrets geschwärzt, auf 300 Zeichen gekürzt: nie ein Stacktrace, nie ein Token. */
export function sanitizeMessage(error: unknown, secrets: readonly string[]): string {
  let text = error instanceof Error ? error.message : String(error);
  text = text.split(/\r?\n/, 1)[0] ?? "";
  for (const secret of secrets) {
    if (secret.length >= 4) text = text.split(secret).join("***");
  }
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}
