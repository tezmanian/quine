import type { AgentAdapter, AgentEvent, AgentTask, Logger, SandboxProvider, ScmProvider, Workspace } from "@quine/plugin-sdk";
import { AgentCredentials, returnRefreshed, type AgentCredentialsView, type ReturnOptions } from "./agent-secrets.js";
import { describeAgent, describeAgentOptions, effectiveAgentOptions, subagentLimit } from "./agent-options.js";
import { resetAgentDefs } from "./agent-defs-reset.js";
import { DESTROY_RETRY_MS, destroyWithRetry, type SandboxRegistry } from "./janitor.js";
import { HttpError, isTransient, type RepoPush, type ActiveRuleInfo, type ClaimResponse, type ClaimResult, type CompleteResult, type RunningJobInfo, type ReviewFollowUp, type ServerApi } from "./api.js";
import type { WorkerConfig } from "./config.js";
import { MAX_CHANGED_FILES, SAFE_GIT, changedFiles, parsePorcelainZ } from "./git-status.js";
import { createPatch, type GitBufferRunner } from "./patch.js";
import { DEFAULT_ARTIFACT_MAX_BYTES, MAX_ARTIFACT_FILES, collectArtifacts } from "./artifacts.js";
import { isPng, PREVIEW_MANIFEST, changedForPreview, resolveRoutes, runPreview, type PreviewSettings } from "./preview.js";
import { Heartbeat, estimateLockMs } from "./heartbeat.js";
import { lastLines, runChecks, type ChecksRun } from "./checks.js";
import { runScorecard, type Measure, type QualitySettings } from "./scorecard.js";
import { runSetup } from "./setup.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkUnits, isMultiRepo, repoPath, reposToPrepare, setupUnits, supportsMultiRepoMounts, type CheckUnit, type RepoInfo } from "./workspace-repos.js";
import { AGENTS_DIR, COLLECTION_MAX_BYTES, COLLECTION_MAX_FILES, agentNamesFromLsTree, mergeRepoNames, safeSkillPath, skillFilesFromLsTree } from "./skills.js";
import { runGitBuffer } from "./git-buffer.js";
import { runReviewTests, reviewTestNote, withTestNote, type ReviewTestRun } from "./review-tests.js";
import { DEFAULT_CHECKS, DEFAULT_PROMPTS, DEFAULT_REVIEW_TESTS, DEFAULT_SETUP, DEFAULT_SKILLS, DEFAULT_SKILL_INVOKE, DEFAULT_SKILL_RULE, SKILL_NAME, parseSkillRule, type ChecksSettings, type PromptSettings, type ReviewTestSettings, type SetupPhase, type SetupSettings, type SkillInvokeSettings, type SkillRule, type SkillSettings } from "./settings.js";
import { COLLECTION_REF, DEFAULT_SKILLS_PATHS, SKILLS_REF, planSources, resolveSkills, skillSources, verifyDownload, writeCollectionRef, type VerifiedSkill } from "./skills.js";
import { detectE2e } from "./e2e.js";
import { MAX_CODEOWNERS_BYTES, parseCodeowners, summarizeRules } from "@quine/core";
import { LEARNINGS_PATH, MAX_LEARNINGS_BYTES, parseLearnings, type LearningRule } from "./learnings.js";
import { proposeLearnings } from "./learnings-push.js";
import { ANALYSIS_FILE, ANSWERS_FILE, LEARNINGS_RESULT_FILE, MAX_ANALYSIS_BYTES, analyzerPrompt, MAX_ANSWERS_BYTES, answererPrompt, learnerPrompt, planCheckGapsPrompt, planCheckInstruction, MAX_CHECKED_NOTE, MAX_REPO_PROMPT_BYTES, NEEDS_PLAN_FILE, PLAN_FILE, PLAN_REVIEW_FILE, PROMPTS_DIR, QUESTIONS_FILE, REVIEW_FILE, checklistProblem, checksFixPrompt, ciFilesNote, conflictPrompt, criticAssignment, neutralizeData, planReviewReport, planReviewSchema, planSchema, promptFor, reviewReport, reviewSchema, repoPromptPath, unknownChecklistKeys, type PlanResult, type PromptRole, type ReviewPlanCheckInfo, type ReviewPreviewInfo, type RoleParts, type SetupState } from "./prompts.js";
import { finishMerge, startMerge, type MergeEnv, type MergeStart } from "./merge.js";
import { mergeCiHolds, type CiHold } from "./ci-files.js";
import { MAX_PLAN_CHECK_BYTES, PLAN_CHECK_FILE, gapTextDe, normalizePlanPath, parsePlanCheck, planCheckItems, type PlanCheckItem, type PlanCheckReport } from "./plan-check.js";
import { parseChangedLines, type ChangedLines } from "./changed-lines.js";
import { PushError, PushRejectedError, SAFE_GIT_ARGS, assertCloneConfig, baseGitEnv, commitAndPush, runGit, scrubSecrets, type GitRunner } from "./push.js";
import { runAutomationCommand, type AutomationRaw } from "./automation.js";
import { ANALYZER_SERVER_ID, allowlistWithSkipped, analyzerAgentServer, describeServers, describeSkipped, isNonPublicHost, secretsOfServers, toAgentServers, type ResolvedMcpServer } from "./mcp-run.js";
import { SECRET_PATTERNS, authSecrets, mergeSecrets, type NamedSecret, type SecretPatternMode } from "./secrets.js";
import { EventSender, type CancelReason } from "./sender.js";
import { GitQueue, Snapshotter } from "./snapshot.js";

/** Wie ein Job für den Worker ausgegangen ist (für Logs und Tests). */
export type JobOutcome =
  | { kind: "completed" }
  /** Fehlgeschlagen und dem Server gemeldet (`retry`: Der Server stellt den Job für einen neuen Versuch ein) */
  | { kind: "failed"; error: string; retry: boolean | undefined }
  /** `usage.limitHit`: Der Server hat den Job schon geschlossen und neu eingereiht; der Worker meldet nichts mehr */
  | { kind: "limit" }
  /** Der Server hat den Lauf abgebrochen oder die Sperre ist verloren: nichts wird gemeldet, nur aufgeräumt */
  | { kind: "cancelled"; reason: CancelReason }
  /** Das Ergebnis ließ sich nicht melden (Server nicht erreichbar); die Sperre läuft aus und der Job wird neu vergeben */
  | { kind: "unreported"; error: string | undefined };

/** Nach der Messung der Merge-Basis stand der Klon nicht mehr auf dem Kopf; der Lauf muss scheitern, statt einen falschen Stand zu pushen */
class BaselineRestoreError extends Error {
  constructor() {
    super("Scorecard: Der Kopf konnte nach der Messung der Basis nicht wiederhergestellt werden");
  }
}

export interface JobDeps {
  api: Pick<ServerApi, "events" | "heartbeat" | "complete" | "fail" | "patch"> & Partial<Pick<ServerApi, "reportSkills" | "returnAgentSecret" | "mcpServers" | "fetchSkill" | "artifacts" | "previewLogin" | "previewImages" | "scorecard">>;
  agent: AgentAdapter;
  sandbox: SandboxProvider;
  config: Pick<WorkerConfig, "eventRetries" | "eventRetryDelayMs" | "heartbeatMs" | "model" | "effort" | "gitAuthorName" | "gitAuthorEmail" | "patchMaxBytes"> & Partial<Pick<WorkerConfig, "artifactMaxBytes">>;
  /** SCM-Plugin des Projekts: Klon-URL und Zugangsdaten für den Push */
  scm: ScmProvider;
  /** Name des geladenen SCM-Plugins; das Projekt muss dasselbe nennen */
  scmName: string;
  /**
   * Secrets, die der Worker kennt (Plugins laut Manifest, Worker-Token; ohne `gitAuth`, das gilt je Job). Treffer in Commit, Push
   * und Patch verhindern ihn. Siehe `buildKnownSecrets`.
   */
  knownSecrets?: readonly NamedSecret[];
  /** Namen aus `permissions.secrets` des Agent-Plugins dieses Jobs: nur diese Namen aus `claim.agentSecrets` gehen an den Agent (Entscheidung 0048) */
  agentSecretNames?: readonly string[];
  /** Wiederholungen der Rückgabe erneuerter Agent-Zugangsdaten (Tests: ohne Wartezeit) */
  agentSecretReturn?: ReturnOptions;
  /** Austauschbar für Tests */
  git?: GitRunner;
  /** Austauschbar für Tests (Byte-genaue Ausgabe: Diffs von Patch und Sicherung) */
  gitBuffer?: GitBufferRunner;
  /** Hosts, die die Sandbox erreichen darf: `permissionsOf(agent-plugin).network` plus Zusatz des Betreibers */
  networkAllow: readonly string[];
  log: Logger;
  /** Sandboxes dieses Workers (Janitor und Wiederholung von `destroy`); ohne Angabe nur der einfache Ablauf */
  sandboxes?: SandboxRegistry;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Aktuelles Zeitlimit eines Agent-Laufs in ms (`agent.timeoutMs`). Es wird beim Start des Agents gelesen und gilt für diesen
   * Lauf; spätere Änderungen wirken ab dem nächsten Lauf. Ohne Angabe gibt es kein Zeitlimit des Workers.
   */
  timeoutMs?: () => number;
  /**
   * Aktueller Abstand der Zwischensicherung in ms für das Projekt des Jobs (`snapshot.intervalMs`, 0 = aus). Der Timer liest
   * ihn bei jedem Durchlauf neu. Ohne Angabe wird nicht zeitgesteuert gesichert.
   */
  snapshotIntervalMs?: () => number;
  /** `secrets.patterns` des Projekts (ohne: `block`) */
  patternMode?: () => SecretPatternMode;
  /** `checks.*` des Projekts (ohne: Standard `agent`, keine Prüfung durch den Worker); wird beim Start des Jobs gelesen */
  checks?: () => ChecksSettings;
  /** `sandbox.setup*` des Projekts (ohne: Standard, keine Vorbereitung); wird beim Start des Jobs gelesen */
  setup?: () => SetupSettings;
  /** `review.runTests` u. a. des Projekts (ohne: Standard `off`, Review ohne Testlauf); wird beim Start des Jobs gelesen */
  reviewTests?: () => ReviewTestSettings;
  /** `prompts.*` des Projekts (ohne: leer); wird beim Start des Jobs gelesen */
  prompts?: () => PromptSettings;
  /** `skills.*` des Projekts (ohne: `all`); wird beim Start des Jobs gelesen */
  skills?: () => SkillSettings;
  /** `skills.<rolle>.invoke` des Projekts (ohne: keine); wird beim Start des Jobs gelesen */
  skillInvoke?: () => SkillInvokeSettings;
  /** `skills.paths` des Projekts (Ordner im Standard-Branch); fehlt: Standard */
  skillPaths?: () => string[];
  /** `artifacts.paths` des Projekts (nur build); ohne Angabe oder ohne Muster wird nichts gesammelt */
  artifactGlobs?: () => { globs: string[]; error?: string };
  /** `preview.*` des Projekts (nur build); ohne Angabe: aus; wird beim Speichern der Artefakte gelesen */
  preview?: () => PreviewSettings;
  /** `quality.*` des Projekts (nur build); ohne Angabe oder aus läuft keine Scorecard */
  quality?: () => QualitySettings;
  /** Ordner für die Host-Klone weiterer Repos (Entscheidung 0039), Standard: Temp-Ordner. Muss unter `writableMountRoots` des Sandbox-Plugins liegen. */
  extraReposDir?: string;
}

type DoneEvent = Extract<AgentEvent, { type: "done" }>;

/** Präfix der Zeilen im Live-Log, die das Ergebnis der Prüfung vor dem Push zeigen (die Web-UI erkennt es) */
export const CHECKS_PREFIX = "Prüfung vor dem Push:";
/** Präfix der Zeilen im Live-Log zur Vorbereitung der Sandbox (`sandbox.setupCommand`) */
/** Präfix der Zeilen im Live-Log zu den Projektteilen der Prompts */
export const PROMPTS_PREFIX = "Prompts:";
/** Präfix der Zeilen im Live-Log zu den Skills aus dem Repo */
export const SKILLS_PREFIX = "Skills:";

export const SETUP_PREFIX = "Vorbereitung:";

const formatDuration = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

/** Name des Arbeits-Branches einer Aufgabe: derselbe für Planung, Umsetzung und (später) den Push. */
/** Beim Beenden des Workers darf die Sicherung des Patches höchstens so lange dauern (Freigabe zu Entscheidung 0019). */
export const SHUTDOWN_PATCH_MS = 30_000;

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;

const GIT_IDENTITY_KEYS = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;

/**
 * Workspace für build/fix-Agenten (Entscheidung 0026): `spawn` ergänzt genau `GIT_AUTHOR_*`/`GIT_COMMITTER_*` aus `QUINE_GIT_AUTHOR_*`,
 * damit Commits des Agents dieselbe Identität haben. Keine Zugangsdaten, keine weiteren Variablen; diese vier haben Vorrang.
 */
export function withGitIdentity<W extends Workspace>(ws: W, config: Pick<WorkerConfig, "gitAuthorName" | "gitAuthorEmail">): W {
  const identity: Record<(typeof GIT_IDENTITY_KEYS)[number], string> = {
    GIT_AUTHOR_NAME: config.gitAuthorName,
    GIT_AUTHOR_EMAIL: config.gitAuthorEmail,
    GIT_COMMITTER_NAME: config.gitAuthorName,
    GIT_COMMITTER_EMAIL: config.gitAuthorEmail,
  };
  const wrapped: Workspace = {
    path: ws.path,
    branch: ws.branch,
    ...(ws.hostPath === undefined ? {} : { hostPath: ws.hostPath }),
    exec: (cmd, opts) => ws.exec(cmd, opts),
    spawn: (cmd, opts) => ws.spawn(cmd, { ...opts, env: { ...opts?.env, ...identity } }),
  };
  return { ...ws, ...wrapped };
}

export const branchFor = (taskId: string): string => `quine/${taskId}`;

/** Branch der Aufgabe: vom Server im claim genannt (`scm.branchTemplate`), bei älteren Servern `quine/<task-id>` */
export const branchOfClaim = (claim: { branch?: string | undefined; task: { id: string } }): string => (claim.branch !== undefined && claim.branch !== "" ? claim.branch : branchFor(claim.task.id));

const firstLine = (text: string, max = 500): string => {
  const line = (text.split(/\r?\n/, 1)[0] ?? "").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
/** Meldung von `commitAndPush`, wenn ein Repo nichts zu pushen hat (bei mehreren Repos: Repo entfällt) */
const NO_FILES_CHANGED = "Der Build hat keine Dateien geändert";

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Ein Job vom Abholen bis zum Aufräumen:
 * Sandbox erstellen → Agent starten → Ereignisse sofort an den Server streamen (mit Job-ID und Sperr-Token, die
 * zugleich die Sperre verlängern) → Ergebnis melden (`complete`/`fail`) → Sandbox entfernen, **auch bei Fehlern**.
 *
 * - Antwortet der Server auf Ereignisse oder Herzschlag mit `cancel: true`, 409 oder 404: `adapter.cancel(runId)`,
 *   nichts mehr melden, aufräumen.
 * - `usage` mit `limitHit` geht zuerst an den Server; danach wird für den Job nichts mehr gemeldet (der Server hat ihn
 *   schon abgeschlossen, ein `fail` bekäme 409).
 * - Nach erfolgreichem Lauf: bei `build` die geänderten Dateien aus `git status --porcelain` als `file_change`, bei `plan`
 *   der Plan aus `.quine/plan.json`.
 */
/** Orte von CODEOWNERS in der Reihenfolge von GitHub: die erste vorhandene Datei gilt */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

export class JobRun {
  private cancelReason: CancelReason | "shutdown" | "timeout" | undefined;
  /** Zeitlimit dieses Laufs in ms, gesetzt beim Start des Agents (für die Meldung) */
  private timeoutMs: number | undefined;
  private timeoutTimer: NodeJS.Timeout | undefined;
  private limit = false;
  /** Plan-Abgleich (`build.planCheck`): Ergebnis der letzten Prüfung der Liste; wird mit dem Ergebnis an den Server gemeldet */
  private planCheck: { items: PlanCheckReport["items"]; gaps: string[] } | undefined;
  /** Rot nach allen Runden (oder Zeitgrenze): Meldung des Fehlschlags; es gibt keinen Push */
  private checksFailure: string | undefined;
  /** Rot, weil die Nachbesserung nichts geändert hat und die Wiederholung wieder rot war: Der Server soll den Job nicht neu einreihen */
  private checksNoChange = false;
  /** Ende der Ausgabe der roten Prüfung (entschärft, maskiert, im Codeblock) für den Fehlerkommentar; nicht für `unresolved` */
  private checksTail: string | undefined;
  /** Grund (eine Zeile, von Secrets bereinigt), wenn die Vorbereitung der Sandbox fehlgeschlagen ist */
  private setupFailure: string | undefined;
  /** Ergebnis des Testlaufs im Review (`review.runTests`); ohne: kein Testlauf */
  private testRun: ReviewTestRun | undefined;
  /** Bricht einen laufenden Prüfbefehl ab (Abbruch, Beenden des Workers) */
  private readonly abortChecks = new AbortController();
  private cancelSentToRunning = false;
  /** `ScmProvider.gitAuth` dieses Jobs: Umgebung für Klon und Push, nie geloggt */
  private auth: Record<string, string> = {};
  /** Zugangsdaten der weiteren Repos (nur für den Klon auf dem Host; nie in den Container, nie ins Log) */
  private extraAuth: Record<string, string>[] = [];
  /** Test-Konto der Vorschau (nur zum Entschärfen von Log und Dateien) */
  private previewSecrets: NamedSecret[] = [];
  /** Vorschau für den Prompt des Reviewers (Routen, Pfade der Bilder im Klon) */
  private reviewPreview: ReviewPreviewInfo | undefined;
  /** Repos des Projekts bei Mehr-Repo-Projekten (Entscheidung 0039); sonst `undefined` und alles wie bisher */
  private repos: readonly RepoInfo[] | undefined;
  /** Host-Klone der weiteren Repos: Repo-ID → Ordner; `extraRoot` ist ihr gemeinsamer Ordner (wird am Ende gelöscht) */
  private readonly extraClones = new Map<string, string>();
  private extraRoot: string | undefined;
  /** Agent-Zugangsdaten aus dem Tresor (Entscheidung 0048): nur im Speicher, nur für den Agent-Prozess; wird am Jobende verworfen */
  private credentials: AgentCredentials | undefined;
  /** Hinweise zu weiteren Repos für den Text der PRs */
  private repoWarnings: string[] = [];
  /** Push-Ziele der weiteren Repos (Baustein B): URL, Anmeldung und Startstand je Repo; jedes Repo wird mit dem Zugang seines SCM-Eintrags gepusht */
  private readonly extraTargets = new Map<string, { remoteUrl: string; auth: Record<string, string>; base: { startSha: string; defaultSha: string } }>();
  /** Alle Git-Befehle dieses Jobs im Klon laufen nacheinander (Sicherung, Wiederherstellen, Commit und Push, Patch, Löschen) */
  private readonly queue = new GitQueue();
  /** Projektteile der Prompts (von `loadRoleParts`), auch für die Nachbesserung nach roter Prüfung */
  private roleParts: RoleParts | undefined;
  /** Namen der Skills, die dem Lauf bereitstehen (für die Aufrufzeile `invokeSkills`) */
  private skillNames: string[] = [];
  /** Skills, die der Prompt ausdrücklich aufruft (`skills.<rolle>.invoke`, geschnitten mit `skillNames`; von `loadSkills`) */
  private skillInvoke: string[] = [];
  /** Hängt den Agenten des Claims an die Projektteile (dreiteiliger Prompt); ohne Agentenbeschreibung bleibt alles wie bisher */
  private withAgent(parts: RoleParts): RoleParts {
    const a = this.result.claim.agentOptions;
    const invoke = this.skillInvoke.length > 0 ? { invoke: this.skillInvoke } : {};
    if (a?.agentId === undefined || a.name === undefined) return this.repos || this.skillInvoke.length > 0 ? { ...parts, ...invoke, ...(this.repos ? { repos: this.repos } : {}) } : parts;
    return { ...parts, ...invoke, ...(this.repos ? { repos: this.repos } : {}), agent: { id: a.agentId, name: a.name, focus: a.focus ?? "", invokeSkills: a.invokeSkills === true, skills: this.skillNames, mcpServers: this.mcp.servers.map((s) => s.id), maxSubagents: subagentLimit(a) } };
  }
  /** Skills dieses Jobs (von `loadSkills`): `AgentTask.skills` und der Stand des Standard-Branches, auf den `SKILLS_REF` vor jedem Lauf zeigt */
  private skills: { task: NonNullable<AgentTask["skills"]>; dir?: string; sha?: string; collection?: VerifiedSkill[] } = { task: { mode: "none" } };
  /** Externe MCP-Server dieses Laufs (Entscheidung 0037): aufgelöste Werte nur im Speicher, nur für das Plugin und die Maskierung */
  private mcp: { servers: ResolvedMcpServer[]; task: AgentTask["mcpServers"]; secrets: NamedSecret[] } = { servers: [], task: {}, secrets: [] };
  private snapshotter: Snapshotter | undefined;
  /** build/fix: Commits des Klons vor dem Start des Agents (Basis aller Prüfungen, von Patch und Sicherung); nie aus dem Klon nach dem Lauf gelesen */
  private base: { startSha: string; defaultSha: string } | undefined;
  /** Review: Kopf-Commit des Klons vor dem Agent (Zustand, auf den danach zurückgesetzt wird) */
  private reviewHead: string | undefined;
  /** Konfliktlauf (Entscheidung 0027, Baustein A): der vor dem Agent gestartete Merge samt Ziel-Branch */
  private merge: { start: MergeStart; base: string; /** Repo des Konflikts (nur weitere Repos der PR-Gruppe; sonst das Haupt-Repo) */ repoId?: string } | undefined;
  /** Der Push wurde abgelehnt, weil der PR-Branch neuere Commits hat: Der Lauf wird verworfen (Patch sichern, `fixOutcome` `branch-moved`) */
  private branchMovedResult = false;
  private readonly sender: EventSender;
  private readonly heartbeat: Heartbeat;
  private readonly lockToken: string;
  private readonly runId: string;
  /** Rohe Meldung einer Automatisierung (nur bei automation-Jobs) */
  private automationRaw: AutomationRaw | undefined;
  private readonly startedAt = new Date().toISOString();

  constructor(
    private readonly deps: JobDeps,
    private readonly result: ClaimResult,
  ) {
    const { job, run } = result.claim;
    if (job.lockToken === undefined) throw new Error("Der Server hat einen Job ohne lockToken vergeben");
    this.lockToken = job.lockToken;
    this.runId = run.id;
    const lockMs = estimateLockMs(job.lockedUntil, result.serverTime, result.receivedAt);
    this.heartbeat = new Heartbeat({
      api: deps.api,
      jobId: job.id,
      lockToken: this.lockToken,
      lockMs,
      intervalMs: deps.config.heartbeatMs,
      onCancel: (reason) => this.requestCancel(reason),
      log: deps.log,
    });
    this.sender = new EventSender({
      api: deps.api,
      runId: run.id,
      jobId: job.id,
      lockToken: this.lockToken,
      retries: deps.config.eventRetries,
      retryDelayMs: deps.config.eventRetryDelayMs,
      onCancel: (reason) => this.requestCancel(reason),
      onAccepted: (at) => this.heartbeat.touch(at),
      mask: (event) => this.maskEvent(event),
      log: deps.log,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });
  }

  /** Kennzahlen für die Anzeige „laufende Jobs“ in der Web-UI */
  info(): RunningJobInfo {
    const { job, run, task } = this.result.claim;
    return { jobId: job.id, runId: run.id, taskId: task.id, kind: job.kind, startedAt: this.startedAt };
  }

  get jobId(): string {
    return this.result.claim.job.id;
  }

  /** Anzahl gesendeter Herzschläge (für Tests und Diagnose) */
  get heartbeatsSent(): number {
    return this.heartbeat.sent;
  }

  /** Der Worker wird beendet: Lauf abbrechen, als fehlgeschlagen melden (der Server stellt ihn neu ein), aufräumen. */
  shutdown(): void {
    this.requestCancel("shutdown");
  }

  /** Nur der erste Grund zählt: Pro Lauf gibt es genau einen Abbruch und eine Meldung (auch wenn Zeitlimit und Beenden zusammenfallen). */
  private requestCancel(reason: CancelReason | "shutdown" | "timeout"): void {
    if (this.cancelReason !== undefined) return;
    this.cancelReason = reason;
    this.deps.log.info("Lauf wird abgebrochen", { runId: this.runId, grund: reason });
    this.clearTimeoutTimer();
    this.abortChecks.abort();
    if (reason === "server-cancel" || reason === "lock-lost") {
      this.sender.close(); // der Server will nichts mehr hören
      this.heartbeat.stop();
    }
    void this.deps.agent.cancel(this.runId).catch((error: unknown) => this.deps.log.warn("cancel am Agent ist fehlgeschlagen", { runId: this.runId, message: describeError(error) }));
  }

  async start(): Promise<JobOutcome> {
    const { job, run, task, project, plans } = this.result.claim;
    const { agent, sandbox, log } = this.deps;
    let ws: (Workspace & { id: string }) | undefined;
    let done: Extract<AgentEvent, { type: "done" }> | undefined;
    let runError: unknown;
    let agentFinished = false;
    this.heartbeat.start();
    log.info("Job übernommen", { jobId: job.id, runId: run.id, phase: run.phase, aufgabe: task.title });

    try {
      if (project.scmPlugin !== this.deps.scmName) {
        throw new Error(`Das Projekt nutzt das SCM-Plugin ${project.scmPlugin}, dieser Worker hat ${this.deps.scmName} geladen (QUINE_SCM_PLUGIN)`);
      }
      const repoUrl = await this.deps.scm.cloneUrl(project.repoUrl);
      // Zugangsdaten für Git: nur für den Klon auf dem Host (gitEnv) und später den Push; nie in den Container.
      this.auth = (await this.deps.scm.gitAuth(project.repoUrl)).env;
      await this.prepareMcp();
      this.prepareAgentSecrets();
      const claimRepos = this.result.claim.repos;
      this.repos = isMultiRepo(claimRepos) ? claimRepos : undefined;
      if (this.repos && !supportsMultiRepoMounts(sandbox)) {
        throw new Error("Projekt mit mehreren Repos: Das Sandbox-Plugin meldet die Fähigkeit multiRepoMounts nicht (weitere Repos unter /workspace/<id> einhängen); Projekte mit mehreren Repos laufen damit nicht (siehe inbox/2026-12-12-multi-repo-sandbox.md)");
      }
      const mounts = this.repos ? await this.cloneExtraRepos(this.repos) : [];
      const createWorkspace = () =>
        sandbox.create({
          repoUrl,
          branch: branchOfClaim(this.result.claim),
          // bisherige Allowlist plus die Hosts der zugeordneten, aktiven MCP-Server; gilt nur für diesen Lauf
          networkAllow: this.mcpAllow(),
          gitEnv: this.auth,
          ...(mounts.length > 0 ? { mounts } : {}),
        });
      try {
        ws = await (this.deps.sandboxes ? this.deps.sandboxes.track(createWorkspace) : createWorkspace());
      } catch (error) {
        if (this.repos === undefined) throw error;
        throw new Error(`Projekt mit mehreren Repos: Die Sandbox konnte nicht angelegt werden (${this.scrub(firstLine(describeError(error), 300))}). Prüfen Sie, ob writableMountRoots des Sandbox-Plugins den Klon-Ordner der weiteren Repos enthält (siehe inbox/2026-12-12-multi-repo-sandbox.md)`);
      }
      if (this.repos) await this.linkRepos(ws, this.repos);
      if (this.cancelReason === undefined && this.result.claim.learner !== undefined) {
        done = await this.runLearner(ws, this.result.claim.learner);
      } else if (this.cancelReason === undefined && this.result.claim.automation !== undefined) {
        done = await this.runAutomation(ws, this.result.claim.automation);
      } else if (this.cancelReason === undefined && this.result.claim.analyzer !== undefined) {
        done = await this.runAnalyzer(ws, this.result.claim.analyzer);
      } else if (this.cancelReason === undefined && this.result.claim.answerer !== undefined) {
        done = await this.runAnswerer(ws, this.result.claim.answerer);
      } else if (this.cancelReason === undefined) {
        const phase = run.phase === "plan" ? "plan" : run.phase === "plan-review" ? "plan-review" : run.phase === "review" ? "review" : "build";
        const role: PromptRole = phase === "plan" ? "planner" : phase === "plan-review" ? "plan-critic" : phase === "review" ? "reviewer" : "implementer";
        if (phase === "build" && this.result.claim.fix) await this.assertPullRequestBranch(ws, this.result.claim.fix.headSha, this.result.claim.fix.repoId);
        if (phase === "review") await this.prepareReview(ws);
        // Prüfer des Plans (0029 C): nur lesend; der Kopf-Commit wird festgehalten, damit `discardChanges` danach alles verwirft
        if (phase === "plan-review") await this.rememberHead(ws);
        if (phase === "build") await this.captureBase(ws);
        // Projektteile der Prompts: vor dem Agent aus dem Standard-Branch lesen (der Agent kann die Referenzen im Klon danach ändern)
        const loadedParts = await this.loadRoleParts(ws, role);
        await this.loadSkills(ws, role);
        await this.loadRepoAgents(ws);
        const roleParts = this.withAgent(loadedParts);
        this.roleParts = roleParts;
        const fix = phase === "build" ? this.result.claim.fix : undefined;
        const conflictFix = fix?.kind === "conflict" ? fix : undefined;
        if (conflictFix) await this.beginMerge(ws, conflictFix.base, conflictFix.repoId);
        // Ein Konfliktlauf hat keine Zwischensicherung: Der Klon steht mitten im Merge und der Lauf beginnt immer von vorn.
        const resumed = phase === "build" && !conflictFix ? await this.prepareSnapshots(ws, repoUrl) : false;
        const agentWs = phase === "build" ? withGitIdentity(ws, this.deps.config) : ws;
        const checks = phase === "build" ? (this.deps.checks?.() ?? DEFAULT_CHECKS) : DEFAULT_CHECKS;
        // enforce ohne Befehl verhält sich wie agent (Hinweis einmal im Live-Log)
        const hasCheckCommand = checks.command.trim() !== "" || (this.repos?.some((r) => r.checks.command.trim() !== "") ?? false);
        const enforce = checks.mode === "enforce" && hasCheckCommand;
        if (checks.mode === "enforce" && !enforce) this.sender.push({ type: "message", text: `${CHECKS_PREFIX} checks.command ist leer: Es wird nicht erzwungen (der Agent prüft selbst)` });
        const mode = checks.mode === "enforce" && !enforce ? "agent" : checks.mode;
        const merge = this.merge;
        const agentRuns = !(conflictFix && (merge?.start.kind === "up-to-date" || (merge?.start.kind === "merge" && merge.start.conflicts.length === 0)));
        // Vorbereitung nach Klon, Checkout, Merge und Wiederherstellung, vor dem Agent; läuft nur, wenn der Agent läuft
        const setup = agentRuns ? await this.prepareSandbox(ws) : "none";
        if (agentRuns && phase === "review") await this.runReviewTestsStep(ws, setup);
        if (agentRuns && phase === "review") await this.prepareReviewPreview(ws);
        // e2e-Erkennung nur für build/fix, wenn der Hinweis in Frage kommt (Vorbereitung gelungen, Tests nicht verboten)
        const e2e = phase === "build" && !conflictFix && setup === "ok" && mode !== "off" && this.cancelReason === undefined && !this.limit ? await detectE2e(ws) : undefined;
        if (conflictFix && merge?.start.kind === "up-to-date") {
          done = { type: "done", ok: true, summary: `Der Branch enthält ${merge.base} schon (Already up to date).` };
          this.sender.push({ type: "message", text: `Konflikte: Der Branch enthält ${merge.base} schon; es gibt nichts zu mergen` });
        } else if (conflictFix && merge?.start.kind === "merge" && merge.start.conflicts.length === 0) {
          // Sauberer Merge: Der Agent läuft nicht. Eine erzwungene Prüfung läuft trotzdem, aber ohne Nachbesserung durch den Agent.
          done = { type: "done", ok: true, summary: `${merge.base} ohne Konflikt in den Branch gemergt.` };
          this.sender.push({ type: "message", text: `Konflikte: Merge von ${merge.base} ohne Konflikt, der Agent läuft nicht` });
          if (enforce && this.cancelReason === undefined && !this.limit) done = await this.enforceChecks(ws, agentWs, done, { ...checks, maxRounds: 0 }, setup);
        } else if (enforce && typeof setup === "object" && this.cancelReason === undefined && !this.limit) {
          // Ohne Abhängigkeiten ist die erzwungene Prüfung nicht aussagekräftig: Der Agent läuft nicht, es gibt keinen Push.
          this.checksFailure = `Vorbereitung fehlgeschlagen (${setup.failed}), kein Push (checks.mode = enforce)`;
          done = { type: "done", ok: true, summary: "Die Vorbereitung der Sandbox ist fehlgeschlagen; der Agent wurde nicht gestartet." };
          this.sender.push({ type: "message", text: `${SETUP_PREFIX} fehlgeschlagen, der Agent läuft nicht (checks.mode = enforce)` });
        } else if (this.cancelReason === undefined) {
          const basePrompt =
            conflictFix && merge?.start.kind === "merge"
              ? conflictPrompt(task, plans, conflictFix, merge.start.conflicts, undefined, mode, setup, roleParts, { files: merge.start.deleted, mergeBase: merge.start.mergeBase, base: merge.base })
              : promptFor(phase, task, plans, resumed, fix, this.result.claim.decisions, this.reviewForPrompt(), mode, setup, e2e, roleParts, this.planReviewInfo(), this.result.claim.revision, this.result.claim.clarification, this.testRun, this.result.claim.planner, this.result.claim.split, this.result.claim.evidence);
          // CI-Dateien (Entscheidung 0045): Nur in Läufen, die committen; `on` muss ausdrücklich im Claim stehen (fail closed)
          const ciNote = phase === "build" ? ciFilesNote(this.result.claim.ci?.allowChanges === "on" ? "on" : "off", fix?.kind) : "";
          // Plan-Abgleich (`build.planCheck`): nur im ersten Bau (kein fix, kein Konflikt) und nur, wenn der Claim ihn verlangt
          const planItems = phase === "build" && !fix && this.result.claim.planCheck?.enabled === true ? planCheckItems([...plans].reverse().find((x) => x.approval?.decision === "approved")) : [];
          const planNote = planItems.length === 0 ? "" : planCheckInstruction(planItems);
          const prompt = [basePrompt, ciNote, planNote].filter((t) => t !== "").join("\n\n");
          if (conflictFix && merge?.start.kind === "merge") this.sender.push({ type: "message", text: `Konflikte: ${merge.start.conflicts.length} ${merge.start.conflicts.length === 1 ? "Konfliktdatei" : "Konfliktdateien"}, der Agent löst die Konfliktstellen${merge.start.deleted.length > 0 ? ` (davon ${merge.start.deleted.length} modify/delete: ${[merge.start.deleted.filter((d) => d.deletedBy === "main").length > 0 ? `auf ${merge.base} gelöscht, Änderung muss in die verschobenen Dateien` : "", merge.start.deleted.filter((d) => d.deletedBy === "pr").length > 0 ? "vom PR gelöscht, Änderungen von main prüfen" : ""].filter((t) => t !== "").join("; ")})` : ""}` });
          done = await this.runAgent(prompt, agentWs);
          // Der Abgleich läuft VOR der erzwungenen Prüfung: Ändert der zweite Durchgang Dateien, sieht die Prüfung den Endstand
          if (planItems.length > 0 && done?.ok === true && this.cancelReason === undefined && !this.limit) done = await this.runPlanCheck(ws, agentWs, done, planItems);
          if (enforce && done?.ok === true && this.cancelReason === undefined && !this.limit) done = await this.enforceChecks(ws, agentWs, done, checks, setup);
        }
        // Qualitäts-Scorecard (Standard aus): nach Bau und erzwungener Prüfung, vor dem Push; ändert das Ergebnis nie
        if (phase === "build" && done?.ok === true && this.checksFailure === undefined && this.cancelReason === undefined && !this.limit) await this.runQuality(ws);
      }
      agentFinished = true;
    } catch (error) {
      runError = error;
      log.warn("Lauf ist mit einem Fehler beendet", { runId: run.id, message: firstLine(describeError(error)) });
    }

    this.clearTimeoutTimer();
    await this.snapshotter?.stop(); // wartet auf eine laufende Sicherung; danach läuft kein Git-Befehl des Timers mehr
    await this.returnAgentSecrets(); // nach dem letzten Agent-Lauf, vor complete/fail (danach gibt der Server die Sperre frei)
    let outcome: JobOutcome;
    try {
      await this.saveArtifacts(ws); // nach den Prüfungen, auch bei gescheitertem Lauf; ändert das Ergebnis nie
      outcome = await this.finish(ws, done, runError);
      await this.cleanupSnapshot(outcome);
    } catch (error) {
      log.error("Ergebnis des Laufs konnte nicht verarbeitet werden", { runId: run.id, message: firstLine(describeError(error)) });
      outcome = { kind: "unreported", error: describeError(error) };
    } finally {
      this.credentials?.dispose();
      this.heartbeat.stop();
      if (this.extraRoot !== undefined) await rm(this.extraRoot, { recursive: true, force: true }).catch(() => undefined);
      if (!agentFinished) await agent.cancel(run.id).catch(() => undefined);
      await this.sender.flush().catch(() => undefined);
      this.sender.close();
      if (ws) {
        // Scheitert `destroy`, folgt einmal nach 5 min ein zweiter Versuch (destroyWithRetry); danach räumt der Janitor auf.
        await destroyWithRetry(sandbox, ws.id, log, DESTROY_RETRY_MS, this.deps.sandboxes?.timers);
        this.deps.sandboxes?.release(ws.id);
      }
    }
    log.info("Job beendet", { jobId: job.id, ergebnis: outcome.kind });
    return outcome;
  }

  // ---- Mehrere Repos (Entscheidung 0039, Baustein A) ------------------------------------------------------------------------

  /**
   * Klont die weiteren Repos auf dem Host (mit `cloneUrl` und `gitAuth` des SCM je Repo; die Zugangsdaten gehen nur in die Umgebung des
   * Git-Prozesses) und liefert die Mounts nach `/workspace/<id>`. Ein Fehler nennt das Repo, nie die URL mit Zugangsdaten oder den Token.
   */
  private async cloneExtraRepos(repos: readonly RepoInfo[]): Promise<{ host: string; container: string; readOnly: boolean }[]> {
    const git = this.deps.git ?? runGit;
    const base = this.deps.extraReposDir ?? tmpdir();
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(join(base, "quine-repos-"));
    this.extraRoot = root;
    const mounts: { host: string; container: string; readOnly: boolean }[] = [];
    for (const r of repos.filter((x) => !x.main)) {
      if (r.scmPlugin !== this.deps.scmName) throw new Error(`Das Repo ${r.id} nutzt das SCM-Plugin ${r.scmPlugin}, dieser Worker hat ${this.deps.scmName} geladen (QUINE_SCM_PLUGIN)`);
      const url = await this.deps.scm.cloneUrl(r.repoUrl);
      const auth = (await this.deps.scm.gitAuth(r.repoUrl)).env;
      this.extraAuth.push(auth);
      const dir = join(root, r.id);
      const env = { ...baseGitEnv(), ...auth };
      const run = (args: string[], cwd: string): ReturnType<GitRunner> => this.queue.run(() => git([...SAFE_GIT_ARGS, ...args], { cwd, env, timeoutMs: 600_000 }));
      const cloned = await run(["clone", "--", url, dir], root);
      if (cloned.code !== 0) throw new Error(`Klonen des Repos ${r.id} ist fehlgeschlagen: ${this.scrub(firstLine(cloned.stderr || "Fehler", 200)).replaceAll(url, "<url>")}`);
      const branchName = branchOfClaim(this.result.claim);
      const head = async (ref: string): Promise<string | undefined> => {
        const res = await run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], dir);
        const sha = res.stdout.trim();
        return res.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
      };
      const defaultSha = (await head("refs/remotes/origin/HEAD")) ?? (await head("HEAD"));
      // Gibt es den Branch der Aufgabe im Repo schon (früherer Lauf, offener PR), wird auf ihm weitergearbeitet; sonst entsteht er vom Standard-Branch
      const fetched = await run(["fetch", "--no-tags", "origin", `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`], dir);
      const existing = fetched.code === 0 ? await head(`refs/remotes/origin/${branchName}`) : undefined;
      const branch = await run(existing === undefined ? ["checkout", "-B", branchName] : ["checkout", "-B", branchName, `refs/remotes/origin/${branchName}`], dir);
      if (branch.code !== 0) throw new Error(`Branch im Repo ${r.id} konnte nicht angelegt werden: ${this.scrub(firstLine(branch.stderr || "Fehler", 200))}`);
      const startSha = await head("HEAD");
      if (startSha !== undefined && defaultSha !== undefined) this.extraTargets.set(r.id, { remoteUrl: url, auth, base: { startSha, defaultSha } });
      this.extraClones.set(r.id, dir);
      mounts.push({ host: dir, container: repoPath(repos, r.id), readOnly: false });
      this.sender.push({ type: "message", text: `Repos: ${r.id} geklont nach ${repoPath(repos, r.id)}` });
    }
    return mounts;
  }

  /** Das Haupt-Repo erscheint unter `/workspace/<id>` (Verweis auf den Klon); Verweis und weitere Repos stehen in `.git/info/exclude`, damit kein Commit sie aufnimmt */
  private async linkRepos(ws: Workspace, repos: readonly RepoInfo[]): Promise<void> {
    const main = repos.find((r) => r.main);
    if (main === undefined) return;
    const link = await ws.exec(["ln", "-sfn", ".", repoPath(repos, main.id)], { timeoutMs: 30_000 });
    if (link.code !== 0) throw new Error(`Der Ordner des Haupt-Repos ${main.id} konnte nicht angelegt werden`);
    const lines = repos.map((r) => `/${r.id}`).join("\n");
    const exclude = await ws.exec(["bash", "-c", `mkdir -p .git/info && printf '%s\n' '${lines}' >> .git/info/exclude`], { timeoutMs: 30_000 });
    if (exclude.code !== 0) throw new Error("Die weiteren Repos konnten nicht von Commits ausgenommen werden");
    this.sender.push({ type: "message", text: `Repos: ${repos.map((r) => `${r.id}${r.main ? " (Haupt-Repo)" : ""}`).join(", ")}; Arbeitsbereich ${repoPath(repos, main.id)}` });
  }

  /** Dateien des jüngsten freigegebenen Plans (sonst des jüngsten), mit Präfix `<repo-id>:` */
  private planFiles(): string[] {
    const plans = this.result.claim.plans;
    const plan = [...plans].reverse().find((p) => p.approval?.decision === "approved") ?? plans.at(-1);
    return plan?.files ?? [];
  }

  /** Repos mit Änderungen im Klon (`git status`), in der Reihenfolge der Repos; `.quine/` zählt nicht */
  private async changedRepos(ws: Workspace): Promise<RepoInfo[]> {
    const repos = this.repos ?? [];
    const changed: RepoInfo[] = [];
    for (const r of repos) {
      const res = await ws.exec([...SAFE_GIT, "-C", repoPath(repos, r.id), "status", "--porcelain", "-z", "--untracked-files=all"], { timeoutMs: 60_000 });
      if (res.code !== 0) {
        changed.push(r); // im Zweifel prüfen
        continue;
      }
      const paths = parsePorcelainZ(res.stdout).filter((p) => p !== ".quine" && !p.startsWith(".quine/"));
      if (paths.length > 0) changed.push(r);
    }
    return changed;
  }

  /**
   * Pusht bei Mehr-Repo-Projekten jedes geänderte Repo auf den Branch der Aufgabe (Entscheidung 0039, Baustein B), das Haupt-Repo zuerst.
   * Repos ohne Änderungen (und ohne früheren Stand des Branches) entfallen. Ein abgelehnter Push (`PushRejectedError`) reicht durch;
   * jeder andere Fehler nennt das Repo und die schon gepushten (ein Wiederholungsversuch benutzt deren Branches weiter).
   */
  private async pushRepos(ws: { hostPath?: string | undefined }): Promise<{ first: Awaited<ReturnType<JobRun["pushBranch"]>>; pushes: RepoPush[] }> {
    const repos = this.repos ?? [];
    const done: { repoId: string; result: Awaited<ReturnType<JobRun["pushBranch"]>> }[] = [];
    const heldOnly: CiHold[] = []; // Repos, deren einzige Änderungen zurückgehaltene CI-Dateien waren
    for (const r of repos) {
      try {
        done.push({ repoId: r.id, result: await this.pushBranch(ws, undefined, r.main ? undefined : { repoId: r.id }) });
      } catch (error) {
        if (error instanceof PushRejectedError) throw error;
        if (error instanceof PushError && error.message === NO_FILES_CHANGED) {
          if (error.ciHeld) heldOnly.push(error.ciHeld);
          continue; // dieses Repo hat nichts geändert
        }
        const pushedIds = done.map((d) => d.repoId);
        throw new Error(`Push im Repo ${r.id} fehlgeschlagen: ${firstLine(describeError(error), 300)}${pushedIds.length > 0 ? ` (bereits gepusht: ${pushedIds.join(", ")})` : ""}`);
      }
    }
    const first = done[0];
    if (first === undefined) {
      const nothing = new PushError(NO_FILES_CHANGED);
      const held = mergeCiHolds(heldOnly);
      if (held) nothing.ciHeld = held;
      throw nothing;
    }
    const isQuine = (p: string): boolean => p === ".quine" || p.startsWith(".quine/");
    const pushes = done.map((d) => ({ repoId: d.repoId, branch: d.result.branch, commit: d.result.commit, files: (d.result.files ?? []).filter((p) => !isQuine(p)).slice(0, MAX_CHANGED_FILES), warnings: (d.result.warnings ?? []).slice(0, 20).map((w) => this.scrub(w).slice(0, 300)) }));
    this.sender.push({ type: "message", text: `Repos: gepusht: ${pushes.map((p) => p.repoId).join(", ")}` });
    const merged = {
      ...first.result,
      ...(done.every((d) => d.result.reused === true) ? { reused: true } : { reused: undefined }),
      warnings: done.flatMap((d) => d.result.warnings ?? []),
      notices: done.flatMap((d) => d.result.notices ?? []),
    };
    if (merged.reused === undefined) delete (merged as { reused?: boolean }).reused;
    const held = mergeCiHolds([...done.map((d) => d.result.ciHeld), ...heldOnly].filter((h): h is CiHold => h !== undefined));
    if (held) merged.ciHeld = held;
    else delete merged.ciHeld;
    return { first: merged, pushes };
  }

  /**
   * Prüfeinheiten dieser Runde: bei einem Repo der Projektbefehl im Standardordner (wie bisher); bei mehreren die geänderten Repos
   * mit eigenem Befehl in ihrem Ordner, alle übrigen geänderten teilen sich den Projektbefehl im Wurzelordner.
   */
  private async checkUnitsFor(ws: Workspace, checks: ChecksSettings): Promise<CheckUnit[]> {
    if (this.repos === undefined) return [{ repo: undefined, cwd: undefined, command: checks.command }];
    return checkUnits(await this.changedRepos(ws), this.repos, checks.command);
  }

  /**
   * Vorbereitung der Sandbox (`sandbox.setupCommand`) vor dem Agent, für die Phasen aus `sandbox.setupFor` (Standard: nicht im Review). Leerer Befehl: nichts. Schlägt der
   * Befehl fehl, läuft der Lauf weiter; `setupFailure` und der Rückgabewert sagen es dem Agent, dem Live-Log und dem PR-Text. Das
   * Zeitlimit des Agents startet erst in `runAgent`; ein Abbruch beendet den Befehl.
   */
  private async prepareSandbox(ws: Workspace): Promise<SetupState> {
    const setup = this.deps.setup?.() ?? DEFAULT_SETUP;
    const anyRepoSetup = this.repos?.some((r) => r.setupCommand.trim() !== "") ?? false;
    if ((setup.command.trim() === "" && !anyRepoSetup) || this.cancelReason !== undefined || this.limit) return "none";
    const say = (text: string): void => this.sender.push({ type: "message", text: `${SETUP_PREFIX} ${text}` });
    // Andere Phasen als plan, plan-review und review (build, auch Fix und Konflikte) zählen wie bisher zum Bauen
    const runPhase = this.result.claim.run.phase;
    const phase: SetupPhase = runPhase === "plan" || runPhase === "plan-review" || runPhase === "review" ? runPhase : "build";
    // Tests im Review brauchen installierte Abhängigkeiten, unabhängig von sandbox.setupFor
    const forReviewTests = phase === "review" && (this.deps.reviewTests?.() ?? DEFAULT_REVIEW_TESTS).mode !== "off";
    if (!setup.phases.includes(phase) && !forReviewTests) {
      const why = phase === "review" ? "Review liest nur" : phase === "plan-review" ? "Plan-Prüfer liest nur" : "sandbox.setupFor";
      this.sender.push({ type: "message", text: `Vorbereitung übersprungen (${why})` });
      return "none";
    }
    if (forReviewTests && !setup.phases.includes(phase)) say("läuft auch im Review (review.runTests)");
    // Bei mehreren Repos läuft die Vorbereitung je Repo in dessen Ordner, nur für die Repos, die der Plan nennt (sonst alle)
    const units: CheckUnit[] = this.repos ? setupUnits(reposToPrepare(this.planFiles(), this.repos), this.repos, setup.command) : [{ repo: undefined, cwd: undefined, command: setup.command }];
    if (units.length === 0) return "none";
    for (const unit of units) {
      const label = unit.repo === undefined ? "" : `[${unit.repo}] `;
      say(`${label}läuft: ${this.scrub(firstLine(unit.command, 120))}`);
      const result = await runSetup(ws, unit.command, setup.timeoutMs, (line) => this.sender.push({ type: "message", text: `${SETUP_PREFIX} ${label}${line}` }), {
        scrub: (t) => this.scrub(t),
        signal: this.abortChecks.signal,
        ...(unit.cwd === undefined ? {} : { cwd: unit.cwd }),
      });
      if (this.cancelReason !== undefined || this.limit || result.aborted) return "none";
      if (result.registryUnreachable) say("Die Registry ist nicht erreichbar: QUINE_NETWORK_EXTRA prüfen");
      const took = `${Math.max(0, Math.round(result.durationMs / 1000))} s`;
      if (result.status === "ok") {
        say(`${label}fertig (${took})`);
        continue;
      }
      const reason = this.scrub(firstLine(result.reason, 200));
      this.setupFailure = unit.repo === undefined ? reason : `${unit.repo}: ${reason}`;
      say(`${label}fehlgeschlagen: ${reason} (${took}); der Lauf geht weiter, Tests sind ggf. nicht ausführbar`);
      return { failed: this.setupFailure };
    }
    return "ok";
  }

  /**
   * Tests im Review (`review.runTests`): läuft vor dem Agent in der Sandbox, mit eigener Zeitgrenze. Das Ergebnis (`testRun`) geht in den
   * Prompt des Reviewers und als Kurzfassung in die behavior-Notiz. Bei `off` geschieht nichts.
   */
  private async runReviewTestsStep(ws: Workspace, setup: SetupState): Promise<void> {
    const settings = this.deps.reviewTests?.() ?? DEFAULT_REVIEW_TESTS;
    if (settings.mode === "off" || this.cancelReason !== undefined || this.limit) return;
    const say = (text: string): void => this.sender.push({ type: "message", text: `Tests im Review: ${text}` });
    const hasSetupCommand = (this.deps.setup?.() ?? DEFAULT_SETUP).command.trim() !== "";
    if (hasSetupCommand && setup === "ok") say("läuft");
    const run = await runReviewTests(ws, settings, (line) => this.sender.push({ type: "message", text: `Tests im Review: ${line}` }), {
      setup,
      hasSetupCommand,
      base: this.result.claim.review?.base ?? "",
      scrub: (t) => this.scrub(t),
      signal: this.abortChecks.signal,
    });
    if (run === undefined || this.cancelReason !== undefined || this.limit || run.reason === "abgebrochen") return;
    this.testRun = { ...run, reason: this.scrub(firstLine(run.reason, 200)), tail: this.scrub(run.tail) };
    say(reviewTestNote(this.testRun));
  }

  /**
   * Vorschau des Builds für den Reviewer: Ist das Agent-Plugin bildfähig (`capabilities.images`, der Server entscheidet), legt der Worker
   * die Nachher-Bilder im Klon unter `.quine/preview/` ab (nie committet; der Review verwirft alle Änderungen). Sonst nur die Routen
   * als Text. Jeder Fehler ergibt höchstens einen Hinweis.
   */
  private async prepareReviewPreview(ws: Workspace): Promise<void> {
    const info = this.result.claim.review?.preview;
    if (!info || info.routes.length === 0 || this.cancelReason !== undefined || this.limit) return;
    const files: string[] = [];
    const dir = ws.hostPath;
    if (info.imagesAllowed && info.images > 0 && dir !== undefined && dir !== "" && this.deps.api.previewImages) {
      try {
        const got = await this.deps.api.previewImages(this.jobId, this.lockToken);
        const target = join(dir, ".quine", "preview");
        await rm(target, { recursive: true, force: true });
        await mkdir(target, { recursive: true });
        for (const f of got.files.slice(0, 48)) {
          const m = /^preview\/(after|before)\/([A-Za-z0-9._-]{1,120}\.png)$/.exec(f.path);
          const data = Buffer.from(f.base64, "base64");
          if (!m || !isPng(data)) continue;
          const name = `${m[1]}-${m[2]}`;
          await writeFile(join(target, name), data, { flag: "wx", mode: 0o644 });
          files.push(`.quine/preview/${name}`);
        }
      } catch (error) {
        this.deps.log.warn("Vorschau-Bilder für den Review konnten nicht abgelegt werden", { runId: this.runId, message: this.scrub(firstLine(describeError(error))) });
        this.sender.push({ type: "message", text: "Vorschau: Die Bilder stehen dem Review nicht zur Verfügung" });
      }
    }
    this.reviewPreview = { routes: info.routes, files };
    this.sender.push({ type: "message", text: files.length > 0 ? `Vorschau: ${files.length} ${files.length === 1 ? "Bild" : "Bilder"} für den Review bereitgestellt` : "Vorschau: Der Review bekommt nur die Routen (Bilder nicht verfügbar oder vom Agent-Plugin nicht lesbar)" });
  }

  /** `claim.review` mit der Vorschau für den Prompt (ohne Vorschau unverändert) */
  private reviewForPrompt(): { base: string; headSha: string; ci?: { runs: { name: string; status: string; conclusion?: string }[]; notFinished?: boolean } | undefined; preview?: ReviewPreviewInfo; planCheck?: ReviewPlanCheckInfo | undefined; followUp?: ReviewFollowUp | undefined } | undefined {
    const review = this.result.claim.review;
    if (!review) return undefined;
    const { preview: _drop, ...rest } = review;
    void _drop;
    return this.reviewPreview ? { ...rest, preview: this.reviewPreview } : rest;
  }

  /** Warnung für den PR-Text bei fehlgeschlagener Vorbereitung (das Live-Log hat die Meldung schon) */
  private setupWarnings(): string[] {
    const setup = this.setupFailure === undefined ? [] : [`Vorbereitung fehlgeschlagen (Grund: ${this.setupFailure}): Tests wurden ggf. nicht ausgeführt`];
    return [...setup, ...this.repoWarnings];
  }

  /**
   * Ein Lauf des Agents (Erst- und Nachbesserungslauf): Ereignisse an den Server, Zeitlimit je Lauf neu, Abbruch und Limit wie immer.
   * Gibt das `done`-Ereignis des Laufs zurück (`undefined`, wenn keines kam).
   */
  private async runAgent(prompt: string, ws: Workspace): Promise<DoneEvent | undefined> {
    const { run } = this.result.claim;
    const { agent } = this.deps;
    let done: DoneEvent | undefined;
    const skills = await this.skillsForRun();
    const options = effectiveAgentOptions(this.result.claim, this.deps.config);
    this.sender.push({ type: "message", text: describeAgentOptions(options) });
    const agentLine = describeAgent(this.result.claim.agentOptions);
    if (agentLine !== undefined) this.sender.push({ type: "message", text: agentLine });
    // Lokale Erweiterung von AgentTask (das SDK bleibt unverändert, inbox/2026-12-11-subagents-sdk.md); Plugins ohne Kenntnis ignorieren das Feld
    const subagentMax = subagentLimit(this.result.claim.agentOptions);
    const credentials = this.credentials?.view();
    const task: AgentTask & { subagents?: { max: number }; credentials?: AgentCredentialsView } = {
      runId: run.id,
      phase: run.phase,
      prompt,
      mcpServers: this.mcp.task,
      ...(skills === undefined ? {} : { skills }),
      ...(subagentMax === undefined ? {} : { subagents: { max: subagentMax } }),
      // Agent-Zugangsdaten: nur im Task-Objekt für das Plugin (nicht aufzählbar), nie in Prompt, Ereignissen oder Dateien (Entscheidung 0048)
      ...(credentials === undefined ? {} : { credentials }),
      ...options,
    };
    const events = agent.run(
      task,
      ws,
    );
    this.startTimeout();
    this.snapshotter?.start();
    for await (const event of events) {
      // Nach Abbruch oder Limit wird nur noch zu Ende gelesen, damit der Adapter aufräumen kann.
      if (this.cancelReason !== undefined) {
        if (!this.cancelSentToRunning) {
          this.cancelSentToRunning = true;
          void agent.cancel(run.id).catch(() => undefined); // falls der erste Aufruf kam, bevor der Lauf angemeldet war
        }
        continue;
      }
      if (this.limit) continue;
      this.sender.push(event);
      if (event.type === "done") {
        done = event;
        this.clearTimeoutTimer(); // Der Agent ist fertig; ein Zeitlimit darf das Ergebnis nicht mehr verändern.
      }
      if (event.type === "usage" && event.limitHit === true) {
        // Zuerst an den Server (er pausiert den Lauf und reiht den Job mit runAfter neu ein), danach nichts mehr senden.
        this.limit = true;
        await this.sender.flush();
        this.sender.close();
        this.heartbeat.stop();
      }
    }
    this.clearTimeoutTimer();
    // Entscheidung 0049, Baustein A: `.claude/agents/` immer auf den Startstand des Klons zurücksetzen (Plugin nicht mehr gelaufen, Commits des Agenten dort)
    const reset = run.phase === "build" ? await resetAgentDefs(ws, this.base?.startSha) : []; // nur Läufe, die committen
    if (reset.length > 0 && !this.limit) this.sender.push({ type: "message", text: `Subagents: Änderungen in .claude/agents/ auf den Stand vor dem Lauf zurückgesetzt (${reset.length}): ${reset.slice(0, 5).join(", ")}` });
    return done;
  }

  /**
   * Plan-Abgleich vor dem Push (`build.planCheck`): `.quine/plan-check.json` lesen und prüfen. Bei Lücken bekommt der Agent genau einen weiteren
   * Durchgang (neuer Lauf im selben Klon, der Prompt nennt die Punkte selbst); danach wird die Datei erneut geprüft. Rest-Lücken bleiben im
   * Ergebnis (`planCheck`), der Push folgt in jedem Fall. Keine Ausnahme nach außen, solange der zweite Durchgang nicht gestartet ist; danach scheitert der Lauf bei Fehler (Wurf, ok=false), kein Push mit halbem Stand. Gibt das `done` des letzten Laufs zurück.
   */
  private async runPlanCheck(ws: Workspace, agentWs: Workspace, first: DoneEvent, items: readonly PlanCheckItem[]): Promise<DoneEvent | undefined> {
    const say = (text: string): void => this.sender.push({ type: "message", text: `Plan-Abgleich: ${text}` });
    let done: DoneEvent | undefined = first;
    let secondStarted = false;
    try {
      await this.snapshotter?.stop();
      let report = await this.checkPlanList(ws, items);
      if (report.gaps.length > 0) {
        say(`${report.gaps.length} ${report.gaps.length === 1 ? "Lücke" : "Lücken"}, der Agent bekommt einen weiteren Durchgang`);
        secondStarted = true;
        const second = await this.runAgent(planCheckGapsPrompt(report.gaps, items, this.roleParts), agentWs);
        if (this.cancelReason !== undefined || this.limit) return second ?? done;
        // Scheitert der zweite Durchgang, kann er Dateien halb geändert haben: Der Lauf gilt wie bei enforceChecks als gescheitert (kein Push)
        if (second?.ok !== true) {
          say("der zweite Durchgang ist fehlgeschlagen; der Lauf gilt als gescheitert, kein Push");
          return second;
        }
        done = second;
        await this.snapshotter?.stop();
        report = await this.checkPlanList(ws, items);
      }
      const gaps = report.gaps.map((g) => this.scrub(gapTextDe(g, items)).slice(0, 300));
      this.planCheck = { items: report.items, gaps };
      say(gaps.length === 0 ? `vollständig (${report.items.length} Punkte)` : `${gaps.length} offene ${gaps.length === 1 ? "Lücke" : "Lücken"}: ${gaps.slice(0, 5).join("; ")}${gaps.length > 5 ? "; …" : ""}`);
    } catch (error) {
      this.deps.log.warn("Plan-Abgleich fehlgeschlagen", { runId: this.runId, message: firstLine(describeError(error)) });
      // Nach dem Start des zweiten Durchgangs kann der Workspace halb geändert sein: Fehler weiterreichen (Lauf scheitert, kein Push).
      // Abbruch und Zeitgrenze bleiben unverändert (done zurückgeben).
      if (secondStarted && this.cancelReason === undefined && !this.limit) {
        say("der zweite Durchgang ist abgebrochen; der Lauf gilt als gescheitert, kein Push");
        throw error;
      }
      // Vor dem zweiten Durchgang darf der Abgleich den Lauf nicht scheitern lassen
      say("nicht ausführbar, es wird ohne Abgleich gepusht");
    }
    return done;
  }

  /** Liest `.quine/plan-check.json` mit `ws.exec` (nie über den Host-Pfad) und prüft sie gegen Plan und Diff */
  private async checkPlanList(ws: Workspace, items: readonly PlanCheckItem[]): Promise<PlanCheckReport> {
    let text: string | undefined;
    try {
      const read = await ws.exec(["cat", PLAN_CHECK_FILE], { timeoutMs: 30_000 });
      if (read.code === 0) text = read.stdout.length > MAX_PLAN_CHECK_BYTES ? "x".repeat(MAX_PLAN_CHECK_BYTES + 1) : read.stdout;
    } catch {
      text = undefined;
    }
    return parsePlanCheck(text, items, await this.diffFiles(ws), (t) => this.scrub(t));
  }

  /**
   * Dateien des Diffs gegen den Startstand (`this.base`): committete und offene Änderungen sowie ungetrackte Dateien, `.quine/` ausgenommen.
   * `undefined`, wenn nicht ermittelbar (Git-Fehler, kein Startstand) und bei Projekten mit mehreren Repos: Dann wird `where` nicht geprüft.
   */
  private async diffFiles(ws: Workspace): Promise<Set<string> | undefined> {
    if (this.repos !== undefined || this.base === undefined) return undefined;
    try {
      const tracked = await ws.exec([...SAFE_GIT, "diff", "--name-only", "-z", this.base.startSha], { timeoutMs: 60_000 });
      if (tracked.code !== 0) return undefined;
      const status = await changedFiles(ws, this.deps.log);
      if (status === undefined) return undefined;
      const all = [...tracked.stdout.split("\0"), ...status.paths].map(normalizePlanPath).filter((p) => p !== "" && p !== ".quine" && !p.startsWith(".quine/"));
      return new Set(all);
    } catch {
      return undefined;
    }
  }

  /**
   * Prüfung vor dem Push (`checks.mode` = enforce): Nach dem Agent läuft `checks.command` in der Sandbox. Rot und Runden übrig: Der
   * Agent bessert im selben Klon nach (Ausgabe entschärft als Daten), danach wird wieder geprüft. Rot nach allen Runden oder bei
   * Zeitgrenze: `checksFailure` wird gesetzt; `finish` meldet den Fehlschlag und sichert den Patch, es gibt keinen Push.
   * Gibt das `done` des letzten Agent-Laufs zurück.
   */
  private async enforceChecks(ws: Workspace, agentWs: Workspace, first: DoneEvent, checks: ChecksSettings, setup: SetupState = "none"): Promise<DoneEvent | undefined> {
    const { task, plans } = this.result.claim;
    let done: DoneEvent | undefined = first;
    let hinted = false;
    let flakeRerun = false;
    const say = (text: string): void => this.sender.push({ type: "message", text: `${CHECKS_PREFIX} ${text}` });
    for (let round = 0; ; round++) {
      await this.snapshotter?.stop(); // der Prüflauf verändert den Klon; die Sicherung wartet bis zum nächsten Agent-Lauf
      if (this.cancelReason !== undefined || this.limit) return done;
      const units = await this.checkUnitsFor(ws, checks);
      say(this.repos === undefined ? `läuft (Runde ${round} von ${checks.maxRounds}): ${this.scrub(firstLine(checks.command, 120))}` : `läuft (Runde ${round} von ${checks.maxRounds}): ${units.length === 0 ? "keine Prüfung nötig (kein geändertes Repo mit Prüfbefehl)" : units.map((u) => u.repo ?? "gemeinsam").join(", ")}`);
      let result: ChecksRun;
      try {
        result = { ok: true, code: 0, timedOut: false, aborted: false, durationMs: 0, tail: "", registryUnreachable: false };
        for (const unit of units) {
          const label = unit.repo === undefined ? "" : `[${unit.repo}] `;
          if (this.repos !== undefined) say(`${unit.repo === undefined ? "gemeinsam" : unit.repo}: ${this.scrub(firstLine(unit.command, 120))}`);
          const one = await runChecks(ws, unit.command, checks.timeoutMs, (line) => this.sender.push({ type: "message", text: `${label}${line}` }), {
            scrub: (t) => this.scrub(t),
            signal: this.abortChecks.signal,
            ...(unit.cwd === undefined ? {} : { cwd: unit.cwd }),
          });
          result = { ...one, durationMs: result.durationMs + one.durationMs, tail: label === "" ? one.tail : `${label}${one.tail}` };
          if (!one.ok) break;
        }
      } catch (error) {
        if (this.cancelReason !== undefined) return done;
        this.checksFailure = `Prüfung vor dem Push konnte nicht ausgeführt werden: ${this.scrub(firstLine(describeError(error)))}`;
        say(`nicht ausführbar: ${this.scrub(firstLine(describeError(error), 200))}`);
        return done;
      }
      if (this.cancelReason !== undefined || this.limit) return done;
      const where = `Runde ${round} von ${checks.maxRounds}, ${formatDuration(result.durationMs)}`;
      if (result.ok) {
        say(`grün (${where})`);
        return done;
      }
      if (result.registryUnreachable && !hinted) {
        hinted = true;
        say("Die Registry ist nicht erreichbar: QUINE_NETWORK_EXTRA prüfen");
      }
      const minutes = Math.max(1, Math.round(checks.timeoutMs / 60_000));
      say(result.timedOut ? `rot: Zeitgrenze von ${minutes} min erreicht (${where})` : `rot: Code ${result.code} (${where})`);
      // Ende der Ausgabe ins Live-Log (ohne Präfix, sonst läse die Web-UI es als Status); die Live-Zeilen sind auf 400 begrenzt
      const tailOut = lastLines(this.scrub(result.tail)).map((l) => neutralizeData(this.scrub(l)));
      if (tailOut.length > 0) {
        this.sender.push({ type: "message", text: `Ende der Ausgabe (letzte ${tailOut.length} Zeilen):` });
        for (const l of tailOut) this.sender.push({ type: "message", text: `  ${l}` });
      }
      if (flakeRerun) {
        // Die Wiederholung nach einer Nachbesserung ohne Änderung ist wieder rot: weder weiter nachbessern noch weiter prüfen.
        const why = this.scrub(firstLine(done?.summary ?? "", 300)) || "keine Angabe";
        this.checksFailure = `Prüfung vor dem Push rot, Agent sieht Ursache außerhalb der Aufgabe: ${why}`;
        this.checksNoChange = true;
        say(`rot, Agent sieht Ursache außerhalb der Aufgabe: ${why}; keine weitere Nachbesserung, kein weiterer Prüflauf`);
        return done;
      }
      if (round >= checks.maxRounds || result.timedOut) {
        this.checksFailure = result.timedOut
          ? `Prüfung vor dem Push rot: Zeitgrenze von ${minutes} min erreicht (Einstellung checks.timeoutMinutes)`
          : `Prüfung vor dem Push rot (nach ${round} von ${checks.maxRounds} Nachbesserungen), kein Push`;
        if (tailOut.length > 0) {
          const block = tailOut.join("\n").replaceAll("```", "ʼʼʼ");
          this.checksTail = `Ende der Ausgabe (letzte ${tailOut.length} Zeilen):\n\`\`\`\n${block.length > 4000 ? `…${block.slice(-3999)}` : block}\n\`\`\``;
        }
        return done;
      }
      say(`Nachbesserung ${round + 1} von ${checks.maxRounds}`);
      const before = await this.fingerprint(agentWs);
      done = await this.runAgent(checksFixPrompt(task, plans, result.tail, round + 1, checks.maxRounds, undefined, this.roleParts, setup), agentWs);
      if (this.cancelReason !== undefined || this.limit || done?.ok !== true) return done;
      if (before !== undefined && before === (await this.fingerprint(agentWs))) {
        flakeRerun = true;
        say("Nachbesserung ohne Änderung: höchstens ein weiterer Prüflauf (Wiederholung), danach Ende");
      }
    }
  }

  /**
   * Stand des Klons als Text (HEAD, `status --porcelain`, Diff gegen HEAD, Hashes ungetrackter Dateien), um eine Nachbesserung ohne Änderung zu erkennen.
   * Ohne Host-Klon oder bei einem Git-Fehler `undefined`: Der Stand gilt dann als geändert (altes Verhalten).
   */
  private async fingerprint(ws: { hostPath?: string | undefined }): Promise<string | undefined> {
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") return undefined;
    const git = this.deps.git ?? runGit;
    try {
      const parts: string[] = [];
      for (const args of [["rev-parse", "HEAD"], ["status", "--porcelain"], ["diff", "HEAD"]]) {
        const r = await this.queue.run(() => git([...SAFE_GIT_ARGS, ...args], { cwd: dir, env: baseGitEnv(), timeoutMs: 120_000 }));
        if (r.code !== 0) return undefined;
        parts.push(r.stdout);
      }
      // Inhalt ungetrackter Dateien (status zeigt nur den Namen)
      const untracked = await this.queue.run(() => git([...SAFE_GIT_ARGS, "ls-files", "-o", "--exclude-standard", "-z"], { cwd: dir, env: baseGitEnv(), timeoutMs: 120_000 }));
      if (untracked.code !== 0) return undefined;
      const files = untracked.stdout.split("\u0000").filter((f) => f !== "");
      for (let i = 0; i < files.length; i += 200) {
        const hashed = await this.queue.run(() => git([...SAFE_GIT_ARGS, "hash-object", "--", ...files.slice(i, i + 200)], { cwd: dir, env: baseGitEnv(), timeoutMs: 120_000 }));
        if (hashed.code !== 0) return undefined;
        parts.push(hashed.stdout);
      }
      return parts.join("\u0000");
    } catch {
      return undefined;
    }
  }

  /**
   * Reparatur der roten CI: Der Klon muss den Stand des Pull Requests haben (Branch `quine/<taskId>` mit dem Kopf-Commit, den der
   * Server gesehen hat, oder einem späteren). Gäbe es den Branch nicht, hätte der Klon den Standard-Branch: Dann ein klarer Fehler
   * statt einer Neuumsetzung von vorn.
   */
  private async assertPullRequestBranch(ws: { hostPath?: string | undefined }, headSha: string, repoId?: string): Promise<void> {
    const dir = repoId !== undefined && this.extraClones.has(repoId) ? this.extraClones.get(repoId) : ws.hostPath;
    if (dir === undefined || dir === "") return; // ohne Host-Klon scheitert später schon der Push mit klarer Meldung
    if (!/^[0-9a-f]{40,64}$/.test(headSha)) throw new Error("Die Reparatur nennt keinen gültigen Kopf-Commit");
    const git = this.deps.git ?? runGit;
    const result = await this.queue.run(() => git([...SAFE_GIT_ARGS, "merge-base", "--is-ancestor", headSha, "HEAD"], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
    if (result.code !== 0) {
      throw new Error(`Der Branch ${branchOfClaim(this.result.claim)} hat den Stand des Pull Requests (${headSha.slice(0, 12)}) nicht: Der Klon stammt nicht vom Branch der Aufgabe, die Reparatur wird nicht von vorn begonnen`);
    }
  }

  /**
   * Review-Agent (Entscheidung 0022, Baustein C), vor dem Agent: Der Klon muss den Branch der Aufgabe mit dem Kopf-Commit des Servers
   * haben; dann holt der Worker `origin/<base>` ausdrücklich auf dem Host (mit den Zugangsdaten aus `gitAuth`, die nie in den
   * Container kommen), damit der Diff gegen die aktuelle Basis möglich ist, und merkt sich den Kopf-Commit.
   */
  private async prepareReview(ws: { hostPath?: string | undefined }): Promise<void> {
    const review = this.result.claim.review;
    if (!review) throw new Error("Der Server hat bei einem review-Job keinen Commit und keinen Basis-Branch genannt");
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") throw new Error("Das Sandbox-Plugin nennt den Ordner des Klons auf dem Host nicht (Workspace.hostPath): Der Review ist nicht möglich");
    const { base } = review;
    // Der Name geht in eine Refspec und in den Prompt: nur gewöhnliche Branch-Namen.
    if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/.test(base) || base.includes("..") || base.endsWith("/") || base.endsWith(".lock")) {
      throw new Error("Der Basis-Branch des Pull Requests hat keinen gültigen Namen");
    }
    // PR-Gruppe: alle Repos stehen auf ihrem Branch mit dem Kopf, den der Server nennt; die Basis jedes weiteren Repos wird in dessen Klon geholt
    const members = review.members ?? [];
    const mainId = (this.repos ?? []).find((r) => r.main)?.id;
    if (members.length === 0) await this.assertPullRequestBranch(ws, review.headSha);
    for (const m of members) await this.assertPullRequestBranch(ws, m.headSha, m.repoId === mainId ? undefined : m.repoId);
    const git = this.deps.git ?? runGit;
    for (const m of members) {
      const target = m.repoId === mainId ? undefined : this.extraTargets.get(m.repoId);
      const extraDir = m.repoId === mainId ? undefined : this.extraClones.get(m.repoId);
      if (target === undefined || extraDir === undefined) continue;
      if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/.test(m.base) || m.base.includes("..") || m.base.endsWith("/") || m.base.endsWith(".lock")) throw new Error(`Der Basis-Branch des Pull Requests im Repo ${m.repoId} hat keinen gültigen Namen`);
      const got = await this.queue.run(() => git([...SAFE_GIT_ARGS, "fetch", "--no-tags", "--no-recurse-submodules", "origin", `+refs/heads/${m.base}:refs/remotes/origin/${m.base}`], { cwd: extraDir, env: { ...baseGitEnv(), ...target.auth }, timeoutMs: 180_000 }));
      if (got.code !== 0) throw new Error(`origin/${m.base} im Repo ${m.repoId} konnte nicht geholt werden: ${this.scrub(firstLine(got.stderr) || firstLine(got.stdout) || `Code ${got.code}`)}`);
    }
    const fetched = await this.queue.run(() =>
      git([...SAFE_GIT_ARGS, "fetch", "--no-tags", "--no-recurse-submodules", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], { cwd: dir, env: { ...baseGitEnv(), ...this.auth }, timeoutMs: 180_000 }),
    );
    if (fetched.code !== 0) {
      throw new Error(`origin/${base} konnte nicht geholt werden: ${this.scrub(firstLine(fetched.stderr) || firstLine(fetched.stdout) || `Code ${fetched.code}`)}`);
    }
    const head = await this.queue.run(() => git([...SAFE_GIT_ARGS, "rev-parse", "HEAD"], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
    const sha = head.stdout.trim();
    if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new Error("Der Kopf-Commit des Klons ist nicht lesbar");
    this.reviewHead = sha;
    if (sha !== review.headSha) this.sender.push({ type: "message", text: `Der Branch ist weiter als beim Einstellen des Reviews (${review.headSha.slice(0, 12)}, jetzt ${sha.slice(0, 12)}); geprüft wird der aktuelle Stand.` });
  }

  /**
   * Projektteile des Prompts (Entscheidung 0029, Baustein A): die Datei `.quine/prompts/<rolle>.md` aus dem Standard-Branch
   * (`refs/remotes/origin/HEAD` des Klons auf dem Host, nie der Arbeitsbaum, nie der PR-Branch, nie der Pfad in der Sandbox) und
   * der Text der Einstellung `prompts.<rolle>`. Fehlt die Datei, ist sie größer als 16 kB oder kein gültiger UTF-8-Text, läuft der
   * Job ohne sie weiter; das Live-Log sagt es. Läuft vor dem Agent, einmal je Job.
   */
  private async loadRoleParts(ws: { hostPath?: string | undefined }, role: PromptRole): Promise<RoleParts> {
    let parts = await this.loadPromptFiles(ws, role);
    // Zuständigkeit (CODEOWNERS): nur beim Planer und nur mit `owners.mode` ≠ off; die Regelübersicht geht als Daten in den Prompt, der Text mit dem Plan an den Server
    if (role === "planner" && (this.result.claim.owners?.mode ?? "off") !== "off") {
      const text = await this.readCodeowners(ws);
      this.codeownersText = text;
      const summary = summarizeRules(parseCodeowners(text).rules);
      if (summary !== "") parts = { ...parts, owners: summary };
    }
    // Gelernte Regeln (Entscheidung 0033): nur mit `learning.mode` ≠ off, nie für den Prüfer des Plans; ebenfalls aus dem Standard-Branch
    if (role === "plan-critic" || (this.result.claim.learning?.mode ?? "off") === "off") return parts;
    const rules = await this.loadLearnings(ws);
    return rules.length === 0 ? parts : { ...parts, learnings: rules };
  }

  /** CODEOWNERS-Text des Standard-Branches, gemerkt für das Plan-Ergebnis; `undefined`, solange nicht gelesen (oder `owners.mode` = off) */
  private codeownersText: string | undefined;

  /**
   * CODEOWNERS aus dem Standard-Branch (`refs/remotes/origin/HEAD`, nie Arbeitsbaum oder PR-Branch): die erste vorhandene Datei aus
   * `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` (Reihenfolge wie bei GitHub). Zu groß oder kein UTF-8: ignoriert (leerer Text).
   * Nur bei `owners.mode` ≠ off; läuft einmal je plan-Job vor dem Agent.
   */
  private async readCodeowners(ws: { hostPath?: string | undefined }): Promise<string> {
    const say = (text: string): void => this.sender.push({ type: "message", text: `CODEOWNERS: ${text}` });
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") {
      say("kann nicht gelesen werden (kein Klon auf dem Host)");
      return "";
    }
    const git = this.deps.git ?? runGit;
    const run = (args: string[]): ReturnType<GitRunner> => this.queue.run(() => git([...SAFE_GIT_ARGS, ...args], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
    for (const path of CODEOWNERS_PATHS) {
      const spec = `refs/remotes/origin/HEAD:${path}`;
      const size = await run(["cat-file", "-s", spec]);
      if (size.code !== 0) continue;
      const bytes = Number(size.stdout.trim());
      if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_CODEOWNERS_BYTES) {
        say(`${path} ist nicht lesbar oder größer als ${MAX_CODEOWNERS_BYTES / 1024} kB und wird ignoriert`);
        return "";
      }
      const blob = await run(["cat-file", "blob", spec]);
      if (blob.code !== 0 || blob.stdout.includes("\uFFFD")) {
        say(`${path} ist nicht lesbar (kein gültiger UTF-8-Text) und wird ignoriert`);
        return "";
      }
      const parsed = parseCodeowners(blob.stdout);
      say(`${path}: ${parsed.rules.length} ${parsed.rules.length === 1 ? "Regel" : "Regeln"}${parsed.notices.length > 0 ? `, ${parsed.notices.length} Zeilen übersprungen` : ""}`);
      return blob.stdout;
    }
    return "";
  }

  /** `.quine/learnings.md` aus dem Standard-Branch (`refs/remotes/origin/HEAD`, nie Arbeitsbaum oder PR-Branch); fehlt sie oder ist sie zu groß: keine Regeln. */
  private async loadLearnings(ws: { hostPath?: string | undefined }): Promise<LearningRule[]> {
    return (await this.readLearnings(ws)) ?? [];
  }

  /** Wie `loadLearnings`, aber `undefined`, wenn die Datei nicht gelesen werden konnte (Baustein B meldet dann keine aktiven Regeln, damit der Server nichts löscht). */
  private async readLearnings(ws: { hostPath?: string | undefined }): Promise<LearningRule[] | undefined> {
    const say = (text: string): void => this.sender.push({ type: "message", text: `Learnings: ${text}` });
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") {
      say(`${LEARNINGS_PATH} kann nicht gelesen werden (kein Klon auf dem Host)`);
      return undefined;
    }
    const git = this.deps.git ?? runGit;
    const spec = `refs/remotes/origin/HEAD:${LEARNINGS_PATH}`;
    const run = (args: string[]): ReturnType<GitRunner> => this.queue.run(() => git([...SAFE_GIT_ARGS, ...args], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
    const size = await run(["cat-file", "-s", spec]);
    if (size.code !== 0) return []; // keine Datei: nichts zu sagen
    const bytes = Number(size.stdout.trim());
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_LEARNINGS_BYTES) {
      say(`${LEARNINGS_PATH} ist nicht lesbar oder größer als ${MAX_LEARNINGS_BYTES / 1024} kB und wird ignoriert`);
      return undefined;
    }
    const blob = await run(["cat-file", "blob", spec]);
    if (blob.code !== 0 || blob.stdout.includes("\uFFFD")) {
      say(`${LEARNINGS_PATH} ist nicht lesbar (kein gültiger UTF-8-Text) und wird ignoriert`);
      return undefined;
    }
    const rules = parseLearnings(blob.stdout);
    say(`${rules.length} ${rules.length === 1 ? "Regel" : "Regeln"} aus dem Standard-Branch`);
    return rules;
  }

  private async loadPromptFiles(ws: { hostPath?: string | undefined }, role: PromptRole): Promise<RoleParts> {
    // Mit Agentenbeschreibung des Servers ist der Zusatz-Prompt der des Agenten (die Übernahme hat `prompts.<rolle>` dorthin gelegt)
    const claimAgent = this.result.claim.agentOptions;
    // Der Beantworter hat keine alte Einstellung `prompts.answerer`: sein Zusatz-Prompt kommt nur vom Agenten
    const setting = claimAgent?.agentId !== undefined && typeof claimAgent.prompt === "string" ? claimAgent.prompt : role === "answerer" ? "" : (this.deps.prompts?.() ?? DEFAULT_PROMPTS)[role];
    let path = repoPromptPath(role);
    if (role === "plan-critic") {
      const chosen = await this.chooseCriticFile(ws);
      if (chosen === undefined) return { setting };
      path = chosen;
    }
    const say = (text: string): void => this.sender.push({ type: "message", text: `${PROMPTS_PREFIX} ${text}` });
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") {
      say(`${path} kann nicht gelesen werden (kein Klon auf dem Host); es gilt nur die Einstellung prompts.${role}`);
      return { setting };
    }
    const git = this.deps.git ?? runGit;
    const spec = `refs/remotes/origin/HEAD:${path}`;
    const run = (args: string[]): ReturnType<GitRunner> => this.queue.run(() => git([...SAFE_GIT_ARGS, ...args], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
    const size = await run(["cat-file", "-s", spec]);
    if (size.code !== 0) {
      say(`${path} fehlt im Standard-Branch; es gilt nur die Einstellung prompts.${role}`);
      return { setting };
    }
    const bytes = Number(size.stdout.trim());
    if (!Number.isInteger(bytes) || bytes < 0) {
      say(`${path} ist nicht lesbar und wird ignoriert`);
      return { setting };
    }
    if (bytes > MAX_REPO_PROMPT_BYTES) {
      say(`${path} ist größer als 16 kB und wird ignoriert`);
      return { setting };
    }
    const blob = await run(["cat-file", "blob", spec]);
    if (blob.code !== 0 || blob.stdout.includes("\uFFFD")) {
      say(`${path} ist nicht lesbar (kein gültiger UTF-8-Text) und wird ignoriert`);
      return { setting };
    }
    return { repo: blob.stdout, setting, ...(role === "plan-critic" ? { repoPath: path } : {}) };
  }

  /** Ergebnis des Vorschlags (`propose`), gesetzt von `runLearner` */
  private proposal: CompleteResult | undefined;
  /** Aktive Regeln des Standard-Branches, vom `analyze`-Lauf gemerkt (Baustein B); `undefined` = nicht lesbar */
  private activeRules: ActiveRuleInfo[] | undefined;

  /**
   * Lernlauf (Entscheidung 0033): `analyze` startet den Agent nur lesend (Rohdaten und vorhandene Regeln als Daten), `propose` braucht
   * keinen Agent: Der Worker schreibt `.quine/learnings.md` auf dem Learnings-Branch und pusht ihn. Gibt das `done` zurück.
   */
  private async runLearner(ws: Workspace & { id: string }, learner: NonNullable<ClaimResponse["learner"]>): Promise<DoneEvent | undefined> {
    if (learner.kind === "propose") {
      const dir = ws.hostPath;
      if (dir === undefined || dir === "") throw new Error("Das Sandbox-Plugin nennt den Ordner des Klons auf dem Host nicht (Workspace.hostPath): Der Vorschlag ist nicht möglich");
      const result = await proposeLearnings({
        dir,
        branch: learner.branch,
        remoteUrl: await this.deps.scm.cloneUrl(this.result.claim.project.repoUrl),
        auth: this.auth,
        secrets: this.allSecrets(),
        patternMode: this.deps.patternMode?.() ?? "block",
        changes: learner.changes,
        author: { name: this.deps.config.gitAuthorName, email: this.deps.config.gitAuthorEmail },
        queue: (fn) => this.queue.run(fn),
        ...(this.deps.git ? { git: this.deps.git } : {}),
      });
      if (result.kind === "pushed") {
        this.proposal = { summary: "Learnings-Vorschlag gepusht", push: { branch: learner.branch, commit: result.commit } };
        this.sender.push({ type: "message", text: `Learnings: Vorschlag auf ${learner.branch} gepusht` });
      } else {
        this.proposal = { summary: "Learnings unverändert", learning: { rules: [], notice: "unverändert" } };
        this.sender.push({ type: "message", text: "Learnings: Der Vorschlag ändert die Datei nicht; es wird nichts gepusht" });
      }
      return { type: "done", ok: true, summary: this.proposal.summary ?? "" };
    }
    // analyze: nur lesend
    await this.rememberHead(ws);
    const read = await this.readLearnings(ws);
    const existing = read ?? [];
    this.activeRules = read?.slice(0, 200).map((r) => ({ id: r.id, since: r.since, evidence: r.evidence.filter((e) => e.length <= 20).slice(0, 30), roles: [...r.roles] }));
    const prompt = learnerPrompt(learner.events, existing, undefined, learner.impact ?? []);
    return this.runAgent(prompt, ws);
  }

  /**
   * Beantworter (Entscheidung 0034, Baustein B): nur lesend. Prompt wie bei den anderen Rollen (Rollenteil, Projektwissen, Zusatz-Prompt
   * des Agenten bzw. `.quine/prompts/answerer.md`); Skills und `invokeSkills` kommen vom Agenten des Claims.
   */
  private async runAnswerer(ws: Workspace & { id: string }, info: NonNullable<ClaimResponse["answerer"]>): Promise<DoneEvent | undefined> {
    await this.rememberHead(ws);
    const loaded = await this.loadRoleParts(ws, "answerer");
    await this.loadSkills(ws, "answerer");
    const roleParts = this.withAgent(loaded);
    this.roleParts = roleParts;
    const setup = await this.prepareSandbox(ws);
    const { task, plans } = this.result.claim;
    this.sender.push({ type: "message", text: `Beantworter ${info.agent} von ${info.agents}: ${info.questions.length} ${info.questions.length === 1 ? "Frage" : "Fragen"} (Runde ${info.round})` });
    return this.runAgent(answererPrompt(task, plans, info, roleParts, setup), ws);
  }

  /**
   * Analyse-Lauf (Entscheidung 0043, Baustein C), nur Modus clean-room: nur lesend. Der Agent bekommt ausschließlich den MCP-Server des
   * Analyzer-Plugins (ohne Umgebung, nur lesende Werkzeuge); das Netz bleibt die bestehende Allowlist der Sandbox.
   */
  private async runAnalyzer(ws: Workspace & { id: string }, info: NonNullable<ClaimResponse["analyzer"]>): Promise<DoneEvent | undefined> {
    await this.rememberHead(ws);
    this.mcp = { servers: [], task: analyzerAgentServer(info.mcpServer), secrets: [] };
    this.sender.push({ type: "message", text: `Analyse (${info.mode}): höchstens ${info.maxProposals} Vorschläge, MCP-Server ${ANALYZER_SERVER_ID}` });
    return this.runAgent(analyzerPrompt({ mode: info.mode, maxProposals: info.maxProposals, mcpServerName: ANALYZER_SERVER_ID }), ws);
  }

  /**
   * Automatisierung (Entscheidung 0047, Baustein A): Der Befehl des Projekts läuft in der Sandbox auf dem Klon von main, ohne zusätzliche
   * Umgebung und mit dem Zeitlimit aus dem Claim; es läuft kein Agent. Der Worker wertet nichts aus, pusht nie und schreibt in keine Datenbank:
   * Die rohe Meldung geht mit `complete` an den Server. Ein Befehl mit Exit-Code ≠ 0 ist ein normaler Lauf (Werkzeuge melden Befunde so).
   */
  private async runAutomation(ws: Workspace & { id: string }, info: NonNullable<ClaimResult["claim"]["automation"]>): Promise<DoneEvent | undefined> {
    this.sender.push({ type: "message", text: `Automatisierung "${this.scrub(firstLine(info.name, 80))}" (${info.trigger}): ${this.scrub(firstLine(info.command, 120))}` });
    const raw = await runAutomationCommand(ws, info.command, info.timeoutMinutes * 60_000, { scrub: (t) => this.scrubPatterns(this.scrub(t)), signal: this.abortChecks.signal, onLine: (line) => this.sender.push({ type: "message", text: line }) });
    if (raw.aborted || this.cancelReason !== undefined) return undefined;
    const { aborted: _aborted, ...rest } = raw;
    this.automationRaw = rest;
    const hint = raw.hints.length === 0 ? "" : ` (Hinweis: ${raw.hints.join(", ")})`;
    this.sender.push({ type: "message", text: `Automatisierung beendet: Exit-Code ${raw.exitCode ?? "-"}, ${Math.round(raw.durationMs / 1000)} s${hint}` });
    return { type: "done", ok: true, summary: `Automatisierung "${firstLine(info.name, 80)}" ausgeführt` };
  }

  /** Ergebnis eines automation-Jobs: nur die rohe Meldung; es wird nichts gepusht */
  private automationResult(done: { summary: string }): CompleteResult {
    if (this.automationRaw === undefined) throw new Error("Die Automatisierung hat kein Ergebnis geliefert");
    return { summary: done.summary, automation: this.automationRaw };
  }

  /** Ergebnis eines analyze-Jobs: `analysis.json` roh (höchstens 200 kB, der Server prüft und entschärft); Änderungen werden verworfen, gepusht wird nie. */
  private async analyzerResult(ws: Workspace, done: { summary: string }): Promise<CompleteResult> {
    const analysis = await this.readAnalysis(ws);
    await this.discardChanges(ws);
    const counts = (analysis ?? {}) as { evidence?: unknown; proposals?: unknown };
    const n = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
    this.sender.push({ type: "message", text: analysis === undefined ? "Analyse ohne Ergebnis (analysis.json fehlt oder ist unbrauchbar)" : `Analyse fertig: ${n(counts.proposals)} Vorschlag/Vorschläge, ${n(counts.evidence)} Nachweis(e)` });
    return { summary: done.summary, ...(analysis === undefined ? {} : { analysis }) };
  }

  /** `analysis.json` wie `answers.json` mit `ws.exec` lesen; fehlt sie, ist sie zu groß oder kein JSON-Objekt: `undefined` (der Server wertet das als „kein Ergebnis“). */
  private async readAnalysis(ws: Workspace): Promise<unknown> {
    let read: { code: number; stdout: string };
    try {
      read = await ws.exec(["cat", ANALYSIS_FILE], { timeoutMs: 30_000 });
    } catch {
      return undefined;
    }
    if (read.code !== 0 || read.stdout.length > MAX_ANALYSIS_BYTES) return undefined;
    try {
      const json: unknown = JSON.parse(read.stdout);
      return typeof json === "object" && json !== null && !Array.isArray(json) ? json : undefined;
    } catch {
      return undefined;
    }
  }

  /** Ergebnis eines answerer-Jobs: `answers.json` roh (höchstens 100 kB, der Server prüft und entschärft); Änderungen werden verworfen, gepusht wird nie. */
  private async answererResult(ws: Workspace, done: { summary: string }): Promise<CompleteResult> {
    const answers = await this.readAnswers(ws);
    await this.discardChanges(ws);
    const count = Array.isArray((answers as { answers?: unknown } | undefined)?.answers) ? ((answers as { answers: unknown[] }).answers.length) : 0;
    this.sender.push({ type: "message", text: answers === undefined ? "Beantworter ohne Antworten (answers.json fehlt oder ist unbrauchbar)" : `Beantworter fertig: ${count} Antwort(en)` });
    return { summary: done.summary, ...(answers === undefined ? {} : { answers }) };
  }

  /** `answers.json` wie `questions.json` mit `ws.exec` lesen, höchstens 100 kB; fehlt sie, ist sie zu groß oder kein JSON-Objekt: `undefined` (der Server wertet das als „keine Antwort“). */
  private async readAnswers(ws: Workspace): Promise<unknown> {
    let read: { code: number; stdout: string };
    try {
      read = await ws.exec(["cat", ANSWERS_FILE], { timeoutMs: 30_000 });
    } catch {
      return undefined;
    }
    if (read.code !== 0 || read.stdout.length > MAX_ANSWERS_BYTES) return undefined;
    try {
      const json: unknown = JSON.parse(read.stdout);
      return typeof json === "object" && json !== null && Array.isArray((json as { answers?: unknown }).answers) ? json : undefined;
    } catch {
      return undefined;
    }
  }

  /** Ergebnis eines learner-Jobs: `propose` wie gemerkt, `analyze` die Datei des Agents (roh, der Server prüft); Änderungen werden verworfen, gepusht wird nie. */
  private async learnerResult(ws: Workspace, done: { summary: string }): Promise<CompleteResult> {
    if (this.result.claim.learner?.kind === "propose") return this.proposal ?? { summary: done.summary };
    const learning = await this.readLearnerResult(ws);
    await this.discardChanges(ws);
    this.sender.push({ type: "message", text: learning.notice !== undefined ? `Lernlauf ohne Regeln: ${learning.notice}` : `Lernlauf fertig: ${learning.rules.length} Regel(n) vorgeschlagen` });
    return { summary: done.summary, learning: { ...learning, ...(this.activeRules === undefined ? {} : { active: this.activeRules }) } };
  }

  /** `learnings-result.json` wie `review.json` mit `ws.exec` lesen (nie über den Host-Pfad), höchstens 200 kB, grob prüfen (Array, höchstens 50). */
  private async readLearnerResult(ws: Workspace): Promise<{ rules: unknown[]; notice?: string; matches?: unknown[]; remove?: unknown[] }> {
    let read: { code: number; stdout: string };
    try {
      read = await ws.exec(["cat", LEARNINGS_RESULT_FILE], { timeoutMs: 30_000 });
    } catch (error) {
      return { rules: [], notice: `Das Ergebnis des Lernlaufs war nicht lesbar: ${firstLine(describeError(error), 200)}` };
    }
    if (read.code !== 0) return { rules: [], notice: "Der Agent hat kein Ergebnis geschrieben (.quine/learnings-result.json fehlt)." };
    if (read.stdout.length > 200_000) return { rules: [], notice: "Die Datei .quine/learnings-result.json ist zu groß (über 200 kB) und wurde nicht gelesen." };
    let json: unknown;
    try {
      json = JSON.parse(read.stdout);
    } catch {
      return { rules: [], notice: "Die Datei .quine/learnings-result.json ist kein gültiges JSON." };
    }
    const rules = typeof json === "object" && json !== null ? (json as { rules?: unknown }).rules : undefined;
    if (!Array.isArray(rules)) return { rules: [], notice: "Die Datei .quine/learnings-result.json hat kein Feld \"rules\" (Liste)." };
    if (rules.length > 50) return { rules: [], notice: "Die Datei .quine/learnings-result.json nennt mehr als 50 Regeln und wird nicht gelesen." };
    // Baustein B: Einordnung und Entfernen sind optional; was kein Array ist, fehlt einfach (der Server prüft jede Zuordnung einzeln)
    const extra = json as { matches?: unknown; remove?: unknown };
    return { rules, ...(Array.isArray(extra.matches) ? { matches: extra.matches.slice(0, 500) } : {}), ...(Array.isArray(extra.remove) ? { remove: extra.remove.slice(0, 50) } : {}) };
  }

  /** Standard-Schwerpunkt des Prüfers, wenn das Repo keine Datei für ihn hat (gesetzt von `chooseCriticFile`) */
  private criticFocus: string | undefined;

  /** Angaben zum Prüfer für den Prompt (nur plan-review-Jobs) */
  private planReviewInfo(): { number: number; total: number; round: number; planId: string; focus?: string; splitText?: string; check?: boolean; variant?: { number: number; total: number } } | undefined {
    const info = this.result.claim.planReview;
    if (!info) return undefined;
    return { number: info.critic, total: info.critics, round: info.round, planId: info.planId, ...(info.splitText === undefined ? {} : { splitText: info.splitText }), ...(info.check === true ? { check: true } : {}), ...(info.variant === undefined || info.variant < 1 ? {} : { variant: { number: info.variant, total: Math.max(info.variants ?? info.variant, info.variant) } }), ...(this.criticFocus === undefined ? {} : { focus: this.criticFocus }) };
  }

  /**
   * Prüfer des Plans (0029 C): Welche Datei `.quine/prompts/plan-critic-<name>.md` gehört zu diesem Prüfer? Die Namen kommen aus dem
   * Standard-Branch (`refs/remotes/origin/HEAD`, nie Arbeitsbaum); Prüfer n bekommt die n-te Datei nach Name, sonst einen
   * Standard-Schwerpunkt (`criticFocus`). Gibt den Pfad zurück oder `undefined` (dann gilt nur der Standard-Schwerpunkt und die Einstellung).
   */
  private async chooseCriticFile(ws: { hostPath?: string | undefined }): Promise<string | undefined> {
    const number = this.result.claim.planReview?.critic ?? 1;
    const say = (text: string): void => this.sender.push({ type: "message", text: `${PROMPTS_PREFIX} ${text}` });
    const fallback = (files: readonly string[], why: string): undefined => {
      this.criticFocus = criticAssignment(files, number).focus;
      say(`${why}; Prüfer ${number} prüft mit dem Schwerpunkt „${this.criticFocus ?? "allgemein"}“`);
      return undefined;
    };
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") return fallback([], `${PROMPTS_DIR}/plan-critic-*.md kann nicht gelesen werden (kein Klon auf dem Host)`);
    const git = this.deps.git ?? runGit;
    const listed = await this.queue.run(() => git([...SAFE_GIT_ARGS, "ls-tree", "--name-only", "-z", "refs/remotes/origin/HEAD", `${PROMPTS_DIR}/`], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
    const names = listed.code === 0 ? listed.stdout.split("\0").map((n) => n.slice(PROMPTS_DIR.length + 1)).filter((n) => n !== "") : [];
    const picked = criticAssignment(names, number);
    if (picked.file === undefined) {
      this.criticFocus = picked.focus;
      say(`keine Datei für Prüfer ${number} im Standard-Branch; Schwerpunkt „${picked.focus ?? "allgemein"}“`);
      return undefined;
    }
    return `${PROMPTS_DIR}/${picked.file}`;
  }

  /**
   * Skills aus dem Repo (Entscheidung 0029, Baustein B): Namen im Standard-Branch (`refs/remotes/origin/HEAD` des Klons auf dem Host,
   * `.claude/skills/<name>/SKILL.md`, nie Arbeitsbaum oder PR-Branch) geschnitten mit `skills.<rolle>`. Das Ergebnis geht als
   * `AgentTask.skills` an jeden Lauf des Jobs. Ohne Klon auf dem Host, bei unlesbarem Standard-Branch oder unlesbarer Einstellung
   * gilt `none` (fail closed: nie Skills aus dem PR-Branch). Fehlende gewünschte Skills sind nur ein Hinweis im Live-Log.
   * Läuft vor dem Agent, einmal je Job.
   */
  private async loadSkills(ws: { hostPath?: string | undefined }, role: PromptRole): Promise<void> {
    const say = (text: string): void => this.sender.push({ type: "message", text: `${SKILLS_PREFIX} ${text}` });
    const claimAgent = this.result.claim.agentOptions;
    const rule = claimAgent?.agentId !== undefined && typeof claimAgent.skills === "string" ? parseSkillRule(claimAgent.skills) : role === "answerer" ? DEFAULT_SKILL_RULE : (this.deps.skills?.() ?? DEFAULT_SKILLS)[role];
    this.skillNames = [];
    this.skillInvoke = [];
    const wanted = role === "answerer" ? [] : (this.deps.skillInvoke?.() ?? DEFAULT_SKILL_INVOKE)[role];
    const none = (why: string): void => {
      this.skills = { task: { mode: "none" } };
      say(`keine; ${why}`);
      if (wanted.length > 0) say(`Aufruf übersprungen (${wanted.join(", ")}): keine Skills verfügbar`);
    };
    if (rule.mode === "none" && !rule.invalid) return none(`skills.${role} = none`);
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") return none("kein Klon auf dem Host, der Standard-Branch ist nicht lesbar");
    const git = this.deps.git ?? runGit;
    const run = (args: string[]): ReturnType<GitRunner> => this.queue.run(() => git([...SAFE_GIT_ARGS, ...args], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
    // Skills der Sammlung (Entscheidung 0036 D), die der Claim nennt; ohne sie bleibt alles wie bisher
    const candidates = rule.mode === "list" ? (claimAgent?.collection ?? []) : [];
    try {
      let sha = "";
      let available: string[] = [];
      let mainAvailable: string[] = [];
      const extraInfo = new Map<string, { repo: string; dir: string; path: string; tree: string }>();
      const notes: string[] = [];
      const repoProblem = async (): Promise<string | undefined> => {
        const head = await run(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]);
        sha = head.stdout.trim();
        if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) return "der Standard-Branch (origin/HEAD) ist im Klon nicht lesbar";
        const paths = this.deps.skillPaths?.() ?? [...DEFAULT_SKILLS_PATHS];
        if (paths.length === 0) return "skills.paths ist leer oder nicht lesbar";
        const trees: Record<string, string> = {};
        for (const path of paths) {
          const tree = await run(["ls-tree", "-r", "-z", sha, "--", path]);
          if (tree.code !== 0) return `${path} im Standard-Branch ist nicht lesbar`;
          trees[path] = tree.stdout;
        }
        const found = skillSources(paths, trees);
        available = found.available;
        notes.push(...found.notes);
        await this.reportSkills(found.available, paths, sha);
        // Weitere Repos (Entscheidung 0039): ihre Skills kommen dazu, bei gleichem Namen gewinnt das Haupt-Repo
        mainAvailable = found.available;
        if (this.extraClones.size > 0) {
          const more = await this.extraSkillCandidates(paths, found.available);
          for (const [name, info] of more.found) extraInfo.set(name, info);
          notes.push(...more.notes);
          available = [...new Set([...found.available, ...more.found.keys()])].sort();
        }
        return undefined;
      };
      const problem = await repoProblem();
      // Ohne lesbaren Standard-Branch gilt für Repo-Skills none (fail closed); Skills der Sammlung brauchen ihn nicht
      if (problem !== undefined && candidates.length === 0) return none(problem);
      if (problem !== undefined) {
        sha = "";
        available = [];
        notes.push(`Repo: ${problem}; Skills aus dem Repo werden übergangen`);
      }
      const plan = rule.mode === "list" ? planSources(rule.refs ?? rule.names.map((name) => ({ name })), available, candidates) : { repo: rule.names, quine: [], notes: [] };
      const repoRule: SkillRule = rule.mode === "list" ? { ...rule, names: plan.repo } : rule;
      const onlyCollection = rule.mode === "list" && plan.repo.length === 0 && plan.quine.length > 0;
      const resolved = onlyCollection || sha === "" ? { task: { mode: "none" } as NonNullable<AgentTask["skills"]>, notes: [] as string[] } : resolveSkills(role, repoRule, available);
      const collection: VerifiedSkill[] = [];
      const api = this.deps.api;
      for (const c of plan.quine) {
        try {
          if (api.fetchSkill === undefined) throw new Error("Der Server-Client kann die Sammlung nicht laden");
          collection.push(verifyDownload(await api.fetchSkill(c.name, c.stand), c));
        } catch (error) {
          notes.push(`Skill ${c.name} (quine:${c.name}) übersprungen: ${error instanceof Error ? error.message.slice(0, 120) : "Fehler"}`);
        }
      }
      const repoNames = resolved.task.mode === "list" ? (resolved.task.names ?? []) : resolved.task.mode === "all" ? available : [];
      // Skills aus weiteren Repos gehen wie die der Sammlung als geprüfte Dateien an den Agent (das Plugin liest nur den Klon des Haupt-Repos)
      const fromExtra = repoNames.filter((n) => extraInfo.has(n) && !mainAvailable.includes(n));
      for (const n of fromExtra) {
        try {
          collection.push(await this.readExtraSkill(n, extraInfo.get(n) as NonNullable<ReturnType<typeof extraInfo.get>>));
        } catch (error) {
          notes.push(`Skill ${n} (Repo ${extraInfo.get(n)?.repo ?? "?"}) übersprungen: ${error instanceof Error ? error.message.slice(0, 120) : "Fehler"}`);
        }
      }
      const names = [...repoNames.filter((n) => !fromExtra.includes(n)), ...collection.map((c) => c.name)];
      const task: NonNullable<AgentTask["skills"]> = collection.length === 0 ? resolved.task : { mode: "list", names };
      this.skills = { task, dir, ...(sha === "" ? {} : { sha }), collection };
      this.skillNames = names;
      // Ausdrücklicher Aufruf (`skills.<rolle>.invoke`): nur Skills, die erlaubt UND vorhanden sind; Reihenfolge der Einstellung
      this.skillInvoke = wanted.filter((n) => SKILL_NAME.test(n) && names.includes(n));
      for (const n of wanted.filter((w) => !this.skillInvoke.includes(w))) say(`Aufruf übersprungen: ${n} ist nach skills.${role} nicht erlaubt bzw. im Standard-Branch nicht vorhanden`);
      for (const note of [...notes, ...plan.notes, ...resolved.notes]) say(note);
      if (collection.length > 0) say(`aus der Sammlung: ${collection.map((c) => `${c.name}@${c.stand}`).join(", ")}`);
    } catch (error) {
      none(`Lesen des Standard-Branches fehlgeschlagen (${error instanceof Error ? error.message.slice(0, 120) : "Fehler"})`);
    }
  }

  /** Skills der weiteren Repos (Standard-Branch je Klon); bei gleichem Namen gewinnt das Haupt-Repo (Hinweis im Live-Log) */
  private async extraSkillCandidates(paths: readonly string[], mainNames: readonly string[]): Promise<{ found: Map<string, { repo: string; dir: string; path: string; tree: string }>; notes: string[] }> {
    const git = this.deps.git ?? runGit;
    const perRepo: { repo: string; names: string[] }[] = [{ repo: this.mainRepoId(), names: [...mainNames] }];
    const infos = new Map<string, { repo: string; dir: string; path: string; tree: string }>();
    const nameNotes: string[] = [];
    for (const [repo, dir] of this.extraClones) {
      const trees: Record<string, string> = {};
      for (const path of paths) {
        const r = await this.queue.run(() => git([...SAFE_GIT_ARGS, "ls-tree", "-r", "-z", "refs/remotes/origin/HEAD", "--", path], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
        if (r.code === 0) trees[path] = r.stdout;
      }
      const found = skillSources(paths, trees);
      perRepo.push({ repo, names: found.available });
      for (const n of found.available) {
        const path = found.sources[n] as string;
        infos.set(`${repo}\u0000${n}`, { repo, dir, path, tree: trees[path] ?? "" });
      }
      nameNotes.push(...found.notes.map((t) => `${repo}: ${t}`));
    }
    const merged = mergeRepoNames("Skill", perRepo);
    const result = new Map<string, { repo: string; dir: string; path: string; tree: string }>();
    for (const [name, repo] of Object.entries(merged.winners)) {
      const info = infos.get(`${repo}\u0000${name}`);
      if (info !== undefined) result.set(name, info);
    }
    return { found: result, notes: [...nameNotes, ...merged.notes] };
  }

  /** Liest die Dateien eines Skills aus dem Standard-Branch eines weiteren Repos; ungültige Pfade, zu viele oder zu große Dateien: Fehler */
  private async readExtraSkill(name: string, info: { repo: string; dir: string; path: string; tree: string }): Promise<VerifiedSkill> {
    const entries = skillFilesFromLsTree(info.tree, info.path, name);
    if (entries.length === 0 || entries.length > COLLECTION_MAX_FILES) throw new Error("Zahl der Dateien ungültig");
    const gitBuffer = this.deps.gitBuffer ?? runGitBuffer;
    const files: VerifiedSkill["files"] = [];
    let bytes = 0;
    for (const e of entries) {
      if (!safeSkillPath(e.path) || !/^[0-9a-f]{40,64}$/.test(e.blob)) throw new Error("ungültiger Dateipfad");
      const r = await this.queue.run(() => gitBuffer([...SAFE_GIT_ARGS, "cat-file", "blob", e.blob], { cwd: info.dir, env: baseGitEnv(), timeoutMs: 60_000, maxBuffer: COLLECTION_MAX_BYTES + 1 }));
      if (r.code !== 0 || r.overflow) throw new Error("Datei nicht lesbar");
      bytes += r.stdout.length;
      if (bytes > COLLECTION_MAX_BYTES) throw new Error("zu groß");
      files.push({ path: e.path, data: r.stdout, exec: e.exec });
    }
    if (!files.some((f) => f.path === "SKILL.md")) throw new Error("SKILL.md fehlt");
    return { name, stand: `repo:${info.repo}`, files };
  }

  private mainRepoId(): string {
    return this.repos?.find((r) => r.main)?.id ?? "main";
  }

  /**
   * Agent-Definitionen (`.claude/agents/`) aller Repos (Entscheidung 0039): Die CLI liest sie aus dem Arbeitsbaum des Haupt-Repos; die der
   * weiteren Repos werden dorthin kopiert, wenn der Name dort fehlt (das Haupt-Repo gewinnt) und stehen in `.git/info/exclude`.
   */
  private async loadRepoAgents(ws: Workspace & { hostPath?: string | undefined }): Promise<void> {
    if (this.repos === undefined || this.extraClones.size === 0) return;
    const say = (text: string): void => this.sender.push({ type: "message", text: `Agents: ${text}` });
    const git = this.deps.git ?? runGit;
    const names = async (dir: string): Promise<string[]> => {
      const r = await this.queue.run(() => git([...SAFE_GIT_ARGS, "ls-tree", "-r", "-z", "refs/remotes/origin/HEAD", "--", AGENTS_DIR], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
      return r.code === 0 ? agentNamesFromLsTree(r.stdout) : [];
    };
    const perRepo = [{ repo: this.mainRepoId(), names: ws.hostPath ? await names(ws.hostPath) : [] }];
    for (const [repo, dir] of this.extraClones) perRepo.push({ repo, names: await names(dir) });
    const merged = mergeRepoNames("Agent", perRepo);
    for (const n of merged.notes) say(n);
    const copied: string[] = [];
    for (const [name, repo] of Object.entries(merged.winners)) {
      if (repo === this.mainRepoId()) continue;
      const from = `${repoPath(this.repos, repo)}/${AGENTS_DIR}/${name}.md`;
      const to = `${AGENTS_DIR}/${name}.md`;
      const r = await ws.exec(["bash", "-c", `mkdir -p ${AGENTS_DIR} && cp -n "$0" "$1" && printf '%s\\n' "/$1" >> .git/info/exclude`, from, to], { timeoutMs: 30_000 });
      if (r.code === 0) copied.push(`${name} (${repo})`);
      else say(`${name} aus ${repo} konnte nicht bereitgestellt werden`);
    }
    if (copied.length > 0) say(`aus weiteren Repos: ${copied.join(", ")}`);
  }

  /** Meldet die gefundenen Skills dem Server (Abgleich je Projekt); Fehler (auch 404 älterer Server) sind höchstens eine Zeile im Live-Log */
  private async reportSkills(names: string[], paths: string[], sha: string): Promise<void> {
    const report = this.deps.api.reportSkills;
    if (report === undefined) return;
    try {
      await report.call(this.deps.api, this.jobId, this.lockToken, { names, paths, sha });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return;
      this.sender.push({ type: "message", text: `${SKILLS_PREFIX} Meldung an den Server fehlgeschlagen (${error instanceof Error ? error.message.slice(0, 120) : "Fehler"})` });
    }
  }

  /**
   * Vor jedem Lauf des Agents: `SKILLS_REF` im Klon auf den festgehaltenen Standard-Branch setzen. Der Agent des vorigen Laufs kann
   * Referenzen im Klon geändert haben; das Plugin liest die Skills nur von `SKILLS_REF`. Scheitert das Setzen, gilt für diesen Lauf `none`.
   */
  private async skillsForRun(): Promise<AgentTask["skills"]> {
    const { task, dir, sha, collection } = this.skills;
    if (task.mode === "none" || dir === undefined) return { mode: "none" };
    const git = this.deps.git ?? runGit;
    // Beide Referenzen werden vor jedem Lauf neu gesetzt: der Agent des vorigen Laufs kann sie im Klon geändert haben
    if (sha !== undefined) {
      const r = await this.queue.run(() => git([...SAFE_GIT_ARGS, "update-ref", SKILLS_REF, sha], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 })).catch(() => undefined);
      if (r?.code !== 0) {
        this.sender.push({ type: "message", text: `${SKILLS_PREFIX} keine; ${SKILLS_REF} lässt sich im Klon nicht setzen` });
        return { mode: "none" };
      }
    }
    const verified = collection ?? [];
    try {
      await this.queue.run(() => writeCollectionRef(git, dir, verified, baseGitEnv()));
    } catch {
      this.sender.push({ type: "message", text: `${SKILLS_PREFIX} keine; ${COLLECTION_REF} lässt sich im Klon nicht setzen` });
      return { mode: "none" };
    }
    return task;
  }

  /**
   * Vor dem Agent (build/fix mit Klon auf dem Host, Entscheidung 0026): `HEAD` (Startstand) und `refs/remotes/origin/HEAD`
   * (Standard-Branch) als Commit-IDs festhalten. Danach kann der Agent die Referenzen im Klon beliebig ändern; Prüfungen, Patch
   * und Sicherung benutzen nur diese Werte.
   */
  private async captureBase(ws: { hostPath?: string | undefined }): Promise<void> {
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") return;
    const git = this.deps.git ?? runGit;
    const resolve = async (ref: string, what: string): Promise<string> => {
      const r = await this.queue.run(() => git([...SAFE_GIT_ARGS, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
      const sha = r.stdout.trim();
      if (r.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`${what} ist im Klon nicht lesbar; der Lauf wird nicht gestartet`);
      return sha;
    };
    const startSha = await resolve("HEAD", "Der Startstand des Klons");
    const defaultSha = await resolve("refs/remotes/origin/HEAD", "Der Standard-Branch (origin/HEAD)");
    this.base = { startSha, defaultSha };
  }

  /**
   * Vor dem Agent (nur `build` mit Klon auf dem Host): Startstand merken und den Stand eines früheren Laufs übernehmen
   * (Entscheidung 0019, Baustein C, Punkt 5). Gibt zurück, ob etwas übernommen wurde. Scheitert das Übernehmen, bleibt der
   * Arbeitsordner unverändert, der Branch bleibt stehen und die Sicherung ist für diesen Lauf aus.
   */
  private async prepareSnapshots(ws: (Workspace & { id: string }) | undefined, remoteUrl: string): Promise<boolean> {
    const dir = ws?.hostPath;
    if (dir === undefined || dir === "") return false;
    const { task } = this.result.claim;
    const job = this;
    const snapshotter = new Snapshotter({
      dir,
      remoteUrl,
      auth: this.auth,
      // Getter: ein später erneuerter Wert (credentials.refreshed) gilt auch für Zwischen-Snapshots
      get secrets() {
        return job.allSecrets();
      },
      taskId: task.id,
      maxBytes: this.deps.config.patchMaxBytes,
      author: { name: this.deps.config.gitAuthorName, email: this.deps.config.gitAuthorEmail },
      ...(this.base ? { startSha: this.base.startSha } : {}),
      intervalMs: () => this.deps.snapshotIntervalMs?.() ?? 0,
      patternMode: () => this.deps.patternMode?.() ?? "block",
      queue: this.queue,
      git: this.deps.git,
      gitBuffer: this.deps.gitBuffer,
      log: this.deps.log,
      notify: (text) => this.sender.push({ type: "message", text }),
    });
    this.snapshotter = snapshotter;
    await snapshotter.init();
    const files = await snapshotter.restore();
    if (files > 0) this.sender.push({ type: "message", text: `Stand eines früheren Laufs übernommen (${files} ${files === 1 ? "Datei" : "Dateien"})` });
    return files > 0;
  }

  /**
   * Aufräumen: Nach erfolgreichem Build (der Server hat den PR geöffnet) und beim Abbruch der Aufgabe wird `quine-wip/<taskId>`
   * gelöscht. Bei `lock-lost` nicht (ein anderer Worker kann den Job haben), bei gescheiterten Läufen bewusst nicht
   * (der nächste Versuch macht damit weiter). Fehler ändern den Ausgang nicht.
   */
  private async cleanupSnapshot(outcome: JobOutcome): Promise<void> {
    const done = outcome.kind === "completed" || (outcome.kind === "cancelled" && outcome.reason === "server-cancel");
    if (done) await this.snapshotter?.deleteBranch();
  }

  /** Zeitlimit ab Start des Agents (Entscheidung 0019, Punkt 5): bei Ablauf `adapter.cancel`, der Lauf scheitert mit einer klaren Meldung. */
  private startTimeout(): void {
    const ms = this.deps.timeoutMs?.();
    if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return;
    this.timeoutMs = ms;
    this.timeoutTimer = setTimeout(() => {
      this.timeoutTimer = undefined;
      this.deps.log.warn("Zeitlimit des Agent-Laufs erreicht", { runId: this.runId, minuten: Math.round(ms / 60_000) });
      this.requestCancel("timeout");
    }, ms);
    this.timeoutTimer.unref?.();
  }

  private clearTimeoutTimer(): void {
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer);
    this.timeoutTimer = undefined;
  }

  /** Hat der Server den Lauf abgebrochen oder ist die Sperre verloren? (Gesondert, weil sich das während eines `await` ändern kann.) */
  private cancelledByServer(): CancelReason | undefined {
    return this.cancelReason === "server-cancel" || this.cancelReason === "lock-lost" ? this.cancelReason : undefined;
  }

  // ---- Ergebnis ----------------------------------------------------------

  private async finish(ws: (Workspace & { id: string }) | undefined, done: Extract<AgentEvent, { type: "done" }> | undefined, runError: unknown): Promise<JobOutcome> {
    const early = this.cancelledByServer();
    if (early !== undefined) return { kind: "cancelled", reason: early };
    if (this.limit) return { kind: "limit" };

    let error: string | undefined;
    if (this.cancelReason === "shutdown") error = "Worker wurde beendet";
    else if (this.cancelReason === "timeout") error = `Zeitlimit erreicht (${Math.max(1, Math.round((this.timeoutMs ?? 0) / 60_000))} min, Einstellung agent.timeoutMs)`;
    else if (runError !== undefined) error = `Fehler im Worker: ${firstLine(describeError(runError))}`;
    else if (done === undefined) error = "Der Agent hat den Lauf ohne done-Ereignis beendet";
    else if (!done.ok) error = done.summary;
    else if (this.checksFailure !== undefined && this.merge === undefined) error = this.checksTail === undefined ? this.checksFailure : `${this.checksFailure}\n\n${this.checksTail}`; // beim Konfliktlauf: „nicht gelöst“ statt Fehlschlag

    let result: CompleteResult | undefined;
    if (error === undefined && done !== undefined && ws !== undefined) {
      try {
        result = await this.successResult(ws, done);
        // Plan-Abgleich: nur zusammen mit einem Push des ersten Baus (der Claim hat ihn verlangt, sonst bleibt `this.planCheck` leer)
        if (this.planCheck !== undefined && result.push !== undefined && result.fixOutcome === undefined) result = { ...result, planCheck: this.planCheck };
      } catch (e) {
        error = describeError(e);
      }
    }

    // Gescheiterter Build: Änderungen als Patch sichern, bevor die Sandbox verschwindet (Entscheidung 0019). Die Hinweise
    // dazu kommen vor dem flush() ins Live-Log. Ebenso bei einem verworfenen Lauf (Branch bewegt): der Patch ist das Einzige, was bleibt.
    if (error !== undefined || this.branchMovedResult) await this.savePatch(ws);

    // Alles, was bisher gesammelt wurde (auch die file_change-Ereignisse), zuerst: Reihenfolge im Live-Log.
    await this.sender.flush();
    const late = this.cancelledByServer(); // kann sich während flush() geändert haben
    if (late !== undefined) return { kind: "cancelled", reason: late };

    const { job } = this.result.claim;
    if (error === undefined) {
      const reported = await this.report(() => this.deps.api.complete(job.id, this.lockToken, result));
      if (reported.status === "ok") return { kind: "completed" };
      if (reported.status === "lock-lost") return { kind: "cancelled", reason: "lock-lost" };
      if (reported.status === "unreachable") return { kind: "unreported", error: undefined };
      error = reported.message; // der Server hat das Ergebnis abgelehnt (400/422), z. B. einen ungültigen Plan oder ein PR-Fehler
      await this.savePatch(ws);
      await this.sender.flush();
      const afterPatch = this.cancelledByServer();
      if (afterPatch !== undefined) return { kind: "cancelled", reason: afterPatch };
    }
    const message = this.checksTail !== undefined && error.endsWith(this.checksTail) ? `${firstLine(error)}\n\n${this.checksTail}` : firstLine(error); // der Fehlerkommentar bekommt das Ende der Prüfausgabe (mehrzeilig)
    const noRetry = this.checksNoChange && this.merge === undefined && error === this.checksFailure;
    const reported = await this.report(() => this.deps.api.fail(job.id, this.lockToken, message, noRetry ? false : undefined));
    if (reported.status === "lock-lost") return { kind: "cancelled", reason: "lock-lost" };
    if (reported.status !== "ok") return { kind: "unreported", error: message };
    return { kind: "failed", error: message, retry: (reported.value as { retry?: boolean } | undefined)?.retry };
  }

  /**
   * Misst die Merge-Basis (Stand von main), wenn der Server noch keinen Stand kennt (`baselineNeeded`): Basis auschecken, nur die
   * Prüfungen ohne Bericht des Kopfs messen, den Kopf wiederherstellen. Nur bei sauberem Baum; jeder Fehler vor dem Wechsel heißt
   * „keine Basis“. Gelingt die Wiederherstellung nicht, bricht der Lauf ab (kein Push eines falschen Stands).
   */
  private async measureBaseline(ws: Workspace & { id: string }, settings: QualitySettings, run: (command: string, timeoutMs: number) => Promise<ChecksRun>, headSha: string, say: (text: string) => void): Promise<{ sha: string; measures: Measure[] } | undefined> {
    const out = async (command: string): Promise<string> => {
      const r = await run(command, 60_000);
      return r.ok ? (r.tail.split(/\r?\n/, 1)[0]?.trim() ?? "") : "";
    };
    let base: string;
    let ref: string;
    try {
      base = await out("git merge-base HEAD refs/remotes/origin/HEAD");
      if (!/^[0-9a-f]{40,64}$/.test(base) || base === headSha) return undefined;
      const dirty = await run("git status --porcelain --untracked-files=no", 60_000);
      if (!dirty.ok || dirty.tail.trim() !== "") return undefined;
      const branch = await out("git symbolic-ref -q --short HEAD");
      ref = branch !== "" ? branch : headSha;
      if ((await run(`git checkout -q --detach ${base}`, 120_000)).ok !== true) {
        await run(`git checkout -q ${ref}`, 120_000);
        return undefined;
      }
    } catch {
      return undefined;
    }
    let measures: Measure[] = [];
    try {
      say("misst die Merge-Basis");
      measures = await runScorecard({ settings, run, dir: ws.hostPath, baseline: true, cancelled: () => this.cancelReason !== undefined || this.limit, say });
    } catch {
      measures = [];
    } finally {
      const back = await run(`git checkout -q ${ref}`, 120_000).catch(() => undefined);
      const now = back?.ok === true ? await out("git rev-parse HEAD").catch(() => "") : "";
      if (now !== headSha) throw new BaselineRestoreError();
    }
    return measures.length > 0 && this.cancelReason === undefined ? { sha: base, measures } : undefined;
  }

  /**
   * Qualitäts-Scorecard (`quality.scorecard`, Standard aus): misst in der Sandbox die Rohwerte und meldet sie dem Server, der sie
   * bewertet. Jeder Fehler wird nur geloggt; Lauf und Ergebnis bleiben unverändert (die Scorecard ist nur Messung). Aus: kein
   * Befehl wird gestartet. Ausgaben werden entschärft (`scrub`) und gekürzt.
   */
  private async runQuality(ws: (Workspace & { id: string }) | undefined): Promise<void> {
    const settings = this.deps.quality?.();
    if (!ws || !settings?.enabled || !this.deps.api.scorecard) return;
    const say = (text: string): void => this.sender.push({ type: "message", text: `Scorecard: ${this.scrub(text)}` });
    try {
      const run = (command: string, timeoutMs: number): Promise<ChecksRun> => runChecks(ws, command, timeoutMs, () => undefined, { scrub: (t) => this.scrub(t), signal: this.abortChecks.signal });
      const head = await run("git rev-parse HEAD", 60_000);
      const sha = head.tail.split(/\r?\n/, 1)[0]?.trim() ?? "";
      if (!/^[0-9a-f]{40,64}$/.test(sha)) {
        say("kein Commit erkennbar, nichts gemessen");
        return;
      }
      say("läuft");
      const measures = await runScorecard({ settings, run, dir: ws.hostPath, cancelled: () => this.cancelReason !== undefined || this.limit, say });
      if (measures.length === 0 || this.cancelReason !== undefined) return;
      const clean = (m: (typeof measures)[number]) => ({
        ...m,
        ...(m.detail === undefined ? {} : { detail: this.scrub(m.detail).slice(0, 500) }),
        ...(m.items === undefined ? {} : { items: m.items.map((i) => this.scrub(i).slice(0, 200)) }),
        // Rohausgabe des Audit-Befehls: Secrets schwärzen, nie kürzen (eine gekürzte Liste wäre keine Befundliste; zu lange meldet der Messer als abgeschnitten)
        ...(m.output === undefined ? {} : { output: this.scrubPatterns(this.scrub(m.output)) }),
      });
      const baseline = this.result.claim.baselineNeeded === true ? await this.measureBaseline(ws, settings, run, sha, say) : undefined;
      try {
        await this.deps.api.scorecard.call(this.deps.api, this.jobId, this.lockToken, { headSha: sha, checks: measures.map(clean), ...(baseline ? { baseline: { sha: baseline.sha, checks: baseline.measures.map(clean) } } : {}) });
      } catch (error) {
        // Ältere Server kennen die Route nicht (404): still weitermachen. Sonst nur ein Hinweis, nie ein Abbruch des Laufs.
        if (!(error instanceof HttpError && error.status === 404)) say(`Der Server hat die Werte nicht angenommen (${this.scrub(firstLine(describeError(error), 120))})`);
      }
    } catch (error) {
      if (error instanceof BaselineRestoreError) throw error; // der Klon steht nicht mehr auf dem Kopf: nicht pushen
      this.deps.log.warn("Qualitäts-Scorecard fehlgeschlagen", { runId: this.runId, message: this.scrub(firstLine(describeError(error))) });
      say("nicht gemessen");
    }
  }

  /**
   * Sammelt die Artefakte (`artifacts.paths`) aus dem Klon und lädt sie hoch. Nur bei `build` mit gesetzten Mustern und wenn das
   * Sandbox-Plugin den Klon nennt. Jeder Fehler wird nur geloggt und ins Live-Log gemeldet; Lauf und Ergebnis bleiben unverändert.
   * Beim Beenden des Workers höchstens `SHUTDOWN_PATCH_MS`. Nicht, wenn der Server den Lauf abgebrochen hat oder ein Limit greift.
   */
  private async saveArtifacts(ws: (Workspace & { id: string }) | undefined): Promise<void> {
    const dir = ws?.hostPath;
    if (this.result.claim.run.phase !== "build" || dir === undefined || dir === "") return;
    const previewSettings = this.deps.preview?.();
    const previewOn = previewSettings?.enabled === true;
    const setting = this.deps.artifactGlobs?.() ?? (previewOn ? { globs: [] } : undefined);
    if (!setting) return;
    if (setting.error !== undefined) {
      this.sender.push({ type: "message", text: `Artefakte nicht gesammelt: ${setting.error}` });
      if (!previewOn) return;
      setting.globs = [];
    }
    if ((setting.globs.length === 0 && !previewOn) || !this.deps.api.artifacts) return;
    if (this.cancelledByServer() !== undefined || this.limit) return;
    const state = { abandoned: false };
    const notice = (text: string): void => {
      if (!state.abandoned) this.sender.push({ type: "message", text });
    };
    const api = this.deps.api.artifacts.bind(this.deps.api);
    const work = (async (): Promise<void> => {
      const preview = previewOn && previewSettings && ws ? await this.makePreview(ws, previewSettings, notice) : undefined;
      const collected = await collectArtifacts({
        dir,
        globs: setting.globs,
        ...(preview ? { extraFiles: preview } : {}),
        maxBytes: this.deps.config.artifactMaxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES,
        maxFiles: MAX_ARTIFACT_FILES,
        secrets: this.allSecrets(),
        log: this.deps.log,
      });
      for (const text of collected.notices) notice(this.scrub(text));
      if (!collected.zip || state.abandoned) return;
      const zip = collected.zip;
      const uploaded = await this.report(() => api(this.jobId, this.lockToken, zip));
      if (state.abandoned) return;
      if (uploaded.status === "ok") notice(`Artefakte hochgeladen (${collected.files} ${collected.files === 1 ? "Datei" : "Dateien"}, ${megabytes(collected.bytes)})`);
      else if (uploaded.status === "lock-lost") this.requestCancel("lock-lost");
      else if (uploaded.status === "rejected") {
        this.deps.log.warn("Der Server hat die Artefakte abgelehnt", { runId: this.runId, message: this.scrub(firstLine(uploaded.message)) });
        notice(uploaded.httpStatus === 413 ? "Artefakte zu groß für den Server" : "Der Server hat die Artefakte abgelehnt");
      }
    })().catch((error: unknown) => {
      this.deps.log.warn("Artefakte konnten nicht gesammelt werden", { runId: this.runId, message: this.scrub(firstLine(describeError(error))) });
      notice("Artefakte konnten nicht gesammelt werden");
    });
    if (this.cancelReason !== "shutdown") return work;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        state.abandoned = true;
        this.deps.log.warn("Artefakte beim Beenden nicht rechtzeitig hochgeladen", { runId: this.runId });
        resolve();
      }, SHUTDOWN_PATCH_MS);
    });
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Vorschau je PR (`preview.*`): Routen aus den geänderten Dateien, Server und Browser in der Sandbox, Bilder und Manifest als
   * zusätzliche Dateien für den Satz der Artefakte. Jeder Fehler ergibt nur einen Hinweis; das Ergebnis des Laufs bleibt unverändert.
   */
  private async makePreview(ws: Workspace & { id: string }, settings: PreviewSettings, notice: (text: string) => void): Promise<{ path: string; data: Buffer }[] | undefined> {
    try {
      for (const text of settings.notices) notice(`Vorschau: ${text}`);
      if (this.cancelReason !== undefined || this.limit) return undefined;
      if (settings.command === "") {
        notice("Vorschau nicht erstellt: preview.command ist leer");
        return undefined;
      }
      const changed = await changedForPreview(ws);
      const { routes, dropped } = resolveRoutes(settings.rules, changed);
      if (routes.length === 0) {
        notice("Vorschau übersprungen: keine geänderte Datei passt zu einer Route");
        return undefined;
      }
      if (dropped > 0) notice(`Vorschau: ${dropped} Routen über der Grenze werden übergangen`);
      let login: { user: string; password: string } | undefined;
      if (settings.loginSecret !== "") {
        const got = await this.deps.api.previewLogin?.(this.jobId, this.lockToken).catch(() => undefined);
        const sep = got ? got.value.indexOf(":") : -1;
        if (got && sep > 0) {
          login = { user: got.value.slice(0, sep), password: got.value.slice(sep + 1) };
          this.previewSecrets.push({ name: "preview.loginSecret", values: [got.value, login.password] });
        } else notice("Vorschau: Das Test-Konto ist nicht verfügbar (erwartet Benutzer:Passwort im Tresor); ohne Anmeldung");
      }
      notice(`Vorschau: ${routes.length} ${routes.length === 1 ? "Route" : "Routen"} (${routes.join(", ")})`);
      const prepare = this.deps.setup?.().command ?? "";
      const result = await runPreview({
        ws,
        settings,
        routes,
        ...(login ? { login } : {}),
        ...(prepare.trim() !== "" ? { prepareBaseline: prepare } : {}),
        notice: (text) => notice(this.scrub(text)),
        scrub: (text) => this.scrub(text),
        signal: this.abortChecks.signal,
      });
      if (result.files.length === 0) return undefined;
      return [...result.files, { path: PREVIEW_MANIFEST, data: Buffer.from(JSON.stringify(result.manifest, null, 2)) }];
    } catch (error) {
      this.deps.log.warn("Vorschau fehlgeschlagen", { runId: this.runId, message: this.scrub(firstLine(describeError(error))) });
      notice("Vorschau fehlgeschlagen");
      return undefined;
    }
  }

  /**
   * Sichert die Änderungen eines gescheiterten Builds als Patch beim Server. Jeder Fehler wird nur geloggt (ohne Inhalt) und
   * verhindert `fail` nicht. Nur bei `build` und wenn das Sandbox-Plugin den Klon nennt (`hostPath`). Beim Beenden des Workers
   * höchstens `SHUTDOWN_PATCH_MS`.
   */
  private async savePatch(ws: (Workspace & { id: string }) | undefined): Promise<void> {
    const dir = ws?.hostPath;
    if (this.result.claim.run.phase !== "build" || dir === undefined || dir === "") return;
    if (this.merge !== undefined) return; // der Klon steht mitten im Merge: kein Patch (Entscheidung 0027)
    const state = { abandoned: false };
    const work = this.lastSnapshotAndPatch(dir, state).catch((error: unknown) => {
      this.deps.log.warn("Patch konnte nicht gesichert werden", { runId: this.runId, message: this.scrub(firstLine(describeError(error))) });
    });
    if (this.cancelReason !== "shutdown") return work;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        state.abandoned = true;
        this.deps.log.warn("Patch beim Beenden nicht rechtzeitig gesichert", { runId: this.runId });
        resolve();
      }, SHUTDOWN_PATCH_MS);
    });
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Zuerst die letzte Sicherung (falls sich etwas geändert hat), dann der Patch aus Teil A; beim Beenden zählt die gemeinsame Zeit. */
  private async lastSnapshotAndPatch(dir: string, state: { abandoned: boolean }): Promise<void> {
    await this.snapshotter?.snapshot();
    if (state.abandoned) return;
    await this.createAndUpload(dir, state);
  }

  /** Alle bekannten Secrets dieses Jobs: die des Workers plus die Zugangsdaten aus `gitAuth` (Namen = Namen der Umgebungsvariablen). */
  private allSecrets(): NamedSecret[] {
    return mergeSecrets(authSecrets(this.auth), ...this.extraAuth.map((a) => authSecrets(a)), this.deps.knownSecrets ?? [], this.mcp.secrets, this.previewSecrets, this.credentials?.known() ?? []);
  }

  /** Allowlist dieses Laufs: nur Einträge, die die Sandbox annimmt */
  private mcpAllow(): string[] {
    return allowlistWithSkipped(this.deps.networkAllow, this.mcp.servers).allow;
  }

  /**
   * Holt die MCP-Server dieses Laufs (einmal; der Server gibt Geheimnisse nur so ab). Scheitert der Abruf, läuft der Lauf ohne MCP-Server
   * (fail closed: auch ohne ihre Hosts in der Allowlist). Private Ziele ohne interne Markierung werden nochmals verworfen.
   */
  private async prepareMcp(): Promise<void> {
    // Die Automatisierung ist ein Befehl ohne Agent: keine MCP-Server und keine Zugangsdaten
    if (this.result.claim.automation !== undefined) return;
    // Der Analyse-Lauf bekommt nur den MCP-Server des Analyzer-Plugins, nie die externen Server der Rolle (und damit keine Zugangsdaten)
    if (this.result.claim.analyzer !== undefined) return;
    const info = this.result.claim.mcp ?? [];
    if (info.length === 0) return;
    const { job } = this.result.claim;
    try {
      const wanted = new Set(info.map((s) => s.id));
      const fetched = (await this.deps.api.mcpServers?.(job.id, this.lockToken)) ?? [];
      const servers = fetched.filter((s) => {
        if (!wanted.has(s.id)) return false;
        if (s.kind === "http" && !s.internal) {
          try {
            return !isNonPublicHost(new URL(s.url ?? "").hostname);
          } catch {
            return false;
          }
        }
        return true;
      });
      this.mcp = { servers, task: toAgentServers(servers), secrets: secretsOfServers(servers) };
      this.sender.push({ type: "message", text: describeServers(servers.map((s) => ({ id: s.id, kind: s.kind, tools: s.tools, network: s.network }))) });
      // Hosts, die die Sandbox nicht annimmt (IP, localhost, Name ohne Domain), fallen aus der Allowlist; der Lauf startet trotzdem
      for (const text of describeSkipped(allowlistWithSkipped(this.deps.networkAllow, servers).skipped)) this.sender.push({ type: "message", text });
    } catch (error) {
      this.sender.push({ type: "message", text: `MCP-Server nicht verfügbar, der Lauf geht ohne sie weiter: ${firstLine(this.scrub(describeError(error)), 200)}` });
    }
  }

  /**
   * Übernimmt die Agent-Zugangsdaten aus dem Claim (Entscheidung 0048): nur Namen, die das Agent-Plugin deklariert; sie gelten samt
   * Einzelwerten aus JSON als bekannte Secrets. Das Ticket-Log nennt nur Namen und Quelle bzw. den Grund, nie einen Wert.
   * Wurde etwas nicht ausgegeben (Transport, belegt, Tresorfehler), nimmt der Worker `.env`.
   */
  private prepareAgentSecrets(): void {
    const { agentSecrets, agentSecretsSkipped } = this.result.claim;
    if ((agentSecrets ?? []).length === 0 && (agentSecretsSkipped ?? []).length === 0) return;
    const credentials = new AgentCredentials(this.deps.agentSecretNames);
    this.credentials = credentials;
    const { adopted, ignored } = credentials.adopt(agentSecrets ?? []);
    const name = (n: string): string => n.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60);
    for (const a of adopted) this.sender.push({ type: "message", text: `Zugangsdaten des Agenten: ${name(a.name)} kommt aus dem Tresor (${a.scope === "project" ? "Projekt" : "global"}), nicht aus .env` });
    if (ignored.length > 0) this.sender.push({ type: "message", text: `Zugangsdaten des Agenten: ${ignored.map(name).join(", ")} nicht übernommen (vom Agent-Plugin nicht deklariert); der Worker nimmt .env` });
    const reasons = { transport: "unsicherer Transport, nur https oder Loopback bzw. Compose-Netz", busy: "bereits von einem anderen Job belegt", vault: "Fehler im Tresor" } as const;
    for (const s of agentSecretsSkipped ?? []) this.sender.push({ type: "message", text: `Zugangsdaten des Agenten: ${name(s.name)} nicht aus dem Tresor übernommen (${reasons[s.reason] ?? "unbekannter Grund"}); der Worker nimmt .env` });
  }

  /**
   * Gibt erneuerte Agent-Zugangsdaten (Codex `auth.json`) einmal je Job an den Server zurück, nur bei Änderung gegenüber dem Ausgangswert;
   * nach dem letzten Agent-Lauf (auch nach Fehler, Abbruch und Limit), solange die Sperre gilt. Mit Wiederholungen im Speicher; bei
   * endgültigem Fehler steht ein Hinweis im Ticket-Log (`codex login` neu setzen). Nie ein Wert in Log oder Meldung. Wirft nie.
   */
  private async returnAgentSecrets(): Promise<void> {
    const credentials = this.credentials;
    const api = this.deps.api;
    if (credentials === undefined || credentials.changed().length === 0 || api.returnAgentSecret === undefined) return;
    if (this.cancelReason === "lock-lost") return; // der Server würde ablehnen; der Tresor-Wert bleibt, wie er war
    const jobId = this.result.claim.job.id;
    try {
      const outcomes = await returnRefreshed(credentials, (body) => api.returnAgentSecret!(jobId, this.lockToken, body), { ...(this.deps.sleep ? { sleep: (ms: number) => this.deps.sleep!(ms) } : {}), ...this.deps.agentSecretReturn });
      for (const o of outcomes) {
        if (o.status === "applied") this.sender.push({ type: "message", text: `Zugangsdaten des Agenten: ${o.name} wurde erneuert und im Tresor aktualisiert` });
        else if (o.status === "stale") this.sender.push({ type: "message", text: `Zugangsdaten des Agenten: ${o.name} wurde nicht zurückgegeben, ein anderer Job hat einen neueren Stand gespeichert` });
        else if (o.status === "unchanged") this.sender.push({ type: "message", text: `Zugangsdaten des Agenten: ${o.name} unverändert, keine Aktualisierung nötig` });
        else {
          this.deps.log.warn("Erneuerte Zugangsdaten des Agenten konnten nicht zurückgegeben werden", { runId: this.runId, name: o.name, reason: o.reason });
          this.sender.push({ type: "message", text: `Zugangsdaten des Agenten: ${o.name} wurde vom Agenten erneuert, die Rückgabe an den Server ist fehlgeschlagen (${o.reason}). Der Tresor-Wert ist wahrscheinlich nicht mehr gültig: bitte \`codex login\` ausführen und den Wert in der Web-UI neu setzen` });
        }
      }
    } catch (error) {
      this.deps.log.warn("Rückgabe der Zugangsdaten des Agenten fehlgeschlagen", { runId: this.runId, message: this.scrub(firstLine(describeError(error))) });
    }
  }

  /** Ersetzt die Werte der MCP-Geheimnisse (und der übrigen bekannten Secrets) in allen Ereignissen, bevor sie zum Server gehen */
  private maskEvent(event: AgentEvent): AgentEvent {
    const values = this.allSecrets().flatMap((s) => s.values);
    if (values.length === 0) return event;
    const clean = (t: string): string => scrubSecrets(t, values);
    switch (event.type) {
      case "message":
        return { ...event, text: clean(event.text) };
      case "done":
        return { ...event, summary: clean(event.summary) };
      case "approval_request":
        return { ...event, action: clean(event.action) };
      case "tool_call": {
        const text = JSON.stringify(event.input ?? null);
        const masked = clean(text);
        if (masked === text) return event;
        try {
          return { ...event, input: JSON.parse(masked) as unknown };
        } catch {
          return { ...event, input: "[maskiert]" };
        }
      }
      default:
        return event;
    }
  }

  /** Schwärzt zusätzlich typische Token-Muster (die Ausgabe eines Projekt-Befehls ist fremder Text und kennt keine bekannten Secrets) */
  private scrubPatterns(text: string): string {
    let out = text;
    for (const p of SECRET_PATTERNS) out = out.replace(new RegExp(p.regex.source, `${p.regex.flags.replace("g", "")}g`), "[geschwärzt]");
    return out;
  }

  private scrub(text: string): string {
    return scrubSecrets(text, this.allSecrets().flatMap((s) => s.values));
  }

  private async createAndUpload(dir: string, state: { abandoned: boolean }): Promise<void> {
    const notice = (text: string): void => {
      if (!state.abandoned) this.sender.push({ type: "message", text });
    };
    if (this.base === undefined) return; // der Lauf endete vor dem Start des Agents: nichts zu sichern
    const baseSha = this.base.startSha;
    const result = await this.queue.run(() =>
      createPatch({
        dir,
        baseSha,
        secrets: this.allSecrets(),
        patternMode: this.deps.patternMode?.() ?? "block",
        maxBytes: this.deps.config.patchMaxBytes,
        ...(this.deps.git ? { git: this.deps.git } : {}),
        ...(this.deps.gitBuffer ? { gitBuffer: this.deps.gitBuffer } : {}),
        log: this.deps.log,
      }),
    );
    switch (result.kind) {
      case "none":
        return;
      case "no-base":
        notice("Patch nicht möglich: Startstand des Klons fehlt");
        return;
      case "too-large":
        notice(`Patch zu groß (${megabytes(result.bytes)}, Grenze QUINE_PATCH_MAX_BYTES) und nicht gesichert`);
        return;
      case "secret":
        notice("Patch enthält ein Secret und wurde verworfen");
        return;
      case "ok":
        break;
    }
    const uploaded = await this.report(() => this.deps.api.patch(this.jobId, this.lockToken, result.data));
    if (state.abandoned) return;
    if (uploaded.status === "ok") {
      for (const warning of result.warnings ?? []) notice(warning);
      notice(`Änderungen als Patch gesichert (${megabytes(result.data.length)})`);
    } else if (uploaded.status === "lock-lost") {
      this.requestCancel("lock-lost"); // die Sperre ist weg: wie sonst auch nichts mehr melden
    } else if (uploaded.status === "rejected") {
      this.deps.log.warn("Der Server hat den Patch abgelehnt", { runId: this.runId, message: this.scrub(firstLine(uploaded.message)) });
      if (uploaded.httpStatus === 413) notice("Patch zu groß für den Server");
    }
    // unreachable: report() hat es schon geloggt
  }

  /** Ergebnis eines erfolgreichen Laufs: bei `plan` der Plan aus der Datei, bei `build` die geänderten Dateien als `file_change`. */
  private async successResult(ws: Workspace & { id: string }, done: { summary: string }): Promise<CompleteResult> {
    const { run } = this.result.claim;
    if (this.result.claim.automation !== undefined) return this.automationResult(done);
    if (this.result.claim.learner !== undefined) return this.learnerResult(ws, done);
    if (this.result.claim.analyzer !== undefined) return this.analyzerResult(ws, done);
    if (this.result.claim.answerer !== undefined) return this.answererResult(ws, done);
    if (run.phase === "plan") return this.planResult(ws, done);
    if (run.phase === "plan-review") {
      // Nur lesend: Änderungen des Agenten (auch Commits) werden verworfen, nichts wird gepusht (0029 C)
      const planReview = await this.readPlanReview(ws);
      await this.discardChanges(ws);
      this.sender.push({ type: "message", text: planReview.score === undefined ? `Plan-Prüfung ohne Punkte: ${planReview.notice ?? "kein Ergebnis"}` : `Plan-Prüfung fertig: ${planReview.score} Punkte, ${planReview.findings?.length ?? 0} Befund(e)` });
      return { summary: done.summary, planReview };
    }
    if (run.phase === "review") {
      const changedLines = await this.readChangedLines(ws);
      const review = { ...(await this.readReview(ws)), ...(changedLines === undefined ? {} : { changedLines }) };
      await this.discardChanges(ws);
      this.sender.push({ type: "message", text: review.notice !== undefined ? `Review ohne Befunde: ${review.notice}` : `Review fertig: ${review.findings?.length ?? 0} Befund(e)` });
      return { summary: done.summary, review };
    }
    if (this.merge !== undefined) return this.mergeResult(ws, done);
    // Ein Build ohne Änderungen ist kein Erfolg (Entscheidung 0010, Punkt 8). Ausnahmen: Der Agent hat committet (Entscheidung 0026)
    // oder der Branch der Aufgabe hat schon Commits eines früheren Laufs (z. B. PR öffnen war fehlgeschlagen); das entscheidet commitAndPush.
    // Dateien: offene Änderungen laut git status (vor dem letzten Commit) und Dateien aller neuen Commits (auch die des Agents).
    const feedback = this.result.claim.fix?.kind === "feedback" || this.result.claim.fix?.kind === "review-agent";
    if (feedback) {
      // Aufträge per Kommentar (Entscheidung 0027, B): Verlangen sie mehr als der Plan, schreibt der Agent die Begründung nach .quine/needs-plan.md: kein Push.
      const needsPlan = await this.readNeedsPlan(ws);
      if (needsPlan !== undefined) {
        this.sender.push({ type: "message", text: "Aufträge: Sie gehen über den freigegebenen Plan hinaus, es wird nichts gepusht" });
        return { summary: done.summary, fixOutcome: { kind: "needs-plan", text: needsPlan } };
      }
    }
    const changed = await changedFiles(ws, this.deps.log);
    let pushed: Awaited<ReturnType<JobRun["pushBranch"]>>;
    let pushesField: { pushes?: RepoPush[] } = {};
    try {
      if (this.repos === undefined) pushed = await this.pushBranch(ws);
      else {
        const all = await this.pushRepos(ws);
        pushed = all.first;
        pushesField = { pushes: all.pushes };
      }
    } catch (error) {
      if (error instanceof PushRejectedError) return this.branchMoved(done);
      // Der Agent hat nur CI-Dateien geändert (`ci.allowChanges` = off): nichts zu pushen, der Vorschlag geht an den Server
      if (error instanceof PushError && error.message === NO_FILES_CHANGED && error.ciHeld !== undefined) {
        const ciProposal = this.reportCiHeld(error.ciHeld);
        const kind = this.result.claim.fix?.kind;
        return { summary: done.summary, ...(kind === "ci" || kind === "feedback" || kind === "review-agent" ? { fixOutcome: { kind: "up-to-date" as const } } : {}), ciProposal };
      }
      // Prüfaufgabe (der freigegebene Plan ist ausdrücklich eine Prüfung): „nichts geändert“ ist hier das Ergebnis, kein Fehlschlag. Der Server
      // glaubt das nur, wenn er die Kennzeichnung des Plans selbst kennt; ohne Kennzeichnung oder bei einem Auftrag (fix) bleibt es ein Fehlschlag.
      if (error instanceof PushError && error.message === NO_FILES_CHANGED && error.ciHeld === undefined && this.result.claim.planOutcome === "check" && this.result.claim.fix === undefined) {
        this.sender.push({ type: "message", text: "Prüfaufgabe: keine Änderung nötig" });
        return { summary: done.summary, checkOutcome: true };
      }
      throw error;
    }
    const ciField = pushed.ciHeld === undefined ? {} : { ciProposal: this.reportCiHeld(pushed.ciHeld) };
    for (const text of (pushed.notices ?? []).slice(0, 20)) this.sender.push({ type: "message", text: this.scrub(text).slice(0, 300) });
    // Hinweise der Secret-Prüfung (nur Namen/Pfade): ins Live-Log und, gekürzt, in den Text des PR
    const found = (pushed.warnings ?? []).slice(0, 20).map((w) => this.scrub(w).slice(0, 300));
    for (const text of found) this.sender.push({ type: "message", text });
    const warnings = [...this.setupWarnings(), ...found];
    const withWarnings = warnings.length > 0 ? { warnings } : {};
    if (pushed.reused && feedback) {
      // Ein Auftrag, der nichts ändern musste, ist kein Fehlschlag: Der Server antwortet im PR mit der Zusammenfassung (die Aufträge sind gemerkt, nichts läuft doppelt).
      this.sender.push({ type: "message", text: "Aufträge: Der Agent hat nichts geändert; es wird nichts gepusht" });
      return { summary: done.summary, fixOutcome: { kind: "up-to-date" }, ...ciField };
    }
    if (pushed.reused && this.result.claim.fix?.kind === "ci") {
      // Nur die CI-Reparatur: Eine Reparatur ohne Änderung ist kein Fehlschlag (z. B. ein wackelnder Test, der von allein grün wird): Der Server nimmt den
      // Versuch zurück, startet die CI höchstens einmal je Kopf-Commit neu und kommentiert sonst „bitte ansehen“ (keine Endlosschleife).
      // Konflikt-Jobs laufen weiter über den Pfad darunter (ein ungelöster Konflikt darf nicht still als aktuell enden).
      this.sender.push({ type: "message", text: "Reparatur: Der Agent hat nichts geändert; es wird nichts gepusht" });
      return { summary: done.summary, fixOutcome: { kind: "up-to-date" }, ...ciField };
    }
    if (pushed.reused) {
      const files = pushed.files ?? [];
      this.sender.push({ type: "message", text: `Keine neuen Änderungen; der Branch enthält schon ${files.length} geänderte Datei(en) aus einem früheren Lauf.` });
      for (const path of files) this.sender.push({ type: "file_change", path });
      return { summary: done.summary, push: { branch: pushed.branch, commit: pushed.commit }, files, ...pushesField, ...withWarnings, ...ciField };
    }
    const isQuine = (p: string): boolean => p === ".quine" || p.startsWith(".quine/");
    const all = [...new Set([...(changed?.paths ?? []), ...(pushed.files ?? [])])].filter((p) => !isQuine(p));
    const paths = all.slice(0, MAX_CHANGED_FILES);
    for (const path of paths) this.sender.push({ type: "file_change", path });
    if (all.length > paths.length || changed?.truncated === true) this.sender.push({ type: "message", text: `Mehr als ${paths.length} geänderte Dateien: Die Liste ist gekürzt.` });
    return { summary: done.summary, push: { branch: pushed.branch, commit: pushed.commit }, files: paths, ...pushesField, ...withWarnings, ...ciField };
  }

  /**
   * Zurückgehaltene CI-Dateien (Entscheidung 0045): Meldung „CI-Dateien zurückgehalten“ im Lauf, der vollständige Diff (gekürzt auf 400 KB) in Teilen ins
   * Lauf-Protokoll, wenn der Vorschlag gekürzt ist. Gibt das Ergebnisfeld `ciProposal` zurück; alles läuft durch `scrub`.
   */
  private reportCiHeld(held: CiHold): NonNullable<CompleteResult["ciProposal"]> {
    const files = held.proposal.files.slice(0, 5).join(", ");
    this.sender.push({ type: "message", text: this.scrub(`CI-Dateien zurückgehalten: ${files}${held.proposal.files.length > 5 ? `, … (${held.proposal.files.length} Dateien)` : ""}. Der Vorschlag steht im Pull Request bzw. am Ticket; ein Mensch übernimmt ihn.`).slice(0, 500) });
    if (held.proposal.note !== undefined) this.sender.push({ type: "message", text: this.scrub(held.proposal.note).slice(0, 500) });
    if (held.proposal.truncated && held.fullDiff !== "") {
      const parts = Math.ceil(held.fullDiff.length / 8_000);
      for (let i = 0; i < parts; i++) this.sender.push({ type: "message", text: this.scrub(`CI-Vorschlag, vollständiger Diff (Teil ${i + 1}/${parts}):\n${held.fullDiff.slice(i * 8_000, (i + 1) * 8_000)}`) });
    }
    return { files: held.proposal.files, diff: this.scrub(held.proposal.diff), truncated: held.proposal.truncated, ...(held.proposal.note === undefined ? {} : { note: this.scrub(held.proposal.note).slice(0, 500) }) };
  }

  /** Der Hoster hat den Push abgelehnt, weil der PR-Branch neuere Commits hat: Der Lauf gilt als verworfen, nicht als Fehler. */
  private branchMoved(done: { summary: string }): CompleteResult {
    this.sender.push({ type: "message", text: "Der Branch wurde inzwischen geändert (der Push wurde abgelehnt); der Lauf wird verworfen, es wird nichts überschrieben" });
    this.branchMovedResult = true;
    return { summary: done.summary, fixOutcome: { kind: "branch-moved" } };
  }

  /**
   * Nach einem erfolgreichen Build: `.quine/` ausnehmen, committen und den Branch `quine/<taskId>` pushen (Entscheidung 0011, Punkt 2).
   * Das läuft auf dem Host im Klon der Sandbox; die Zugangsdaten kommen nur als Umgebung des Push-Prozesses aus `ScmProvider.gitAuth`.
   */
  private async pushBranch(ws: { hostPath?: string | undefined }, allowedMerge?: { targetSha: string }, extra?: { repoId: string }): Promise<{ branch: string; commit: string; reused?: boolean; files?: string[]; warnings?: string[]; notices?: string[]; ciHeld?: CiHold }> {
    const { task, project } = this.result.claim;
    // Weiteres Repo (Baustein B): eigener Klon, eigene URL und Anmeldung des SCM-Eintrags dieses Repos
    const target = extra === undefined ? undefined : this.extraTargets.get(extra.repoId);
    if (extra !== undefined && target === undefined) throw new Error(`Das Repo ${extra.repoId} hat keinen festgehaltenen Startstand: Commit und Push sind nicht möglich`);
    const dir = extra === undefined ? ws.hostPath : this.extraClones.get(extra.repoId);
    if (dir === undefined || dir === "") throw new Error("Das Sandbox-Plugin nennt den Ordner des Klons auf dem Host nicht (Workspace.hostPath): Commit und Push sind nicht möglich");
    const branch = branchOfClaim(this.result.claim);
    const remoteUrl = target?.remoteUrl ?? (await this.deps.scm.cloneUrl(project.repoUrl));
    const env = target?.auth ?? this.auth;
    const base = target?.base ?? this.base;
    if (base === undefined) throw new Error("Der Startstand des Klons wurde vor dem Agent nicht festgehalten: Commit und Push sind nicht möglich");
    const result = await this.queue.run(() =>
      commitAndPush({
        dir,
        branch,
        remoteUrl,
        auth: env,
        secrets: this.allSecrets(),
        patternMode: this.deps.patternMode?.() ?? "block",
        startSha: base.startSha,
        defaultSha: base.defaultSha,
        ...(allowedMerge ? { allowedMerge } : {}),
        // Entscheidung 0045: nur ein ausdrückliches `on` lässt CI-Dateien durch; fehlt das Feld (älterer Server), gilt `off` (fail closed)
        allowCiChanges: this.result.claim.ci?.allowChanges === "on",
        title: task.title,
        taskId: task.id,
        author: { name: this.deps.config.gitAuthorName, email: this.deps.config.gitAuthorEmail },
        ...(this.deps.git ? { git: this.deps.git } : {}),
        ...(this.deps.gitBuffer ? { gitBuffer: this.deps.gitBuffer } : {}),
        log: this.deps.log,
      }),
    );
    return { branch, ...result };
  }

  private mergeEnv(dir: string): MergeEnv {
    return {
      dir,
      auth: this.auth,
      git: this.deps.git,
      queue: this.queue,
      author: { name: this.deps.config.gitAuthorName, email: this.deps.config.gitAuthorEmail },
      scrub: (text) => this.scrub(text),
    };
  }

  /**
   * Konfliktlauf, vor dem Agent (Entscheidung 0027, Baustein A): `origin/<Ziel>` auf dem Host holen, dessen Kopf (`targetSha`) festhalten
   * und `git merge --no-ff --no-commit` ausführen. Das Ergebnis steht in `this.merge`.
   */
  private async beginMerge(ws: { hostPath?: string | undefined }, base: string, repoId?: string): Promise<void> {
    // Konflikt in einem weiteren Repo der PR-Gruppe: Merge im Klon dieses Repos, mit dessen Startstand
    const extra = repoId !== undefined && this.extraClones.has(repoId) ? repoId : undefined;
    const dir = extra === undefined ? ws.hostPath : this.extraClones.get(extra);
    if (dir === undefined || dir === "") throw new Error("Das Sandbox-Plugin nennt den Ordner des Klons auf dem Host nicht (Workspace.hostPath): Der Merge ist nicht möglich");
    const startSha = extra === undefined ? this.base?.startSha : this.extraTargets.get(extra)?.base.startSha;
    if (startSha === undefined) throw new Error("Der Startstand des Klons wurde vor dem Agent nicht festgehalten: Der Merge ist nicht möglich");
    const env = extra === undefined ? this.mergeEnv(dir) : { ...this.mergeEnv(dir), auth: this.extraTargets.get(extra)?.auth ?? this.auth };
    const start = await startMerge(env, { base, startSha });
    this.merge = { start, base, ...(extra === undefined ? {} : { repoId: extra }) };
  }

  /**
   * Ergebnis eines Konfliktlaufs: nichts zu tun, über dem Plan (`.quine/needs-plan.md`), nicht gelöst (kein Push, nur die Pfade der
   * Konfliktdateien) oder der vom Worker gebaute Merge-Commit, gepusht mit der einen erlaubten Ausnahme (`allowedMerge`).
   */
  private async mergeResult(ws: Workspace & { id: string }, done: { summary: string }): Promise<CompleteResult> {
    const merge = this.merge;
    if (merge === undefined) throw new Error("Kein Merge gestartet");
    if (merge.start.kind === "up-to-date") return { summary: done.summary, fixOutcome: { kind: "up-to-date" } };
    const { start, base } = merge;
    const files = start.conflicts.map((p) => p.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 300)).slice(0, 50);
    const clip = (text: string, max: number): string => text.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, max);
    const unresolved = (rawReason: string): CompleteResult => {
      const mdText = (by: "main" | "pr"): string =>
        start.deleted.filter((d) => d.deletedBy === by).slice(0, 3).map((d) => `${clip(d.path, 150)}${d.commit !== "" ? ` (gelöscht in ${clip(d.commit, 12)}: ${clip(d.subject, 80)})` : ""}`).join("; ");
      const mdParts = [mdText("main") !== "" ? `auf ${clip(base, 50)} gelöscht: ${mdText("main")}` : "", mdText("pr") !== "" ? `vom PR gelöscht (DU), auf ${clip(base, 50)} geändert: ${mdText("pr")}` : ""].filter((t) => t !== "");
      const reason = mdParts.length > 0 ? `${rawReason} [Konflikttyp modify/delete, ${mdParts.join("; ")}]` : rawReason;
      this.sender.push({ type: "message", text: `Konflikte nicht gelöst: ${this.scrub(reason).slice(0, 300)}` });
      return { summary: done.summary, fixOutcome: { kind: "unresolved", files, reason: this.scrub(reason).slice(0, 500) } };
    };
    if (start.conflicts.length > 0) {
      const needsPlan = await this.readNeedsPlan(ws);
      if (needsPlan !== undefined) return { summary: done.summary, fixOutcome: { kind: "needs-plan", text: needsPlan } };
    }
    if (this.checksFailure !== undefined) return unresolved(this.checksFailure);
    const extra = merge.repoId;
    const dir = extra === undefined ? ws.hostPath : this.extraClones.get(extra);
    const startSha = extra === undefined ? this.base?.startSha : this.extraTargets.get(extra)?.base.startSha;
    if (dir === undefined || dir === "" || startSha === undefined) throw new Error("Der Klon ist auf dem Host nicht erreichbar: Commit und Push sind nicht möglich");
    const { task } = this.result.claim;
    const finished = await finishMerge(extra === undefined ? this.mergeEnv(dir) : { ...this.mergeEnv(dir), auth: this.extraTargets.get(extra)?.auth ?? this.auth }, { startSha, targetSha: start.targetSha, base, taskId: task.id, branch: branchOfClaim(this.result.claim), conflicts: start.conflicts, before: start.before, conflictKinds: start.conflictKinds, deleted: start.deleted });
    if (!finished.ok) return unresolved(finished.reason);
    let pushed: Awaited<ReturnType<JobRun["pushBranch"]>>;
    try {
      pushed = await this.pushBranch(ws, { targetSha: start.targetSha }, extra === undefined ? undefined : { repoId: extra });
    } catch (error) {
      if (error instanceof PushRejectedError) return this.branchMoved(done);
      if (error instanceof PushError) return unresolved(error.message);
      throw error;
    }
    const ciField = pushed.ciHeld === undefined ? {} : { ciProposal: this.reportCiHeld(pushed.ciHeld) };
    for (const text of (pushed.notices ?? []).slice(0, 20)) this.sender.push({ type: "message", text: this.scrub(text).slice(0, 300) });
    const found = (pushed.warnings ?? []).slice(0, 20).map((w) => this.scrub(w).slice(0, 300));
    for (const text of found) this.sender.push({ type: "message", text });
    const warnings = [...this.setupWarnings(), ...found];
    const all = (pushed.files ?? []).filter((p) => p !== ".quine" && !p.startsWith(".quine/"));
    const paths = all.slice(0, MAX_CHANGED_FILES);
    for (const path of paths) this.sender.push({ type: "file_change", path });
    if (all.length > paths.length) this.sender.push({ type: "message", text: `Mehr als ${paths.length} geänderte Dateien: Die Liste ist gekürzt.` });
    return {
      summary: done.summary,
      push: { branch: pushed.branch, commit: pushed.commit },
      // Ohne Konfliktstellen hat der Agent nichts entschieden: Der Server darf den Lauf erstatten (`fix.freeCleanMerges`).
      ...(start.conflicts.length === 0 && this.result.claim.acceptsMergedClean === true ? { mergedClean: true } : {}),
      files: paths,
      ...(extra === undefined ? {} : { pushes: [{ repoId: extra, branch: pushed.branch, commit: pushed.commit, files: paths, warnings: found }] }),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...ciField,
    };
  }

  /** `.quine/needs-plan.md` wie `plan.json` mit `ws.exec` lesen (nie über den Host-Pfad), höchstens 20 kB; leer oder fehlend: `undefined`. */
  private async readNeedsPlan(ws: Workspace): Promise<string | undefined> {
    let read: { code: number; stdout: string };
    try {
      read = await ws.exec(["cat", NEEDS_PLAN_FILE], { timeoutMs: 30_000 });
    } catch {
      return undefined;
    }
    const text = read.stdout.trim();
    if (read.code !== 0 || text === "") return undefined;
    return this.scrub(text.slice(0, 20_000));
  }

  /**
   * Befunde des Review-Agenten: `review.json` wird wie `plan.json` mit `ws.exec` in der Sandbox gelesen (nie über den Host-Pfad: Der
   * Agent könnte dort einen Verweis hinterlegt haben), auf 200 kB begrenzt und mit zod geprüft. Fehlt sie oder ist sie ungültig,
   * ist das kein Fehlschlag, sondern ein Hinweis (`notice`): Der Pull Request bleibt in Prüfung.
   */
  private async readReview(ws: Workspace): Promise<{ findings?: ReturnType<typeof reviewReport>["findings"]; checked?: ReturnType<typeof reviewReport>["checked"]; notice?: string }> {
    const note = (text: string): string => this.withTestNotice(text);
    let read: { code: number; stdout: string };
    try {
      read = await ws.exec(["cat", REVIEW_FILE], { timeoutMs: 30_000 });
    } catch (error) {
      return { notice: note(`Die Befunde des Agenten waren nicht lesbar: ${firstLine(describeError(error), 200)}`) };
    }
    if (read.code !== 0) return { notice: note("Der Agent hat keine Befunde geschrieben (.quine/review.json fehlt).") };
    if (read.stdout.length > 200_000) return { notice: note("Die Datei .quine/review.json ist zu groß (über 200 kB) und wurde nicht gelesen.") };
    let json: unknown;
    try {
      json = JSON.parse(read.stdout);
    } catch {
      return { notice: note("Die Datei .quine/review.json ist kein gültiges JSON.") };
    }
    const parsed = reviewSchema.safeParse(json);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`).join("; ");
      return { notice: note(`Die Datei .quine/review.json ist ungültig: ${issues}`.slice(0, 480)) };
    }
    const problem = checklistProblem(parsed.data.checked);
    if (problem !== undefined) return { notice: note(`Review ungültig: ${problem}`.slice(0, 480)) };
    const unknownKeys = unknownChecklistKeys(parsed.data.checked);
    if (unknownKeys.length > 0) this.deps.log.warn("Worker und Server haben verschiedene Prüflisten (unbekannte Punkte sind nur ein Hinweis)", { runId: this.runId, unbekannt: unknownKeys.join(", ") });
    const testRun = this.testRun;
    if (testRun !== undefined) {
      // Kurzfassung des Testlaufs vorn in die behavior-Notiz, die Notiz des Agents wird gekürzt (nicht die Kurzfassung)
      const checked = parsed.data.checked?.map((c) => (c.item.trim() === "behavior" ? { ...c, note: withTestNote(c.note, testRun, MAX_CHECKED_NOTE) } : c));
      return reviewReport({ ...parsed.data, ...(checked === undefined ? {} : { checked }) });
    }
    return reviewReport(parsed.data);
  }

  /**
   * Folgerunde (`claim.review.followUp`): die vom Fix geänderten Zeilen seit dem zuletzt geprüften Commit (`git diff -U0 <sinceSha>..HEAD`,
   * mit `ws.exec` in der Sandbox gelesen). Scheitert git (Commit unbekannt, z. B. nach einem Force-Push) oder ist die Ausgabe zu groß,
   * bleibt die Angabe weg: Der Server stuft dann nichts herab. In der ersten Runde und bei PR-Gruppen gibt es nichts zu lesen.
   */
  private async readChangedLines(ws: Workspace): Promise<ChangedLines | undefined> {
    const followUp = this.result.claim.review?.followUp;
    if (followUp?.round !== "follow-up" || (this.result.claim.review?.members ?? []).length > 0 || !/^[0-9a-f]{7,64}$/i.test(followUp.sinceSha)) return undefined;
    try {
      const diff = await ws.exec(["git", ...SAFE_GIT_ARGS, "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", `${followUp.sinceSha}..HEAD`], { timeoutMs: 60_000 });
      if (diff.code !== 0 || diff.stdout.length > 5_000_000) return undefined;
      return parseChangedLines(diff.stdout);
    } catch (error) {
      this.deps.log.warn("Review: geänderte Zeilen seit dem zuletzt geprüften Commit nicht lesbar", { runId: this.runId, message: this.scrub(firstLine(describeError(error))) });
      return undefined;
    }
  }

  /** Hängt die Kurzfassung des Testlaufs an einen Hinweis (ungültige oder fehlende review.json), der Hinweis wird dafür gekürzt */
  private withTestNotice(text: string): string {
    if (this.testRun === undefined) return text;
    const tail = ` ${reviewTestNote(this.testRun)}`;
    return `${text.slice(0, Math.max(0, 500 - tail.length))}${tail}`;
  }

  /** Kopf-Commit des Klons festhalten (für `discardChanges`); ohne Klon auf dem Host bleibt er leer (dann wird nichts verworfen, nichts gepusht). */
  private async rememberHead(ws: { hostPath?: string | undefined }): Promise<void> {
    const dir = ws.hostPath;
    if (dir === undefined || dir === "") return;
    const git = this.deps.git ?? runGit;
    const head = await this.queue.run(() => git([...SAFE_GIT_ARGS, "rev-parse", "HEAD"], { cwd: dir, env: baseGitEnv(), timeoutMs: 60_000 }));
    const sha = head.stdout.trim();
    if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new Error("Der Kopf-Commit des Klons ist nicht lesbar");
    this.reviewHead = sha;
  }

  /**
   * Ergebnis des Prüfers (`plan-review.json`): wie `readReview` mit `ws.exec` in der Sandbox gelesen (nie über den Host-Pfad), auf
   * 200 kB begrenzt und mit zod geprüft. Fehlt sie oder ist sie ungültig, gibt es nur einen Hinweis (`notice`) ohne Punkte; der Server
   * zählt das als nicht bestanden.
   */
  private async readPlanReview(ws: Workspace): Promise<ReturnType<typeof planReviewReport>> {
    let read: { code: number; stdout: string };
    try {
      read = await ws.exec(["cat", PLAN_REVIEW_FILE], { timeoutMs: 30_000 });
    } catch (error) {
      return { notice: `Das Ergebnis des Prüfers war nicht lesbar: ${firstLine(describeError(error), 200)}` };
    }
    if (read.code !== 0) return { notice: "Der Prüfer hat kein Ergebnis geschrieben (.quine/plan-review.json fehlt)." };
    if (read.stdout.length > 200_000) return { notice: "Die Datei .quine/plan-review.json ist zu groß (über 200 kB) und wurde nicht gelesen." };
    let json: unknown;
    try {
      json = JSON.parse(read.stdout);
    } catch {
      return { notice: "Die Datei .quine/plan-review.json ist kein gültiges JSON." };
    }
    const parsed = planReviewSchema.safeParse(json);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`).join("; ");
      return { notice: `Die Datei .quine/plan-review.json ist ungültig: ${issues}`.slice(0, 480) };
    }
    return planReviewReport(parsed.data);
  }

  /**
   * Der Review ist nur lesend: Änderungen des Agenten (auch Commits) werden verworfen, bevor die Sandbox verschwindet; gepusht wird
   * nie. Die Befehle laufen auf dem Host, deshalb zuerst die Prüfung der Git-Konfiguration (der Agent kann sie im eingehängten Klon
   * ändern); ist sie verändert oder scheitert ein Schritt, wird nur gewarnt: Es geht nichts ins Repo, der Klon wird ohnehin gelöscht.
   */
  private async discardChanges(ws: { hostPath?: string | undefined }): Promise<void> {
    const dir = ws.hostPath;
    const before = this.reviewHead;
    if (dir === undefined || dir === "" || before === undefined) return;
    const git = this.deps.git ?? runGit;
    const run = (args: string[]): ReturnType<GitRunner> => this.queue.run(() => git([...SAFE_GIT_ARGS, ...args], { cwd: dir, env: baseGitEnv(), timeoutMs: 120_000 }));
    try {
      await assertCloneConfig(run, "die Änderungen des Agenten werden nicht verworfen (es wird nichts gepusht)");
      const reset = await run(["reset", "--hard", "--quiet", before]);
      if (reset.code !== 0) throw new Error("git reset ist fehlgeschlagen");
      const clean = await run(["clean", "-fd", "--quiet"]);
      if (clean.code !== 0) throw new Error("git clean ist fehlgeschlagen");
      const head = await run(["rev-parse", "HEAD"]);
      if (head.stdout.trim() !== before) throw new Error("Der Kopf-Commit ist nach dem Zurücksetzen ein anderer");
    } catch (error) {
      this.deps.log.warn("Änderungen des Review-Agenten konnten nicht verworfen werden (es wird nichts gepusht)", { runId: this.runId, message: this.scrub(firstLine(describeError(error))) });
    }
  }

  /**
   * Ergebnis eines plan-Jobs: `plan.json` gewinnt immer. Fehlt sie oder ist sie ungültig und hat der Server Rückfragen erlaubt
   * (`clarification.canAsk`), wird stattdessen `questions.json` gemeldet (der Server prüft sie). Ältere Server schicken kein
   * `clarification`: Dann gilt wie bisher nur der Plan, und es gibt nie ein `questions`-Feld.
   */
  private async planResult(ws: Workspace, done: { summary: string }): Promise<CompleteResult> {
    // `codeowners` nur, wenn der Server `owners.mode` ≠ off nannte (ein älterer Server lehnt unbekannte Felder ab und nennt es nie)
    const owners = this.codeownersText === undefined ? {} : { codeowners: this.codeownersText };
    try {
      return { plan: await this.readPlan(ws), summary: done.summary, ...owners };
    } catch (error) {
      if (this.result.claim.clarification?.canAsk !== true) throw error;
      const questions = await this.readQuestions(ws);
      if (questions === undefined) throw error;
      this.sender.push({ type: "message", text: "Der Planer stellt Rückfragen (questions.json)" });
      return { questions, summary: done.summary };
    }
  }

  /** `questions.json` wie `plan.json` mit `ws.exec` lesen, höchstens 100 kB; fehlt sie oder ist sie kein JSON: `undefined`. */
  private async readQuestions(ws: Workspace): Promise<unknown> {
    let read: { code: number; stdout: string };
    try {
      read = await ws.exec(["cat", QUESTIONS_FILE], { timeoutMs: 30_000 });
    } catch {
      return undefined;
    }
    if (read.code !== 0 || read.stdout.length > 100_000) return undefined;
    try {
      const json: unknown = JSON.parse(read.stdout);
      // Nur etwas, das wie eine Fragen-Datei aussieht (der Server prüft den Inhalt streng); sonst gilt der Fehler des Plans.
      return typeof json === "object" && json !== null && Array.isArray((json as { questions?: unknown }).questions) ? json : undefined;
    } catch {
      return undefined;
    }
  }

  private async readPlan(ws: Workspace): Promise<PlanResult> {
    const read = await ws.exec(["cat", PLAN_FILE], { timeoutMs: 30_000 });
    if (read.code !== 0) throw new Error(`Der Agent hat keinen Plan geschrieben (${PLAN_FILE} fehlt)`);
    if (read.stdout.length > 200_000) throw new Error("Die Plan-Datei ist zu groß (über 200 kB)");
    let json: unknown;
    try {
      json = JSON.parse(read.stdout);
    } catch {
      throw new Error(`Die Plan-Datei ${PLAN_FILE} ist kein gültiges JSON`);
    }
    const parsed = planSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(`Der Plan ist ungültig: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`).join("; ")}`);
    }
    return parsed.data;
  }

  /**
   * Meldet etwas an den Server und wiederholt es bei Netzfehlern. `lock-lost` (409/404): nichts mehr tun.
   * `rejected`: Der Server hat den Inhalt abgelehnt (400/422). `unreachable`: auch nach Wiederholungen nichts angekommen.
   */
  private async report<T>(call: () => Promise<T>): Promise<{ status: "ok"; value: T } | { status: "lock-lost" } | { status: "unreachable" } | { status: "rejected"; message: string; httpStatus: number }> {
    const { eventRetries, eventRetryDelayMs } = this.deps.config;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 0; ; attempt++) {
      try {
        return { status: "ok", value: await call() };
      } catch (error) {
        if (error instanceof HttpError && (error.status === 409 || error.status === 404)) return { status: "lock-lost" };
        if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
          const details = Array.isArray(error.details) ? `: ${error.details.join("; ")}` : "";
          return { status: "rejected", message: `${error.message}${details}`, httpStatus: error.status };
        }
        if (isTransient(error) && attempt < eventRetries) {
          await sleep(eventRetryDelayMs * (attempt + 1));
          continue;
        }
        this.deps.log.error("Ergebnis konnte dem Server nicht gemeldet werden", { jobId: this.jobId, message: firstLine(describeError(error)) });
        return { status: "unreachable" };
      }
    }
  }
}
