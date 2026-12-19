import { checkCitations, citedBefore, extractMarkers } from "./evidence-citations.js";
import type { EvidenceStore, PromptEvidence } from "./evidence-store.js";
import type { CheckOutcomeReports } from "./check-outcome.js";
import { CHECK_DONE_REASON } from "./check-outcome.js";
import type { CiHoldReports } from "./ci-hold.js";
import { z } from "zod";
import { AGENT_SECRETS_CAPABILITY, type AgentSecretGrant, type AgentSecretSkipped, type AgentSecrets, type TransportCheck } from "./agent-secrets.js";
import type { ProjectSkills, SkillsReport } from "./project-skills.js";
import type { AgentEvent, Id, Job, Logger, Plan, Project, Run, StorageProvider, Task } from "@quine/plugin-sdk";
import type { BranchNames } from "./branch-names.js";
import type { TicketKinds } from "./ticket-kind.js";
import { toRunAgentEntry, type AgentOptions, type RoleKind, type RunAgentOverride, type RunAgentStore } from "./agent-options.js";
import type { RunOverrideStore } from "./run-override.js";
import type { McpClaimServer, McpStore } from "./mcp-servers.js";
import type { McpRuns } from "./mcp-runs.js";
import { checkFilePrefixes, type ClaimRepo, type ReposStore } from "./project-repos.js";
import { fixSchema, type CiRepair, type Fix } from "./ci-repair.js";
import type { PrGroupStore } from "./pr-groups.js";
import type { Conflicts } from "./conflicts.js";
import type { ServerConfig } from "./config.js";
import { ApiError, lockLost, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";
import type { PatchStore } from "./patch-store.js";
import type { ArtifactStore } from "./artifact-store.js";
import type { QualityScorecard } from "./quality-scorecard.js";
import type { RunHistory } from "./run-history.js";
import { latestPullRequest, type PullRequestRef, type PullRequests } from "./pull-requests.js";
import type { Analyzer, AnalyzerClaim } from "./analyzer.js";
import { rawResultSchema as automationRawSchema, type AutomationClaim, type Automations } from "./automations.js";
import type { LearnerClaim, LearnerJob, Learning } from "./learning.js";
import type { LearningMode } from "./learning-events.js";
import type { Owners, OwnersMode } from "./owners.js";
import { stageOf, usageModelsSchema, type RunUsage } from "./run-usage.js";
import { planCheckSchema, planCheckView, type PlanCheckView } from "./plan-check.js";
import { reviewResultSchema, type FollowUpClaim, type ReviewAgent, type ReviewCi, type ReviewResult } from "./review-agent.js";
import { planReviewResultSchema, type PlanReviewResult, type PlanReviews, type Revision } from "./plan-review.js";
import type { PlanOutcomes } from "./plan-outcomes.js";
import type { PlanVariants } from "./plan-variants.js";
import { planFromSplit, splitText, validateSplit, type Split, type SplitClaim, type TaskSplits } from "./task-split.js";
import { parseQuestionsFile, type AnswererClaim, type ClarificationClaim, type Clarifications } from "./clarifications.js";
import { workerMayServe, IN_PROGRESS, JOB_KINDS, STATUS_FOR_KIND, isJobKind, type JobKind, type Scheduler } from "./scheduler.js";
import type { UnitOfWork } from "./unit.js";
import type { PreviewReports, ReviewPreviewInfo } from "./preview-comment.js";
import type { EventQueue, TaskWorkflow } from "./workflow.js";

// ---------------------------------------------------------------------------
// Eingaben der Worker-API
// ---------------------------------------------------------------------------

export const agentEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), text: z.string() }),
  // `id`/`parentId`: Zuordnung der Aufrufe von Subagents im Live-Log (Entscheidung 0049, Baustein F); additiv und optional
  z.object({
    type: z.literal("tool_call"),
    name: z.string(),
    input: z.unknown(),
    id: z.string().max(200).optional(),
    parentId: z.string().max(200).optional(),
  }),
  z.object({ type: z.literal("approval_request"), action: z.string(), risk: z.enum(["low", "high"]) }),
  z.object({ type: z.literal("file_change"), path: z.string() }),
  z.object({
    type: z.literal("usage"),
    tokens: z.number().optional(),
    limitHit: z.boolean().optional(),
    resetsAt: z.string().optional(),
    costUsd: z.number().finite().min(0).optional(),
    models: usageModelsSchema.optional(),
  }),
  z.object({ type: z.literal("done"), ok: z.boolean(), summary: z.string() }),
]);

export const planResultSchema = z.object({
  summary: z.string().min(1),
  steps: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
  tests: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  evidenceIds: z.array(z.string()).default([]),
  /** Zerlegung in Teil-Tickets (Entscheidung 0040); wird in `TaskSplits` abgelegt, gehört nicht zum gespeicherten Plan. Die Prüfung macht `validateSplit`. */
  split: z.unknown().optional(),
  /** Ticket-Typ (`bug`, `feature`, `task` oder ein Typ des Trackers), nur zum Setzen am Ticket; gehört nicht zum gespeicherten Plan */
  kind: z.string().trim().max(50).optional(),
  kindReason: z.string().trim().max(300).optional(),
  /** `false` = reiner Umbau ohne Verhaltensänderung (Planer); nur für die Doku-Prüfung der Scorecard, gehört nicht zum gespeicherten Plan */
  behaviorChange: z.boolean().optional().catch(undefined),
  /** `"check"` = ausdrücklich eine Prüfung ohne Änderung bei positivem Befund (Planer); gehört nicht zum gespeicherten Plan (Nebenspeicher `PlanOutcomes`); ungültig oder fehlend = normaler Plan */
  outcome: z.literal("check").optional().catch(undefined),
});

/** Plan ohne die Felder zum Ticket-Typ (`kind`, `kindReason`), ohne `split`, `behaviorChange` und `outcome`: so wird er gespeichert */
export function withoutKind(parsed: z.infer<typeof planResultSchema>): { plan: Omit<z.infer<typeof planResultSchema>, "kind" | "kindReason" | "split" | "behaviorChange" | "outcome">; kind: { kind?: string; kindReason?: string }; split: unknown; behaviorChange?: boolean; outcome?: "check" } {
  const { kind, kindReason, split, behaviorChange, outcome, ...plan } = parsed;
  return { plan, split, kind: { ...(kind === undefined ? {} : { kind }), ...(kindReason === undefined ? {} : { kindReason }) }, ...(behaviorChange === undefined ? {} : { behaviorChange }), ...(outcome === undefined ? {} : { outcome }) };
}

/** Ergebnis eines build-Jobs: Der Worker hat den Branch gepusht (Entscheidung 0011, Punkt 2). */
export const pushResultSchema = z.object({
  branch: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40,64}$/, "Commit-ID (SHA) erwartet"),
});

/**
 * Ergebnis eines Nachbesserungs-Jobs (`fix`) ohne Push (Entscheidung 0027): nichts zu tun (`up-to-date`), nicht gelöst
 * (`unresolved`, mit den Konfliktdateien; nur Pfade, nie Inhalte), die Nachbesserung überschreitet den Plan (`needs-plan`) oder der Lauf
 * wurde verworfen, weil der Hoster den Push ablehnte (der PR-Branch hat inzwischen fremde neue Commits: `branch-moved`; auch bei Läufen
 * ohne `fix`, wenn die Aufgabe schon einen PR hat).
 */
export const fixOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("up-to-date") }).strict(),
  z.object({ kind: z.literal("unresolved"), files: z.array(z.string().max(300)).max(50), reason: z.string().max(500) }).strict(),
  z.object({ kind: z.literal("needs-plan"), text: z.string().min(1).max(20_000) }).strict(),
  z.object({ kind: z.literal("branch-moved") }).strict(),
]);
export type FixOutcome = z.infer<typeof fixOutcomeSchema>;

/** Obergrenze des Diff-Vorschlags für zurückgehaltene CI-Dateien (Zeichen, ca. 20 KB) */
export const CI_PROPOSAL_MAX_CHARS = 20_000;

/** Push eines Repos bei Projekten mit mehreren Repos (Entscheidung 0039, Baustein B) */
export const repoPushSchema = pushResultSchema.extend({
  repoId: z.string().regex(/^[a-z0-9-]{1,20}$/),
  files: z.array(z.string()).max(2000).default([]),
  warnings: z.array(z.string().max(300)).max(20).default([]),
});
export type RepoPush = z.infer<typeof repoPushSchema>;

/** Von Quine zurückgehaltene Änderungen an CI-Dateien (Entscheidung 0045) */
export const ciProposalSchema = z
  .object({
    files: z.array(z.string().max(300)).max(200),
    /** Diff gegen die Basis (leer, wenn er ein Secret enthielt oder nicht lesbar war) */
    diff: z.string().max(CI_PROPOSAL_MAX_CHARS),
    /** Der Diff ist gekürzt; der vollständige steht im Lauf-Protokoll */
    truncated: z.boolean(),
    /** Grund, warum kein (vollständiger) Diff dabei ist (z. B. Secret-Treffer: nur Namen) */
    note: z.string().max(500).optional(),
  })
  .strict();
export type CiProposal = z.infer<typeof ciProposalSchema>;

export const completeResultSchema = z
  .object({
    plan: z.unknown().optional(),
    summary: z.string().optional(),
    push: pushResultSchema.optional(),
    /** Pushes je geändertem Repo (nur Projekte mit mehreren Repos); `push` bleibt der des Haupt-Repos bzw. des ersten geänderten */
    pushes: z.array(repoPushSchema).max(6).optional(),
    /** Prüfaufgabe ohne Änderung: der Build hat keine Dateien geändert; gilt nur, wenn der Server den freigegebenen Plan selbst als Prüfung kennt (sonst 400); schließt `push` aus */
    checkOutcome: z.literal(true).optional(),
    /** Nachbesserung ohne Push (Entscheidung 0027); schließt `push` aus */
    fixOutcome: fixOutcomeSchema.optional(),
    /** Konfliktlauf mit Push, der den Ziel-Branch ohne Konfliktstellen eingemergt hat (kein Agent-Entscheid); nur bei `fix.kind = "conflict"` */
    mergedClean: z.boolean().optional(),
    /** geänderte Dateien (nur für den Text des Pull Requests) */
    files: z.array(z.string()).max(2000).optional(),
    /** Zurückgehaltene CI-Dateien (Entscheidung 0045): Pfade und Diff-Vorschlag (vom Worker auf Secrets geprüft und auf 20 KB gekürzt; der Server entschärft ihn nochmals) */
    ciProposal: ciProposalSchema.optional(),
    /** Plan-Abgleich (`build.planCheck`): Liste je Planschritt/Test und bleibende Lücken; nur bei build-Jobs ohne `fix`, deren Claim `planCheck` enthielt (sonst 400). Der Server entschärft und kürzt sie. */
    planCheck: planCheckSchema.optional(),
    /** Hinweise der Secret-Prüfung des Workers (nur Namen und Pfade, nie ein Wert); erscheinen im Text des Pull Requests */
    warnings: z.array(z.string().max(300)).max(20).optional(),
    /** Ergebnis eines review-Jobs (Entscheidung 0022, Baustein C): Befunde oder ein Hinweis */
    review: reviewResultSchema.optional(),
    /** Ergebnis eines plan-review-Jobs (Entscheidung 0029, Baustein C): Punkte, Befunde, Hinweis „Mensch nötig“ oder ein Hinweis */
    planReview: planReviewResultSchema.optional(),
    /** Inhalt von `questions.json` des Planers (Entscheidung 0034): nur ohne gültigen Plan; der Server prüft und entschärft ihn */
    questions: z.unknown().optional(),
    /** Inhalt von `answers.json` eines answerer-Jobs (Entscheidung 0034, Baustein B): der Server prüft und entschärft ihn */
    answers: z.unknown().optional(),
    /** Text von CODEOWNERS aus dem Standard-Branch (nur bei plan-Jobs und nur, wenn der Claim `owners.mode` ≠ off nannte; leer = keine Datei) */
    codeowners: z.string().max(70_000).optional(),
    /** Inhalt von `analysis.json` eines analyze-Jobs (Entscheidung 0043, Baustein C): roh, der Server prüft, entschärft und schwärzt ihn */
    analysis: z.unknown().optional(),
    /** Rohe Meldung eines automation-Jobs (Entscheidung 0047, Baustein A): Ausgabe, Exit-Code, Dauer, Hinweise; der Server wertet aus, der Worker nie */
    automation: automationRawSchema.optional(),
    /** Ergebnis eines learner-Jobs der Art `analyze` (Entscheidung 0033): rohe Regeln (der Server validiert jede einzeln) oder ein Hinweis */
    learning: z
      .object({
        rules: z.array(z.unknown()).max(50),
        notice: z.string().max(500).optional(),
        /** Baustein B: aktive Regeln aus dem Standard-Branch (fehlt bei älteren Workern: dann wird nichts gemessen oder vorgeschlagen) */
        active: z.array(z.unknown()).max(200).optional(),
        /** Baustein B: Einordnung Ereignis → Regel (jede Zuordnung prüft der Server einzeln) */
        matches: z.array(z.unknown()).max(500).optional(),
        /** Baustein B: Regeln, die der Agent entfernen würde (nur ein Zusatz) */
        remove: z.array(z.unknown()).max(50).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CompleteResult = z.infer<typeof completeResultSchema>;

/** Nutzlast jedes Jobs: Der Lauf steht im Job, nicht im Arbeitsspeicher des Servers. */
const jobPayloadSchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  phase: z.enum(JOB_KINDS),
  runId: z.string(),
  /** Reparatur der roten CI (Entscheidung 0022): nur bei build-Jobs, vom Server aus `ci.json` übernommen */
  fix: fixSchema.optional(),
  /** Review-Agent (Entscheidung 0022, Baustein C): nur bei review-Jobs; Kopf-Commit und Basis-Branch für den Diff */
  review: z.object({ headSha: z.string(), base: z.string(), members: z.array(z.object({ repoId: z.string(), headSha: z.string(), base: z.string() })).optional(), /** Delta-Review nach Merge von main (`review.deltaAfterMerge`): Basis-Kopf und geänderte Stellen */ delta: z.object({ base: z.string(), changes: z.array(z.object({ file: z.string(), patch: z.string() })) }).optional() }).optional(),
  /** Planprüfung (Entscheidung 0029, Baustein C): nur bei plan-review-Jobs; Plan, Nummer des Prüfers (1..critics) und Runde */
  planReview: z.object({ planId: z.string(), variant: z.number().int().min(0).optional(), critic: z.number().int().min(1), round: z.number().int().min(1) }).optional(),
  /** Mehrere Planer als Varianten (Entscheidung 0036, Baustein C): nur bei plan-Jobs im Variantenmodus; Nummer des Planers (ab 1), Zahl der Planer und Runde */
  planner: z.object({ number: z.number().int().min(1), of: z.number().int().min(2), round: z.number().int().min(1) }).optional(),
  /** Lernlauf (Entscheidung 0033): nur bei learner-Jobs; `analyze` mit der letzten verarbeiteten Ereignisnummer oder `propose` */
  learner: z.discriminatedUnion("kind", [z.object({ kind: z.literal("analyze"), toSeq: z.number().int().min(1) }), z.object({ kind: z.literal("propose") })]).optional(),
  /** Automatische Beantwortung (Entscheidung 0034, Baustein B): nur bei answerer-Jobs; Runde, Agent (ab 1) und Zahl der Agenten */
  answerer: z.object({ round: z.number().int().min(1), agent: z.number().int().min(1), agents: z.number().int().min(1) }).optional(),
  /** Automatisierung (Entscheidung 0047, Baustein A): nur bei automation-Jobs; welche und warum */
  automation: z.object({ automationId: z.string(), trigger: z.enum(["schedule", "after-merge", "manual"]) }).optional(),
});
type JobPayload = z.infer<typeof jobPayloadSchema>;

// ---------------------------------------------------------------------------
// Ergebnisse
// ---------------------------------------------------------------------------

export interface ClaimResult {
  job: Job;
  run: Run;
  task: Task;
  project: Project;
  /** Alle Pläne der Aufgabe (mit Freigabe/Ablehnung samt Kommentar), älteste zuerst */
  plans: Plan[];
  /** Branch der Aufgabe (`scm.branchTemplate`, beim ersten Build festgelegt); nur bei build- und review-Jobs. Fehlt bei alten Servern: Worker nimmt `quine/<task-id>`. */
  branch?: string;
  /** Nur bei build-Jobs mit eingeschalteter Scorecard ohne gespeicherten Stand von main: der Worker misst zusätzlich die Merge-Basis */
  baselineNeeded?: boolean;
  /** Nur bei build-Jobs zur Reparatur der roten CI: Kopf-Commit und Log-Auszüge der fehlgeschlagenen Läufe */
  fix?: Fix;
  /** Nur bei build-Jobs ohne `fix`, wenn der freigegebene Plan eine Prüfaufgabe ist: ohne Dateiänderung meldet der Worker `checkOutcome` statt eines Fehlschlags. Fehlt bei älteren Servern. */
  planOutcome?: "check";
  /** Nur bei review-Jobs: der Commit, der geprüft wird, und der Basis-Branch des Pull Requests */
  review?: { headSha: string; base: string; /** Delta-Review nach Merge von main (`review.deltaAfterMerge`): nur die geänderten Stellen prüfen */ delta?: { base: string; changes: { file: string; patch: string }[] }; members?: { repoId: string; headSha: string; base: string }[]; ci?: ReviewCi; /** Plan-Abgleich des Builds (entschärft, gekürzt), wenn der Server ihn kennt */ planCheck?: PlanCheckView; /** Vorschau des Builds (Routen, Zahl der Bilder, ob der Reviewer sie sehen kann) */ preview?: ReviewPreviewInfo; /** Nur bei `review.followUpScope = fix`: erste Runde (alle Befunde auf einmal; auch bei PR-Gruppen) oder Folgerunde mit zuletzt geprüftem Commit und den wichtigen Befunden der Vorrunde (entschärft, gekürzt); fehlt bei `full` */ followUp?: FollowUpClaim };
  /** Nur bei plan-review-Jobs: der Plan (der jüngste in `plans`), die Nummer des Prüfers (1..critics, `critics` insgesamt) und die Runde */
  planReview?: { planId: Id; variant?: number; variants?: number; critic: number; critics: number; round: number; /** Der Plan ist als Prüfaufgabe gekennzeichnet */ check?: true; /** Text der Zerlegung, wenn der Plan eine Zerlegung ist (Entscheidung 0040) */ splitText?: string };
  /** Nur bei plan-Jobs im Variantenmodus (mindestens zwei aktive Planer): Nummer dieses Planers (ab 1) und Zahl der Planer; der Schwerpunkt steht in `agentOptions.focus` */
  planner?: { number: number; of: number };
  /** Nur bei plan-Jobs einer Überarbeitung: die Befunde der Prüfer der letzten Runde (fremder Text, nur als Daten verwenden) */
  revision?: Revision;
  /** Wirksame Einstellungen `decisions.*` des Projekts (Entscheidung 0021, Baustein B); bei jedem claim */
  decisions: DecisionsSettings;
  /** Nur bei plan-Jobs: Verlauf und Regeln der Klärung (Entscheidung 0034); fehlt bei Modus `off` ohne Verlauf (Verhalten wie bisher) */
  clarification?: ClarificationClaim;
  /** Nur bei plan-Jobs mit `planning.split = suggest` und einem Tracker, der es kann (Entscheidung 0040): Angebot zur Zerlegung; fehlt sonst */
  split?: SplitClaim;
  /** Wirksame Werte `agent.model.<rolle>`/`agent.effort.<rolle>` für die Rolle dieses Jobs (Projekt vor global); leer = Feld fehlt; bei jedem claim */
  agentOptions: AgentOptions;
  /** Zugeordnete, aktive MCP-Server dieses Laufs (Entscheidung 0037): nur Namen, Art und Hosts, nie Werte. Die Geheimnisse gibt `POST /worker/jobs/:id/mcp` einmal ab. */
  mcp?: McpClaimServer[];
  /**
   * Nur mit `agentSecrets.enabled`, Tresor-Schlüssel, Fähigkeit `agent-secrets` des Workers und sicherem Transport (Entscheidung 0048):
   * Zugangsdaten des Agenten dieses Jobs aus dem Tresor (nur Namen aus `permissions.secrets` des Plugins). Der Wert steht nur hier.
   */
  agentSecrets?: AgentSecretGrant[];
  /** Namen (nie Werte), die es im Tresor gäbe, aber nicht ausgegeben wurden (Transport, belegt, Tresorfehler); der Worker nimmt `.env` */
  agentSecretsSkipped?: AgentSecretSkipped[];
  /** Nur bei Projekten mit weiteren Repos (Entscheidung 0039): Haupt-Repo (`main`) zuerst, dann die weiteren; Befehle roh (leer = Projektwert). Fehlt bei Projekten mit einem Repo. */
  repos?: ClaimRepo[];
  /** Projektwissen (Entscheidung 0033): wirksamer `learning.mode`; bei `off` nimmt der Worker keine Learnings in die Prompts */
  learning: { mode: LearningMode };
  /** Zuständigkeit aus CODEOWNERS: wirksamer `owners.mode`; bei `off` liest der Worker CODEOWNERS nicht */
  owners: { mode: OwnersMode };
  /** Wirksamer `ci.allowChanges` des Projekts (Entscheidung 0045); bei `off` hält der Worker Änderungen an CI-Dateien zurück. Fehlt das Feld (älterer Server): Worker nimmt `off`. */
  ci: { allowChanges: "off" | "on" };
  /** Nur bei build-Jobs ohne `fix` und mit `build.planCheck` = on: Der Worker gleicht den Plan vor dem Push ab und meldet `result.planCheck`. Fehlt sonst (und bei älteren Servern). */
  planCheck?: { enabled: true };
  /** Nur bei plan-Jobs mit `evidence.planner` an und mindestens einem Nachweis (Entscheidung 0043, Baustein B): gekürzte, geschwärzte Nachweise als Daten; fehlt sonst (und bei älteren Servern) */
  evidence?: PromptEvidence[];
  /** Der Server nimmt `result.mergedClean` an; ältere Server nennen das nie, dann sendet der Worker das Feld nicht (strict-Schema) */
  acceptsMergedClean: true;
  /** Nur bei learner-Jobs: Rohdaten für den Lernlauf (`analyze`) bzw. Branch und Änderungen für den Vorschlag (`propose`) */
  learner?: LearnerClaim;
  /** Nur bei answerer-Jobs: Fragen der Runde und bisheriger Verlauf (Entscheidung 0034, Baustein B); Antworten gehören in `answers.json` */
  answerer?: AnswererClaim;
  /** Nur bei analyze-Jobs (Entscheidung 0043, Baustein C): Modus (nur `clean-room`), Obergrenze der Vorschläge und der MCP-Server des Analyzer-Plugins; keine Zugangsdaten */
  analyzer?: AnalyzerClaim;
  /** Nur bei automation-Jobs (Entscheidung 0047, Baustein A): Name, Befehl, Zeitlimit, Auslöser und Stand (main); keine Zugangsdaten, keine Tokens */
  automation?: AutomationClaim;
}

/** Festlegungen des Betreibers als Entscheidung festhalten: Schalter und Ordner im Repo */
export interface DecisionsSettings {
  record: boolean;
  path: string;
}

const DEFAULT_DECISIONS_PATH = "docs/decisions";

type Defer = (() => Promise<void>)[];

/** Nimmt den Claim zurück (Rollback), damit das SCM außerhalb der Transaktion gefragt wird; danach neuer Versuch mit dem Ergebnis. */
class NeedsFixCheck extends Error {
  constructor(readonly key: string, readonly task: Task, readonly project: Project, readonly fix: Fix, readonly prNumber: number) {
    super("Prüfung des Reparatur-Jobs nötig");
  }
}

type FixVerdict = "needed" | { obsolete: string };

const fixKey = (taskId: Id, fix: Fix): string => `${taskId}:${fix.repoId === undefined ? "" : `${fix.repoId}:`}${fix.attempt}:${fix.headSha}`;

/** Der Worker, der abholt: ID, geladene Agent-Adapter und Fähigkeiten (Header `x-quine-capabilities`; fehlt bei älteren Workern) */
interface ClaimWorker { id: string | undefined; agents?: readonly string[] | undefined; capabilities?: readonly string[] | undefined }

/** Fähigkeit des Workers: hält Änderungen an CI-Dateien zurück (Entscheidung 0045) */
export const CAPABILITY_CI_HOLD = "ci-hold";

type ClaimStep = { kind: "none" } | { kind: "again" } | { kind: "claimed"; result: ClaimResult };

/** Frist, nach der ein für einen anderen Worker bestimmter fälliger Job wieder vergeben werden kann (kurz, damit kein erlaubter Worker lange wartet) */
const FOREIGN_JOB_DELAY_MS = 5_000;

/** Obergrenzen der Nachweise im Planer-Prompt (Anzahl, Zeichen) */
const PROMPT_EVIDENCE_MAX_ITEMS = 12;
const PROMPT_EVIDENCE_MAX_CHARS = 6000;

/** Obergrenze für verworfene Jobs in einem `claim`, damit eine kaputte Warteschlange nicht endlos dreht. */
const MAX_CLAIM_STEPS = 50;

const FINISHED: ReadonlySet<Run["status"]> = new Set(["succeeded", "failed", "cancelled"]);

export interface WorkerServiceDeps {
  uow: UnitOfWork;
  scheduler: Scheduler;
  workflow: TaskWorkflow;
  config: Pick<ServerConfig, "maxAttempts" | "lockMs" | "retryDelayMs" | "resumeDelayMs" | "limitFallbackMs">;
  pullRequests: Pick<PullRequests, "openFor"> & Partial<Pick<PullRequests, "openGroupFor">>;
  /** Vergibt `seq` und `at` der Lauf-Ereignisse (Entscheidung 0014, Punkt 7) */
  history: Pick<RunHistory, "reserve">;
  /** Speicher der Patches gescheiterter Läufe */
  patches: Pick<PatchStore, "save">;
  /** Speicher der Artefakte je Lauf; ohne: der Server nimmt keine an (400) */
  artifacts?: Pick<ArtifactStore, "save">;
  /** Vorschau je PR: Kommentar am PR, Bilder für den Reviewer, Test-Konto; ohne: nichts davon */
  preview?: Pick<PreviewReports, "reviewInfo" | "reviewImages" | "login" | "comment">;
  /** Qualitäts-Scorecard: nimmt die Rohwerte des Workers an; ohne: der Server nimmt keine an */
  quality?: Pick<QualityScorecard, "accept" | "baselineNeeded" | "recordPlanFlag">;
  /** Reparaturaufträge der roten CI (Entscheidung 0022); ohne: Jobs bekommen nie `fix` */
  ci?: Pick<CiRepair, "pendingFor" | "consume" | "checkFix" | "discardFix">;
  /** Ergebnisse von Nachbesserungen ohne Push (Entscheidung 0027): Kommentar im PR, Rückfall auf einen neuen Plan; ohne: nichts */
  fixes?: Pick<Conflicts, "reportOutcome" | "refundCleanMerge">;
  /** Wirksame `decisions.record`/`decisions.path` des Projekts; ohne: aus und `docs/decisions` */
  decisions?: (projectId: Id) => DecisionsSettings;
  /** Wirksames Modell und Aufwand für Projekt und Phase des Jobs; ohne: leer (Standard des Agents bzw. des Workers) */
  agentOptions?: (projectId: Id, phase: Run["phase"] | "learner", kind?: RoleKind, index?: number, agentId?: string) => AgentOptions;
  /** Merkt Modell und Aufwand je Lauf für die Laufkarte; ohne: nichts. `get`: Abweichung eines fortgesetzten Laufs beibehalten */
  runAgents?: Pick<RunAgentStore, "set"> & Partial<Pick<RunAgentStore, "get">>;
  /** Abweichung nur für den nächsten plan-/build-Lauf einer Aufgabe (Wiederholen/Nachbessern); ohne: keine */
  overrides?: Pick<RunOverrideStore, "take">;
  /** Externe MCP-Server (Entscheidung 0037): Namen und Hosts für die Claim-Antwort, Abgabe je Lauf */
  mcp?: Pick<McpStore, "claimInfo">;
  /** Weitere Repos je Projekt (Entscheidung 0039); ohne: alle Projekte haben ein Repo */
  repos?: Pick<ReposStore, "claimRepos">;
  /** PR-Gruppen (Entscheidung 0039, Baustein B): die PRs je Repo für Prüfungen von Reparaturen mit `fix.repoId` */
  prGroups?: Pick<PrGroupStore, "get">;
  mcpRuns?: Pick<McpRuns, "register">;
  /** Zugangsdaten der Agenten aus dem Tresor (Entscheidung 0048); ohne: nie ein Feld im Claim */
  agentSecrets?: Pick<AgentSecrets, "issue" | "release">;
  /** Merkt die vom Worker gemeldeten Skills je Projekt (nur Datei im dataDir); ohne: die Meldung wird angenommen und verworfen */
  projectSkills?: Pick<ProjectSkills, "set">;
  /** Review-Agent (Entscheidung 0022, Baustein C); ohne: keine review-Jobs, keine Reaktion auf geöffnete PRs */
  review?: Pick<ReviewAgent, "notePush" | "begin" | "complete" | "baseOf"> & Partial<Pick<ReviewAgent, "ciFor" | "deltaFailed" | "deltaFor" | "followUpFor" | "membersOf" | "notePlanCheck" | "planCheckFor" | "takeNotFinished">>;
  /** Ist das Projekt pausiert (`project.paused`)? Dann werden fällige Jobs seiner Aufgaben zurückgestellt; ohne: nie */
  paused?: (projectId: Id) => boolean;
  /** Planung mit Prüfern (Entscheidung 0029, Baustein C); ohne: kein Prüfer-Ablauf */
  planReviews?: Pick<PlanReviews, "critics" | "begin" | "claimed" | "complete" | "failed" | "drop" | "isCurrent" | "revisionFor" | "viewOf" | "variantsOf">;
  /** Mehrere Planer als Varianten (Entscheidung 0036, Baustein C); ohne: immer ein Planer-Job je Aufgabe */
  planVariants?: Pick<PlanVariants, "isCurrent" | "claimed" | "complete" | "firstKind" | "planFailed" | "restart" | "finishIfComplete" | "drop">;
  /** Zerlegung großer Aufgaben (Entscheidung 0040, Baustein A); ohne: der Planer bekommt nie ein Angebot, ein `split` im Ergebnis wird abgelehnt */
  splits?: Pick<TaskSplits, "claimFor" | "record" | "splitOf">;
  /** Klärung im Ticket (Entscheidung 0034, Baustein A); ohne: der Planer fragt nie zurück */
  clarifications?: Pick<Clarifications, "claimFor" | "mayAsk" | "ask" | "planCreated" | "planStarted" | "isCurrentAnswerer" | "answererClaimed" | "answererView" | "answererComplete" | "answererFailed">;
  /** Kosten je Lauf (Entscheidung 0035): die letzte `usage`-Meldung je Lauf; Fehler beim Speichern stören den Lauf nicht */
  runUsage?: Pick<RunUsage, "record">;
  /** Lernlauf und Vorschlag per Pull Request (Entscheidung 0033, Baustein A); ohne: keine learner-Jobs, `learning.mode` gilt als aus */
  learning?: Pick<Learning, "mode" | "stillWanted" | "claimInfo" | "completeAnalysis" | "completeProposal" | "failed">;
  /** Analyzer-Lauf (Entscheidung 0043, Baustein C); ohne: keine analyze-Jobs */
  analyzer?: Pick<Analyzer, "stillWanted" | "claimInfo" | "markClaimed" | "complete" | "failed">;
  /** Automatisierungen (Entscheidung 0047, Baustein A); ohne: keine automation-Jobs */
  automations?: Pick<Automations, "stillWanted" | "claimInfo" | "markClaimed" | "complete" | "failed" | "released">;
  /** Zuständigkeit aus CODEOWNERS: `mode` im claim, Text aus dem Plan-Ergebnis ablegen; ohne: `off` */
  owners?: Pick<Owners, "mode" | "record">;
  /** Globale Pause (`SystemPauseStore`)? Dann werden alle fälligen Jobs zurückgestellt; ohne: nie */
  systemPaused?: () => boolean;
  /** Ist die einzelne Aufgabe pausiert? Dann werden fällige Jobs der Aufgabe zurückgestellt; ohne: nie */
  taskPaused?: (taskId: Id) => boolean;
  /** Ist das Projekt für die Job-Art außerhalb der Betriebszeit? Liefert dann den Beginn des nächsten Fensters (falls bekannt); sonst `undefined` */
  outsideHours?: (projectId: Id, kind: JobKind) => { next?: Date } | undefined;
  /** Branch-Namen je Aufgabe (`scm.branchTemplate`); ohne: `quine/<task-id>` */
  branchNames?: Pick<BranchNames, "nameFor">;
  /** Ticket-Typ setzen, wenn er fehlt (`tickets.setType`); ohne: nichts */
  ticketKinds?: Pick<TicketKinds, "afterPlan">;
  /** Erlaubte Worker des Projekts (`workers.allowed`); leer = jeder Worker; ohne: keine Einschränkung */
  allowedWorkers?: (projectId: Id) => readonly string[];
  /** Wirksamer `ci.allowChanges` des Projekts (Entscheidung 0045); ohne: `off` */
  ciAllowChanges?: (projectId: Id) => "off" | "on";
  /** Wirksames `build.planCheck` des Projekts (Plan-Abgleich vor dem Push); ohne: aus */
  planCheck?: (projectId: Id) => boolean;
  /** Nachweise (Entscheidung 0043, Baustein B): Zitate in Plänen prüfen und Auswahl für den Planer-Prompt; ohne: keine Prüfung, kein Claim-Feld */
  evidence?: Pick<EvidenceStore, "citable" | "forPrompt">;
  /** Wirksames `evidence.planner` des Projekts; ohne: aus */
  evidencePlanner?: (projectId: Id) => boolean;
  /** Meldung „CI-Dateien zurückgehalten“ am Ticket (Entscheidung 0045); ohne: nichts */
  ciHold?: Pick<CiHoldReports, "report">;
  /** Kennzeichnung „Prüfaufgabe“ je Plan (Nebenspeicher); ohne: kein Plan gilt als Prüfung */
  planOutcomes?: Pick<PlanOutcomes, "isCheck" | "record">;
  /** Ticket-Kommentar bei Prüfaufgaben ohne Änderung; ohne: nichts */
  checkOutcome?: Pick<CheckOutcomeReports, "report">;
  now: () => Date;
  log: Logger;
}

/**
 * Logik hinter der Worker-API: Jobs vergeben, Ereignisse annehmen, Herzschlag,
 * Jobs abschließen oder fehlschlagen lassen, Limit-Pausen. Alles, was Status
 * ändert, läuft in einer Transaktion und über `TaskWorkflow`.
 *
 * Für die Korrektheit braucht der Server keinen Arbeitsspeicher: Token, Versuche
 * und Lauf kommen aus dem Job (`jobs.get`, Lauf-ID im `payload`). Der Worker nennt bei
 * `runs/:id/events` immer Job-ID und Sperr-Token (Entscheidung 0006). `jobByRun` ist nur
 * eine Abkürzung: Beim Abbrechen einer Aufgabe findet der Server so den Job eines Laufs und
 * schließt ihn sofort, statt auf das Ablaufen der Sperre zu warten.
 */
export class WorkerService {
  private readonly jobByRun = new Map<Id, Id>();
  /** Frühester Neustart je Aufgabe nach einer Limit-Pause (nur Arbeitsspeicher, für die Anzeige „Limit des Agenten bis …“) */
  private readonly limitUntil = new Map<Id, string>();
  /** Ergebnisse der Prüfung von Reparatur-Jobs (außerhalb der Transaktion gelesen), je Aufgabe/Versuch/Kopf; gelten für den nächsten Versuch */
  private readonly fixVerdicts = new Map<string, FixVerdict>();

  constructor(private readonly deps: WorkerServiceDeps) {}

  // ---- claim -------------------------------------------------------------

  /** Gibt den nächsten Job (inklusive `lockToken`) oder `undefined`. */
  async claim(input: { kinds?: readonly string[] | undefined; agent?: string | undefined; agents?: readonly string[] | undefined; workerId?: string | undefined; capabilities?: readonly string[] | undefined; transport?: TransportCheck | undefined } = {}): Promise<ClaimResult | undefined> {
    const kinds = this.parseKinds(input.kinds);
    const agent = input.agent ?? "worker";
    const worker: ClaimWorker = { id: input.workerId, agents: input.agents, capabilities: input.capabilities };
    // Läufe, deren fälliger Job in diesem claim schon für einen anderen Worker zurückgestellt wurde
    const deferred = new Set<Id>();
    for (let i = 0; i < MAX_CLAIM_STEPS; i++) {
      const defer: Defer = [];
      let step: ClaimStep;
      try {
        step = await this.deps.uow.run((tx, out) => this.claimStep(tx, out, kinds, agent, worker, deferred, defer));
      } catch (error) {
        if (!(error instanceof NeedsFixCheck) || !this.deps.ci) throw error;
        // Die Transaktion ist zurückgenommen (kein Versuch gezählt); das SCM wird ohne offene Transaktion gefragt.
        if (this.fixVerdicts.size > 100) this.fixVerdicts.clear();
        this.fixVerdicts.set(error.key, await this.deps.ci.checkFix(error.task, error.project, error.fix, error.prNumber));
        continue;
      }
      await this.runDeferred(defer);
      if (step.kind === "none") return undefined;
      if (step.kind === "again") continue;
      this.jobByRun.set(step.result.run.id, step.result.job.id);
      const override = await this.applyOverride(step.result);
      await this.deps.runAgents?.set(step.result.run.id, toRunAgentEntry(step.result.agentOptions, step.result.project.id, override)).catch((error: unknown) => this.deps.log.warn("run-agent.json: Modell des Laufs konnte nicht gemerkt werden", { message: error instanceof Error ? error.message : String(error) }));
      if (this.deps.repos) {
        const repos = await this.deps.repos.claimRepos(step.result.project).catch(() => []);
        if (repos.length > 0) step.result.repos = repos;
      }
      const mcpIds = step.result.agentOptions.mcpServers ?? [];
      if (mcpIds.length > 0 && this.deps.mcp) {
        const info = await this.deps.mcp.claimInfo(step.result.project.id, mcpIds).catch(() => []);
        if (info.length > 0) {
          step.result.mcp = info;
          this.deps.mcpRuns?.register(step.result.job.id, step.result.project.id, info.map((s) => s.id));
        }
      }
      if (this.deps.agentSecrets) {
        const issued = await this.deps.agentSecrets.issue({
          jobId: step.result.job.id,
          projectId: step.result.project.id,
          plugin: step.result.agentOptions.plugin,
          capable: (input.capabilities ?? []).includes(AGENT_SECRETS_CAPABILITY),
          transport: input.transport ?? { ok: false, reason: "plain_http" },
        });
        if (issued.grants.length > 0) step.result.agentSecrets = issued.grants;
        if (issued.skipped.length > 0) step.result.agentSecretsSkipped = issued.skipped;
      }
      const fix = step.result.fix;
      // Der Job hat den Auftrag im Payload: ihn jetzt aus ci.json räumen (idempotent über die Nummer des Versuchs).
      const review = step.result.review;
      // CI-Ergebnis des Kopfs als Daten für den Reviewer: außerhalb der Transaktion, best effort (scheitert nie den Job).
      if (review && this.deps.review?.ciFor) {
        const ci = await this.deps.review.ciFor(step.result.project, review.headSha).catch(() => undefined);
        // `review.waitForCi`: Die Wartezeit lief ab, bevor die CI fertig war: Vermerk für den Reviewer
        const notFinished = this.deps.review.takeNotFinished?.(step.result.task.id, review.headSha) ?? false;
        if (ci || notFinished) step.result.review = { ...review, ci: { ...(ci ?? { runs: [] }), ...(notFinished ? { notFinished: true } : {}) } };
      }
      // Plan-Abgleich des Builds für den Reviewer (schon entschärft gespeichert), best effort
      if (review && this.deps.review?.planCheckFor) {
        const planCheck = await this.deps.review.planCheckFor(step.result.task.id, [review.headSha, ...(review.members ?? []).map((m) => m.headSha)]).catch(() => undefined);
        if (planCheck) step.result.review = { ...(step.result.review ?? review), planCheck };
      }
      // Vorschau des Builds für den Reviewer (nur Hinweise; die Bilder holt der Worker einzeln), best effort
      if (review && this.deps.preview) {
        const info = await this.deps.preview.reviewInfo(step.result.task.id, step.result.agentOptions.plugin ?? "").catch(() => undefined);
        if (info) step.result.review = { ...(step.result.review ?? review), preview: info };
      }
      // Folgerunde: der zuletzt geprüfte Commit muss vor begin() gelesen werden (danach ist es der aktuelle Kopf), best effort
      if (review && this.deps.review?.followUpFor) {
        const followUp = await this.deps.review.followUpFor(step.result.task.id, step.result.project.id, review.headSha, (review.members ?? []).length > 0).catch(() => undefined);
        if (followUp) step.result.review = { ...(step.result.review ?? review), followUp };
      }
      // Der Commit ist vergeben: Er wird nicht noch einmal eingestellt (auch nicht, wenn der Job scheitert).
      if (review) await this.deps.review?.begin(step.result.task.id, review.headSha).catch((error: unknown) => this.deps.log.warn("review-agent.json: Merker konnte nicht gesetzt werden", { message: error instanceof Error ? error.message : String(error) }));
      // Der Prüfer-Job ist vergeben: nicht noch einmal einstellen (auch nicht, wenn der Job scheitert).
      const planReview = step.result.planReview;
      if (planReview) await this.deps.planReviews?.claimed(step.result.task.id, planReview).catch((error: unknown) => this.deps.log.warn("plan-review.json: Merker konnte nicht gesetzt werden", { message: error instanceof Error ? error.message : String(error) }));
      const planner = step.result.planner;
      if (planner) {
        const round = (await this.plannerRound(step.result.job)) ?? 0;
        await this.deps.planVariants?.claimed(step.result.task.id, step.result.project.id, { number: planner.number, round }).catch((error: unknown) => this.deps.log.warn("plan-variants.json: Merker konnte nicht gesetzt werden", { message: error instanceof Error ? error.message : String(error) }));
      }
      const answerer = step.result.answerer;
      if (answerer) await this.deps.clarifications?.answererClaimed(step.result.task.id, answerer).catch((error: unknown) => this.deps.log.warn("clarifications.json: Merker konnte nicht gesetzt werden", { message: error instanceof Error ? error.message : String(error) }));
      if (fix) await this.deps.ci?.consume(step.result.task.id, fix.attempt).catch((error: unknown) => this.deps.log.warn("ci.json: Reparaturauftrag konnte nicht geräumt werden", { message: error instanceof Error ? error.message : String(error) }));
      return step.result;
    }
    this.deps.log.warn("claim: zu viele verworfene Jobs in Folge, Abbruch");
    return undefined;
  }

  /** Runde des Planer-Jobs aus seinem Payload */
  private async plannerRound(job: Job): Promise<number | undefined> {
    const p = jobPayloadSchema.safeParse(job.payload);
    return p.success ? p.data.planner?.round : undefined;
  }

  /**
   * Abweichung für diesen Lauf (Entscheidung 0036, „Wiederholen mit anderem Agenten oder Modell“): gilt nur für plan- und build-Läufe
   * ohne CI-/Konflikt-Reparatur, wird erst nach dem Commit des Claims verbraucht und ändert `result.agentOptions`. Wird ein Lauf
   * fortgesetzt (Limit-Pause, abgelaufene Sperre), gilt die Abweichung seines Eintrags weiter. Gibt den Vermerk für `run-agent.json` zurück.
   */
  private async applyOverride(result: ClaimResult): Promise<RunAgentOverride | undefined> {
    const phase = result.run.phase;
    if (phase !== "plan" && phase !== "build") return undefined;
    if (result.fix?.kind === "ci" || result.fix?.kind === "conflict") return undefined;
    const previous = this.deps.runAgents?.get?.(result.run.id).override;
    let wanted: { agentId?: string | undefined; model?: string | undefined; effort?: AgentOptions["effort"] } | undefined = previous;
    if (!wanted && this.deps.overrides) {
      wanted = await this.deps.overrides.take(result.task.id).catch((error: unknown) => {
        this.deps.log.warn("run-override.json: Abweichung konnte nicht verbraucht werden", { message: error instanceof Error ? error.message : String(error) });
        return undefined;
      });
    }
    if (!wanted) return undefined;
    const standard = result.agentOptions;
    let next: AgentOptions = standard;
    if (wanted.agentId !== undefined && wanted.agentId !== standard.agentId) {
      // Nur ein aktiver Agent der Rolle dieses Jobs gilt; sonst bleibt der Standard-Agent
      const alt = this.deps.agentOptions?.(result.project.id, phase, undefined, undefined, wanted.agentId);
      if (alt?.agentId === wanted.agentId) next = alt;
    }
    if (wanted.model !== undefined) next = { ...next, model: wanted.model };
    if (wanted.effort !== undefined) next = { ...next, effort: wanted.effort };
    const differs = {
      ...(next.agentId !== standard.agentId && next.agentId !== undefined ? { agentId: next.agentId } : {}),
      ...(next.model !== standard.model && next.model !== undefined ? { model: next.model } : {}),
      ...(next.effort !== standard.effort && next.effort !== undefined ? { effort: next.effort } : {}),
    };
    if (Object.keys(differs).length === 0) return undefined;
    result.agentOptions = next;
    return {
      ...differs,
      from: {
        ...(standard.agentId === undefined ? {} : { agentId: standard.agentId }),
        ...(standard.model === undefined ? {} : { model: standard.model }),
        ...(standard.effort === undefined ? {} : { effort: standard.effort }),
      },
    };
  }

  private parseKinds(kinds: readonly string[] | undefined): JobKind[] {
    if (kinds === undefined) return [...JOB_KINDS];
    const invalid = kinds.filter((k) => !isJobKind(k));
    if (invalid.length > 0 || kinds.length === 0) {
      throw new ApiError(400, "invalid_request", `kinds: erlaubt sind ${JOB_KINDS.join(", ")}`);
    }
    return kinds.filter(isJobKind);
  }

  /** Folgen, die erst nach dem Commit der Transaktion laufen (Dateien des Servers); Fehler dort ändern den Ausgang nie. */
  private async runDeferred(defer: Defer): Promise<void> {
    for (const fn of defer) {
      try {
        await fn();
      } catch (error) {
        this.deps.log.warn("Folge nach der Transaktion fehlgeschlagen", { message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private async claimStep(tx: StorageProvider, out: EventQueue, kinds: JobKind[], agent: string, worker: ClaimWorker, deferred: Set<Id>, defer: Defer): Promise<ClaimStep> {
    const { lockMs } = this.deps.config;
    let job = await tx.jobs.claim(kinds, lockMs);
    if (!job) {
      // Keine fälligen Jobs: die beste Aufgabe wird jetzt zum Job.
      const candidate = await this.deps.scheduler.pickNext(tx, kinds, worker);
      if (!candidate) return { kind: "none" };
      const run = await tx.runs.insert({
        id: uuidv7(),
        taskId: candidate.task.id,
        // Der Lernlauf nutzt `Run.phase` `review` (das SDK bleibt unverändert, Entscheidung 0033); die Job-Art `learner` steht im Job.
        phase: candidate.kind === "learner" || candidate.kind === "answerer" || candidate.kind === "automation" ? "review" : candidate.kind,
        agent,
        status: "queued",
      });
      const fix = candidate.kind === "build" ? await this.deps.ci?.pendingFor(candidate.task.id) : undefined;
      const members = candidate.kind === "review" && candidate.commit !== undefined ? await this.deps.review?.membersOf?.(candidate.task).catch(() => undefined) : undefined;
      const delta = candidate.kind === "review" && candidate.commit !== undefined && !members ? await this.deps.review?.deltaFor?.(candidate.task.id, candidate.commit).catch(() => undefined) : undefined;
      const review = candidate.kind === "review" && candidate.commit !== undefined ? { headSha: candidate.commit, base: this.deps.review?.baseOf(candidate.project) ?? "main", ...(members ? { members } : {}), ...(delta ? { delta } : {}) } : undefined;
      const payload: JobPayload = {
        taskId: candidate.task.id,
        projectId: candidate.project.id,
        phase: candidate.kind,
        runId: run.id,
        ...(fix ? { fix } : {}),
        ...(review ? { review } : {}),
        ...(candidate.kind === "plan-review" && candidate.planReview ? { planReview: candidate.planReview } : {}),
        ...(candidate.kind === "plan" && candidate.planner ? { planner: candidate.planner } : {}),
        ...(candidate.kind === "learner" && candidate.learner ? { learner: candidate.learner } : {}),
        ...(candidate.kind === "answerer" && candidate.answerer ? { answerer: candidate.answerer } : {}),
        ...(candidate.kind === "automation" && candidate.automation ? { automation: { automationId: candidate.automation.automationId, trigger: candidate.automation.trigger } } : {}),
      };
      await tx.jobs.enqueue(candidate.kind, payload);
      job = await tx.jobs.claim(kinds, lockMs);
      if (!job) return { kind: "none" };
    }
    return this.handleClaimed(tx, out, job, agent, worker, deferred, defer);
  }

  private async handleClaimed(tx: StorageProvider, out: EventQueue, job: Job, agent: string, worker: ClaimWorker, deferred: Set<Id>, defer: Defer): Promise<ClaimStep> {
    const token = job.lockToken;
    if (token === undefined) throw new Error("Storage hat einen Job ohne lockToken vergeben");
    const { maxAttempts, resumeDelayMs } = this.deps.config;
    const nowIso = this.deps.now().toISOString();

    const payload = jobPayloadSchema.safeParse(job.payload);
    if (!payload.success) {
      await tx.jobs.fail(job.id, token, "Ungültige Job-Nutzlast");
      return { kind: "again" };
    }
    const p = payload.data;
    const run = await tx.runs.get(p.runId);
    const task = await tx.tasks.get(p.taskId);
    if (!run || !task || FINISHED.has(run.status)) {
      // Lauf oder Aufgabe gibt es nicht mehr bzw. der Lauf ist beendet (z. B. abgebrochen): Job verwerfen.
      await tx.jobs.complete(job.id, token);
      return { kind: "again" };
    }

    if (job.attempts > maxAttempts) {
      // Z. B. mehrfach abgelaufene Sperren: Versuche aufgebraucht.
      await this.finalFailure(tx, out, { jobId: job.id, token, run, taskId: task.id, error: "Versuche aufgebraucht" }, defer, p.planReview, p.learner ? { job: p.learner, projectId: p.projectId } : undefined, p.answerer, p.planner, p.automation ? { projectId: p.projectId, automationId: p.automation.automationId } : undefined);
      return { kind: "again" };
    }

    const fitting = task.status === STATUS_FOR_KIND[p.phase] || (p.phase === "build" && task.status === "running");
    if (!fitting) {
      await tx.jobs.complete(job.id, token);
      await tx.runs.update(run.id, {
        status: "cancelled",
        finishedAt: nowIso,
        summary: `Aufgabe nicht mehr im passenden Zustand (${task.status})`,
      });
      return { kind: "again" };
    }

    const project = await tx.projects.get(task.projectId);
    if (!project) throw notFound("Projekt", task.projectId);

    const plans = await tx.plans.list({ taskId: task.id });
    if (p.phase === "plan-review") {
      // Der Plan oder die Runde hat sich geändert (neuer Plan, Aufgabe abgebrochen, Neustart): der Job ist überholt.
      // Im Variantenmodus gibt es noch keinen Plan (`latest` fehlt oder ist ein älterer): der Zustand der Prüfung entscheidet.
      const latest = plans.at(-1);
      if (!p.planReview || !this.deps.planReviews || !(await this.deps.planReviews.isCurrent(task.id, latest?.id, p.planReview))) {
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Plan nicht mehr in Prüfung" });
        return { kind: "again" };
      }
    }

    if (p.phase === "plan" && p.planner) {
      // Die Runde der Planer hat sich geändert (Rückfrage, Neustart, Aufgabe abgebrochen): der Job ist überholt.
      if (!this.deps.planVariants || !(await this.deps.planVariants.isCurrent(task.id, p.planner))) {
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Planer-Runde nicht mehr aktuell" });
        return { kind: "again" };
      }
    }

    if (p.phase === "answerer") {
      // Die Runde ist erledigt (Antwort, Abbruch, neuer Planer-Lauf) oder der Agent ist nicht mehr dran: der Job ist überholt.
      if (!p.answerer || !this.deps.clarifications || !(await this.deps.clarifications.isCurrentAnswerer(task.id, p.answerer))) {
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Beantwortung nicht mehr gewünscht" });
        return { kind: "again" };
      }
    }

    if (p.phase === "analyze") {
      // Die Einstellung wurde ausgeschaltet oder das Plugin ist weg: der Job ist überholt; der Wunsch ist erledigt.
      const analyzer = this.deps.analyzer;
      if (!analyzer || !analyzer.stillWanted(task.projectId)) {
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Analyse nicht mehr gewünscht" });
        if (analyzer) defer.push(() => analyzer.failed(task.projectId));
        return { kind: "again" };
      }
    }

    if (p.phase === "automation") {
      // Die Einstellung wurde ausgeschaltet oder die Automatisierung ist weg oder aus: der Job ist überholt; der Auslöser bleibt stehen (nichts wurde ausgeführt).
      const automations = this.deps.automations;
      if (!automations || !p.automation || !(await automations.stillWanted(task.projectId, p.automation.automationId))) {
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Automatisierung nicht mehr gewünscht" });
        const wanted = p.automation;
        if (automations && wanted) defer.push(() => automations.released(task.projectId, wanted.automationId));
        return { kind: "again" };
      }
    }

    if (p.phase === "learner") {
      // Der Modus wurde umgestellt oder der Vorschlag ist weg: der Job ist überholt.
      if (!p.learner || !this.deps.learning || !(await this.deps.learning.stillWanted(project.id, p.learner))) {
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Lernlauf nicht mehr gewünscht" });
        return { kind: "again" };
      }
    }

    if (this.deps.systemPaused?.() || this.deps.paused?.(project.id) || this.deps.taskPaused?.(task.id)) {
      // System (globale Pause), Projekt (`project.paused`) oder Aufgabe pausiert: der fällige Job bleibt in der Warteschlange, ohne Versuch und ohne den Lauf anzutasten.
      await tx.jobs.complete(job.id, token);
      await tx.jobs.enqueue(job.kind, job.payload, {
        runAfter: new Date(this.deps.now().getTime() + resumeDelayMs).toISOString(),
      });
      return { kind: "again" };
    }

    const closed = this.deps.outsideHours?.(project.id, p.phase);
    if (closed) {
      // Außerhalb der Betriebszeit: der fällige Job bleibt in der Warteschlange bis zum nächsten Fenster (höchstens `resumeDelay`, damit
      // geänderte Einstellungen zügig greifen), ohne Versuch und ohne den Lauf anzutasten.
      const soonest = this.deps.now().getTime() + resumeDelayMs;
      await tx.jobs.complete(job.id, token);
      await tx.jobs.enqueue(job.kind, job.payload, { runAfter: new Date(closed.next ? Math.min(closed.next.getTime(), soonest) : soonest).toISOString() });
      return { kind: "again" };
    }

    if (this.deps.allowedWorkers && !workerMayServe(this.deps.allowedWorkers(project.id), worker.id)) {
      // Projekt erlaubt diesen Worker nicht: der fällige Job (Wiederholung, Wiederaufnahme, Limit-Pause) bleibt für einen erlaubten Worker
      // in der Warteschlange, ohne Versuch und ohne den Lauf anzutasten. Das Projekt blockiert andere Projekte nicht: der claim geht weiter.
      await tx.jobs.complete(job.id, token);
      await tx.jobs.enqueue(job.kind, job.payload, { runAfter: new Date(this.deps.now().getTime() + FOREIGN_JOB_DELAY_MS).toISOString() });
      // Trifft derselbe Lauf im selben claim noch einmal ein, gibt es für diesen Worker nichts (kein Kreiseln).
      if (deferred.has(run.id)) return { kind: "none" };
      deferred.add(run.id);
      return { kind: "again" };
    }

    // Entscheidung 0045: Bei `ci.allowChanges = off` darf nur ein Worker bauen, der CI-Dateien zurückhalten kann (Fähigkeit `ci-hold`). Ältere Worker
    // würden sie mitcommitten: Der Job bleibt für einen aktuellen Worker in der Warteschlange (wie bei `allowedWorkers`), ohne Versuch, ohne den
    // Lauf anzutasten. Betroffen sind alle Jobs, die committen können (Build, Reparatur, Merge/Konflikt); Plan, Prüfung u. a. nicht.
    if (p.phase === "build" && this.ciAllowChanges(project.id) === "off" && worker.capabilities?.includes(CAPABILITY_CI_HOLD) !== true) {
      await tx.jobs.complete(job.id, token);
      await tx.jobs.enqueue(job.kind, job.payload, { runAfter: new Date(this.deps.now().getTime() + FOREIGN_JOB_DELAY_MS).toISOString() });
      if (!deferred.has(run.id)) this.deps.log.warn("Aufgabe wartet auf einen Worker mit der Fähigkeit ci-hold (ci.allowChanges = off, Entscheidung 0045)", { projectId: project.id, taskId: task.id });
      if (deferred.has(run.id)) return { kind: "none" };
      deferred.add(run.id);
      return { kind: "again" };
    }

    // Mehrere Agent-Plugins je Worker: der Worker nennt die geladenen Adapter (`agents`); ein Job für ein anderes Plugin bleibt für einen
    // passenden Worker in der Warteschlange (wie bei `allowedWorkers`). Ohne Liste (ältere Worker) oder ohne Agent-Plugin im Job gilt alles wie bisher.
    const jobAgent = worker.agents === undefined ? undefined : this.agentOptionsOf(project.id, p)?.plugin;
    if (worker.agents !== undefined && jobAgent !== undefined && !worker.agents.includes(jobAgent)) {
      await tx.jobs.complete(job.id, token);
      await tx.jobs.enqueue(job.kind, job.payload, { runAfter: new Date(this.deps.now().getTime() + FOREIGN_JOB_DELAY_MS).toISOString() });
      if (deferred.has(run.id)) return { kind: "none" };
      deferred.add(run.id);
      return { kind: "again" };
    }

    if (run.status === "limit-paused") {
      // Fortsetzung nach Limit-Pause: nur, wenn im Projekt wieder Platz ist.
      const occupied = await this.deps.scheduler.occupied(tx, project.id, run.id);
      if (occupied >= project.maxParallelRuns) {
        await tx.jobs.complete(job.id, token);
        await tx.jobs.enqueue(job.kind, job.payload, {
          runAfter: new Date(this.deps.now().getTime() + resumeDelayMs).toISOString(),
        });
        return { kind: "again" };
      }
    }

    if (p.phase === "build" && p.fix?.kind === "ci" && this.deps.ci) {
      const key = fixKey(task.id, p.fix);
      const verdict = this.fixVerdicts.get(key);
      this.fixVerdicts.delete(key);
      if (verdict === undefined) {
        // Ohne PR gibt es nichts zu prüfen: der Job wird wie bisher vergeben.
        if (p.fix.repoId !== undefined) {
          // Reparatur in einem Repo der PR-Gruppe: der PR dieses Mitglieds mit seiner URL und seinem SCM-Plugin
          const member = (await this.deps.prGroups?.get(task))?.members.find((m) => m.repoId === p.fix?.repoId);
          if (member) throw new NeedsFixCheck(key, task, { ...project, repoUrl: member.repoUrl, scmPlugin: member.scmPlugin }, p.fix, member.number);
        } else {
          const pr = latestPullRequest(await tx.runs.list({ taskId: task.id }));
          if (pr) throw new NeedsFixCheck(key, task, project, p.fix, pr.number);
        }
      } else if (verdict !== "needed") {
        const fix = p.fix;
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: verdict.obsolete });
        if (task.status === "queued") {
          // Das SDK kennt kein Ereignis `queued` → `in-review`; der Umweg über Start und Erfolg führt dorthin.
          await this.deps.workflow.apply(tx, task.id, "run-started", out);
          await this.deps.workflow.apply(tx, task.id, "run-succeeded", out, verdict.obsolete);
        }
        const ci = this.deps.ci;
        defer.push(() => ci.discardFix(task.id, fix));
        return { kind: "again" };
      }
    }

    const running = await tx.runs.update(run.id, { status: "running", agent, startedAt: run.startedAt ?? nowIso });
    let current = task;
    if (p.phase === "build" && task.status === "queued") {
      current = await this.deps.workflow.apply(tx, task.id, "run-started", out);
    }
    const critics = p.phase === "plan-review" ? this.deps.planReviews?.critics(project.id) ?? 0 : 0;
    const latestPlan = plans.at(-1);
    const revision = p.phase === "plan" && latestPlan ? await this.deps.planReviews?.revisionFor(task.id, latestPlan.id) : undefined;
    // `critics` des Claims ist die Zahl bei Beginn der Prüfung (der Zustand merkt sie), nicht die der Einstellung jetzt.
    const clarification = p.phase === "plan" ? await this.deps.clarifications?.claimFor(task) : undefined;
    if (p.phase === "plan") await this.deps.clarifications?.planStarted(task.id);
    const answerer = p.phase === "answerer" && p.answerer ? await this.deps.clarifications?.answererView(task.id, p.answerer) : undefined;
    if (p.phase === "answerer" && !answerer) {
      await tx.jobs.complete(job.id, token);
      await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Beantwortung: nichts zu tun" });
      return { kind: "again" };
    }
    const planReviewView = p.phase === "plan-review" ? await this.deps.planReviews?.viewOf(task.id) : undefined;
    // Variantenmodus: Die bewertete Variante ist der virtuelle jüngste Plan (id = Plan-ID der Variante), der Prüfer liest ihn wie einen Plan.
    const reviewedVariant = p.phase === "plan-review" && p.planReview?.variant ? planReviewView?.variants?.find((v) => v.variant === p.planReview?.variant) : undefined;
    if (p.phase === "plan-review" && p.planReview?.variant && !reviewedVariant) {
      await tx.jobs.complete(job.id, token);
      await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Variante nicht mehr in Prüfung" });
      return { kind: "again" };
    }
    const claimPlans: Plan[] = reviewedVariant ? [...plans, { id: reviewedVariant.planId, taskId: task.id, ...reviewedVariant.plan, author: { agent: reviewedVariant.agent } }] : plans;
    // Zerlegung (Entscheidung 0040): Angebot nur im Planer-Job ohne Varianten (mehrere Planer schreiben nie eine Zerlegung)
    const split = p.phase === "plan" && !p.planner ? await this.deps.splits?.claimFor(task, project) : undefined;
    const planReviewCheck = p.phase === "plan-review" && latestPlan !== undefined && (await this.deps.planOutcomes?.isCheck(task.id, reviewedVariant?.planId ?? p.planReview?.planId ?? latestPlan.id).catch(() => false)) === true;
    const splitText = p.phase === "plan-review" && latestPlan ? await this.splitTextOf(reviewedVariant ? undefined : (p.planReview?.planId ?? latestPlan.id)) : undefined;
    const learner = p.phase === "learner" && p.learner ? await this.deps.learning?.claimInfo(project.id, p.learner) : undefined;
    if (p.phase === "learner" && !learner) {
      // Kein Auftrag (z. B. der Vorschlag ist inzwischen erledigt): der Job wird verworfen.
      await tx.jobs.complete(job.id, token);
      await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Lernlauf: nichts zu tun" });
      return { kind: "again" };
    }
    const analyzer = p.phase === "analyze" ? this.deps.analyzer?.claimInfo(project.id) : undefined;
    if (p.phase === "analyze") {
      const service = this.deps.analyzer;
      if (!analyzer || !service) {
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Analyse: kein Auftrag" });
        if (service) defer.push(() => service.failed(project.id));
        return { kind: "again" };
      }
      defer.push(() => service.markClaimed(project.id));
    }
    const automation = p.phase === "automation" && p.automation ? await this.deps.automations?.claimInfo(project.id, { kind: "automation", ...p.automation }) : undefined;
    if (p.phase === "automation") {
      const service = this.deps.automations;
      const wanted = p.automation;
      if (!automation || !service || !wanted) {
        await tx.jobs.complete(job.id, token);
        await tx.runs.update(run.id, { status: "cancelled", finishedAt: nowIso, summary: "Automatisierung: kein Auftrag" });
        if (service && wanted) defer.push(() => service.released(project.id, wanted.automationId));
        return { kind: "again" };
      }
      defer.push(() => service.markClaimed(project.id, { kind: "automation", ...wanted }));
    }
    const branch = p.phase === "build" || p.phase === "review" ? await this.branchOf(tx, task, project) : undefined;
    const evidence = p.phase === "plan" && this.deps.evidence && this.deps.evidencePlanner?.(project.id) === true ? await this.evidenceFor(tx, task.id, project.id) : [];
    const baselineNeeded = p.phase === "build" && this.deps.quality ? await this.deps.quality.baselineNeeded(project.id) : false;
    // Prüfaufgaben (planOutcome "check") bleiben vom Plan-Abgleich unberührt
    const checkBuild = p.phase === "build" && !p.fix && (await this.isCheckPlan(task.id, claimPlans));
    return { kind: "claimed", result: {
        job,
        run: running,
        task: current,
        project,
        plans: claimPlans,
        // Agent der Rolle dieses Jobs (Entscheidung 0036 A); CI-Reparatur und Konfliktlösung unterscheidet `fix.kind`, Prüfer die Nummer
        agentOptions: this.agentOptionsOf(project.id, p) ?? {},
        decisions: this.deps.decisions?.(project.id) ?? { record: false, path: DEFAULT_DECISIONS_PATH },
        learning: { mode: this.deps.learning?.mode(project.id) ?? "off" },
        owners: { mode: this.deps.owners?.mode(project.id) ?? "off" },
        ci: { allowChanges: this.ciAllowChanges(project.id) },
        ...(p.phase === "build" && !p.fix && !checkBuild && this.deps.planCheck?.(project.id) === true ? { planCheck: { enabled: true as const } } : {}),
        acceptsMergedClean: true,
        ...(branch ? { branch } : {}),
        ...(learner ? { learner } : {}),
        ...(analyzer ? { analyzer } : {}),
        ...(automation ? { automation } : {}),
        ...(evidence.length > 0 ? { evidence } : {}),
        ...(answerer ? { answerer } : {}),
        ...(p.phase === "build" && p.fix ? { fix: p.fix } : {}),
        ...(p.phase === "build" && !p.fix && checkBuild ? { planOutcome: "check" as const } : {}),
        ...(baselineNeeded ? { baselineNeeded: true } : {}),
        ...(p.phase === "review" && p.review ? { review: p.review } : {}),
        ...(p.phase === "plan-review" && p.planReview ? { planReview: { ...p.planReview, ...(reviewedVariant ? { planId: reviewedVariant.planId } : {}), ...(planReviewView?.variants ? { variants: planReviewView.variants.length } : {}), ...(splitText === undefined ? {} : { splitText }), ...(planReviewCheck ? { check: true as const } : {}), critics: planReviewView?.critics ?? critics } } : {}),
        ...(p.phase === "plan" && p.planner ? { planner: { number: p.planner.number, of: p.planner.of } } : {}),
        ...(revision ? { revision } : {}),
        ...(clarification ? { clarification } : {}),
        ...(split ? { split } : {}),
      },
    };
  }

  /** Nachweise für den Planer-Prompt: zuerst Lauf-Nachweise der Aufgabe, dann das Projekt nach Konfidenz (Obergrenzen) */
  private async evidenceFor(tx: StorageProvider, taskId: Id, projectId: Id): Promise<PromptEvidence[]> {
    const runIds = new Set((await tx.runs.list({ taskId })).map((r) => r.id));
    return (await this.deps.evidence?.forPrompt(projectId, { runIds, maxItems: PROMPT_EVIDENCE_MAX_ITEMS, maxChars: PROMPT_EVIDENCE_MAX_CHARS }, tx)) ?? [];
  }

  /**
   * Prüft die Zitate (`evidenceIds`, Marker `[E:<kurz-id>]`) gegen die Nachweise des Projekts der Aufgabe und gibt den Plan mit vollen
   * IDs zurück. Ohne Zitate unverändert; Verstoß: 400 mit Einzelbefunden (der Planer bekommt die Meldung).
   */
  private async checkEvidence<T extends { steps: string[]; risks: string[]; evidenceIds: string[] }>(tx: StorageProvider, taskId: Id, plan: T): Promise<T> {
    const store = this.deps.evidence;
    if (!store || (plan.evidenceIds.length === 0 && extractMarkers([...plan.steps, ...plan.risks]).length === 0)) return plan;
    const task = await tx.tasks.get(taskId);
    if (!task) return plan;
    const known = await store.citable(task.projectId, tx);
    const before = citedBefore(await tx.plans.list({ taskId }), known);
    const result = checkCitations(plan, task.projectId, known, before);
    if (!result.ok) throw new ApiError(400, "invalid_request", "result.plan: Nachweise im Plan sind ungültig (evidenceIds und [E:<kurz-id>] müssen auf vorhandene Nachweise dieses Projekts zeigen)", result.issues);
    return { ...plan, evidenceIds: result.evidenceIds };
  }

  /** Ist der freigegebene (sonst der jüngste) Plan als Prüfaufgabe gekennzeichnet? Nur der Server-Nebenspeicher entscheidet, nie der Worker. */
  private async isCheckPlan(taskId: Id, plans: readonly Plan[]): Promise<boolean> {
    const plan = [...plans].reverse().find((p) => p.approval?.decision === "approved") ?? plans.at(-1);
    return plan !== undefined && (await this.deps.planOutcomes?.isCheck(taskId, plan.id).catch(() => false)) === true;
  }

  /** Wirksamer `ci.allowChanges` des Projekts; ohne Quelle (oder bei unbekanntem Wert) `off`: fail closed */
  private ciAllowChanges(projectId: Id): "off" | "on" {
    return this.deps.ciAllowChanges?.(projectId) === "on" ? "on" : "off";
  }

  /** Text der Zerlegung für die Planprüfer; `undefined`, wenn der Plan keine Zerlegung ist */
  private async splitTextOf(planId: Id | undefined): Promise<string | undefined> {
    const split = planId === undefined ? undefined : await this.deps.splits?.splitOf(planId);
    return split === undefined ? undefined : splitText(split);
  }

  /** Agent der Rolle dieses Jobs (Entscheidung 0036 A) laut Server; CI-Reparatur und Konfliktlösung unterscheidet `fix.kind`, Prüfer und Planer die Nummer */
  private agentOptionsOf(projectId: Id, p: JobPayload): AgentOptions | undefined {
    if (p.phase === "answerer") return this.deps.agentOptions?.(projectId, "review", "answerer", p.answerer ? p.answerer.agent - 1 : undefined);
    // Der Analyse-Lauf liest nur und fasst zusammen wie der Lernlauf: gleiche Rolle (Modell, Aufwand, Agent)
    if (p.phase === "analyze") return this.deps.agentOptions?.(projectId, "learner");
    // Die Automatisierung ist kein Agent-Lauf: ein Befehl in der Sandbox
    if (p.phase === "automation") return undefined;
    return this.deps.agentOptions?.(projectId, p.phase, p.phase === "build" && (p.fix?.kind === "ci" || p.fix?.kind === "conflict") ? (p.fix.kind === "ci" ? "ci" : "conflict") : undefined, p.phase === "plan-review" && p.planReview ? p.planReview.critic - 1 : p.phase === "plan" && p.planner ? p.planner.number - 1 : undefined);
  }

  /** Branch-Name der Aufgabe: gespeichert oder beim ersten Build gebildet; ohne Speicher `quine/<task-id>` */
  private async branchOf(tx: StorageProvider, task: Task, project: Project | undefined): Promise<string> {
    const names = this.deps.branchNames;
    if (!names) return `quine/${task.id}`;
    const proj = project ?? (await tx.projects.get(task.projectId));
    if (!proj) return `quine/${task.id}`;
    const hasPr = latestPullRequest(await tx.runs.list({ taskId: task.id })) !== undefined;
    return names.nameFor(task, proj, hasPr);
  }

  // ---- Ereignisse und Herzschlag -----------------------------------------

  /**
   * Nimmt `AgentEvent`s eines Laufs an und verteilt sie als `run.event`
   * (`approval_request` zusätzlich als `approval.requested`). Jeder Aufruf ist
   * zugleich ein Herzschlag: Die Sperre des Jobs wird mit dem Token **des Workers** über
   * `jobs.extend` verlängert. Passt der Token nicht (Sperre abgelaufen und neu vergeben, Job geschlossen):
   * `LockLostError`, HTTP 409, und nichts wird verteilt; der Worker bricht den Lauf dann ab.
   * `usage` mit `limitHit` pausiert den Lauf. `cancel: true` sagt dem Worker, dass der Lauf abgebrochen wurde.
   */
  async acceptEvents(
    runId: Id,
    events: AgentEvent[],
    auth: { jobId: Id; lockToken: string },
  ): Promise<{ accepted: number; cancel: boolean }> {
    const result = await this.deps.uow.run(async (tx, out) => {
      const run = await tx.runs.get(runId);
      if (!run) throw notFound("Lauf", runId);
      if (run.status === "cancelled") return { accepted: 0, cancel: true };
      if (FINISHED.has(run.status)) return { accepted: 0, cancel: false };

      const job = await this.jobOfRun(tx, auth.jobId, runId);
      await tx.jobs.extend(auth.jobId, auth.lockToken, this.deps.config.lockMs); // NotFoundError / LockLostError (409)

      const stamp = await this.deps.history.reserve(runId, events.length);
      for (const [i, event] of events.entries()) {
        out.push({ type: "run.event", runId, event, seq: stamp.seq + i, at: stamp.at });
        if (event.type === "approval_request") {
          out.push({ type: "approval.requested", runId, action: event.action, risk: event.risk });
        }
      }
      const limit = events.find((e) => e.type === "usage" && e.limitHit === true);
      if (limit && limit.type === "usage") await this.pauseForLimit(tx, out, run, limit.resetsAt, job, auth.lockToken);
      return { accepted: events.length, cancel: false, usage: this.usageContext(job) };
    });
    const { usage, ...answer } = result;
    if (usage && this.deps.runUsage && events.some((e) => e.type === "usage")) {
      try {
        await this.deps.runUsage.record(runId, usage, events);
      } catch (error) {
        this.deps.log.warn("Kosten des Laufs konnten nicht gespeichert werden", { runId, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (answer.cancel || events.some((e) => e.type === "usage" && e.limitHit === true)) this.jobByRun.delete(runId);
    return answer;
  }

  /** Aufgabe, Projekt und Stufe aus dem Job-Payload für `RunUsage`; ohne gültigen Payload nichts. */
  private usageContext(job: Job): { taskId: Id; projectId: Id; stage: ReturnType<typeof stageOf> } | undefined {
    const p = jobPayloadSchema.safeParse(job.payload);
    return p.success ? { taskId: p.data.taskId, projectId: p.data.projectId, stage: stageOf(p.data) } : undefined;
  }

  /** Der Job muss existieren und zu diesem Lauf gehören (Token und Zustand prüft `jobs.extend`). */
  private async jobOfRun(tx: StorageProvider, jobId: Id, runId: Id): Promise<Job> {
    const job = await tx.jobs.get(jobId);
    if (!job) throw notFound("Job", jobId);
    const payload = jobPayloadSchema.safeParse(job.payload);
    if (!payload.success || payload.data.runId !== runId) {
      throw new ApiError(400, "job_run_mismatch", `Job ${jobId} gehört nicht zu Lauf ${runId}`);
    }
    return job;
  }

  /**
   * Herzschlag für lange stille Phasen: verlängert die Sperre. Falscher Token oder verlorene
   * Sperre: `LockLostError` (409). `cancel: true`, wenn der Lauf inzwischen abgebrochen wurde.
   */
  async heartbeat(jobId: Id, lockToken: string): Promise<{ lockedUntil: string | undefined; cancel: boolean }> {
    return this.deps.uow.run(async (tx) => {
      const job = await tx.jobs.extend(jobId, lockToken, this.deps.config.lockMs);
      const payload = jobPayloadSchema.safeParse(job.payload);
      const run = payload.success ? await tx.runs.get(payload.data.runId) : undefined;
      return { lockedUntil: job.lockedUntil, cancel: run?.status === "cancelled" };
    }).then((r) => {
      if (r.cancel) this.forgetJob(jobId);
      return r;
    });
  }

  private async pauseForLimit(
    tx: StorageProvider,
    out: EventQueue,
    run: Run,
    resetsAt: string | undefined,
    job: Job,
    lockToken: string,
  ): Promise<void> {
    if (run.status === "limit-paused") return;
    const runAfter = this.resolveResetsAt(resetsAt);
    await tx.runs.update(run.id, { status: "limit-paused" });
    if (run.phase === "build") await this.deps.workflow.tryApply(tx, run.taskId, "run-paused", out, "Abo-Limit erreicht");

    // Alten Job schließen, neuen mit runAfter einreihen: Limit-Pausen verbrauchen keine Versuche.
    await tx.jobs.complete(job.id, lockToken);
    await tx.jobs.enqueue(job.kind, job.payload, { runAfter });
    this.limitUntil.set(run.taskId, runAfter);
  }

  /** Bis wann die Aufgabe wegen eines Abo-Limits pausiert ist, falls dieser Server es weiß (nach einem Neustart nicht mehr). */
  limitUntilOf(taskId: Id): string | undefined {
    return this.limitUntil.get(taskId);
  }

  private resolveResetsAt(resetsAt: string | undefined): string {
    const now = this.deps.now().getTime();
    const parsed = resetsAt === undefined ? Number.NaN : Date.parse(resetsAt);
    return new Date(Number.isNaN(parsed) ? now + this.deps.config.limitFallbackMs : Math.max(parsed, now)).toISOString();
  }

  // ---- Patch gescheiterter Läufe ------------------------------------------

  /**
   * Nimmt den Patch eines build-Jobs an (Entscheidung 0019, Baustein A). Der Worker schickt ihn vor `fail`; der Token wird wie bei
   * den Ereignissen geprüft und die Sperre verlängert (`jobs.extend`: falscher Token oder abgelaufen → 409). Ein neuer Patch für
   * denselben Lauf (Wiederholung des Jobs) überschreibt den alten. Der Lauf muss nicht mehr `running` sein, nur der Token zählt.
   */
  async acceptPatch(jobId: Id, lockToken: string, data: Uint8Array): Promise<{ bytes: number }> {
    const runId = await this.deps.uow.run(async (tx) => {
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      const payload = jobPayloadSchema.safeParse(job.payload);
      if (!payload.success) throw new ApiError(400, "invalid_request", `Job ${jobId} hat keine gültige Nutzlast`);
      if (payload.data.phase !== "build") throw new ApiError(400, "invalid_request", "Patches gibt es nur für build-Jobs");
      await tx.jobs.extend(jobId, lockToken, this.deps.config.lockMs); // LockLostError (409)
      return payload.data.runId;
    });
    const info = await this.deps.patches.save(runId, data);
    return { bytes: info.bytes };
  }

  /**
   * Nimmt die Artefakte eines build-/fix-Jobs an (ZIP; Entscheidung siehe inbox/2026-12-12-artefakte.md). Token und Sperre wie bei
   * `acceptPatch` (`jobs.extend`, 409 bei verlorener Sperre); der Server prüft jeden Eintrag unabhängig vom Worker. Ein neuer
   * Satz für denselben Lauf ersetzt den alten.
   */
  async acceptArtifacts(jobId: Id, lockToken: string, data: Uint8Array): Promise<{ files: number; bytes: number }> {
    const store = this.deps.artifacts;
    if (!store) throw new ApiError(400, "invalid_request", "Der Server nimmt keine Artefakte an");
    const runId = await this.deps.uow.run(async (tx) => {
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      const payload = jobPayloadSchema.safeParse(job.payload);
      if (!payload.success) throw new ApiError(400, "invalid_request", `Job ${jobId} hat keine gültige Nutzlast`);
      if (payload.data.phase !== "build") throw new ApiError(400, "invalid_request", "Artefakte gibt es nur für build-Jobs (auch Nachbesserungen)");
      await tx.jobs.extend(jobId, lockToken, this.deps.config.lockMs); // LockLostError (409)
      return payload.data.runId;
    });
    return store.save(runId, data);
  }

  /** Test-Konto der Vorschau (`Benutzer:Passwort`) für einen build-Job des Projekts; `undefined`, wenn keins eingestellt oder auffindbar ist. Braucht die gültige Sperre. */
  async previewLogin(jobId: Id, lockToken: string): Promise<string | undefined> {
    const projectId = await this.jobProject(jobId, lockToken, "build");
    return this.deps.preview?.login(projectId);
  }

  /** Nachher-Bilder der Vorschau des Builds für einen review-Job (Base64); braucht die gültige Sperre. */
  async previewImages(jobId: Id, lockToken: string): Promise<{ routes: string[]; files: { path: string; base64: string }[] }> {
    const taskId = await this.jobTask(jobId, lockToken, "review");
    return this.deps.preview ? this.deps.preview.reviewImages(taskId) : { routes: [], files: [] };
  }

  private async jobProject(jobId: Id, lockToken: string, phase: JobKind): Promise<Id> {
    return (await this.jobPayload(jobId, lockToken, phase)).projectId;
  }

  private async jobTask(jobId: Id, lockToken: string, phase: JobKind): Promise<Id> {
    return (await this.jobPayload(jobId, lockToken, phase)).taskId;
  }

  private async jobPayload(jobId: Id, lockToken: string, phase: JobKind): Promise<JobPayload> {
    return this.deps.uow.run(async (tx) => {
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      const payload = jobPayloadSchema.safeParse(job.payload);
      if (!payload.success || payload.data.phase !== phase) throw new ApiError(400, "invalid_request", `Der Job ${jobId} ist kein ${phase}-Job`);
      await tx.jobs.extend(jobId, lockToken, this.deps.config.lockMs); // LockLostError (409)
      return payload.data;
    });
  }

  /**
   * Nimmt die Rohwerte der Qualitäts-Scorecard eines build-Jobs an (Sperr-Token und Sperre wie bei `acceptArtifacts`). Ist die
   * Scorecard für das Projekt aus (oder der Server kennt sie nicht), wird nichts gespeichert (`accepted: 0`). Unbekannte Prüfungen
   * im Body werden ausgelassen, nicht abgelehnt (alte und neue Worker).
   */
  async acceptScorecard(jobId: Id, lockToken: string, body: { headSha: string; checks: unknown; baseline?: { sha: string; checks: unknown } }): Promise<{ accepted: number }> {
    const info = await this.deps.uow.run(async (tx) => {
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      const payload = jobPayloadSchema.safeParse(job.payload);
      if (!payload.success) throw new ApiError(400, "invalid_request", `Job ${jobId} hat keine gültige Nutzlast`);
      if (payload.data.phase !== "build") throw new ApiError(400, "invalid_request", "Die Scorecard gibt es nur für build-Jobs");
      await tx.jobs.extend(jobId, lockToken, this.deps.config.lockMs); // LockLostError (409)
      return { taskId: payload.data.taskId, projectId: payload.data.projectId, runId: payload.data.runId };
    });
    if (!this.deps.quality) return { accepted: 0 };
    return this.deps.quality.accept(info, body);
  }

  /**
   * Projekt eines laufenden Jobs für Nachweise (Entscheidung 0043, Baustein A): das Projekt kommt aus dem Job, nie aus dem Body des
   * Workers. Jede Phase darf Nachweise liefern; Sperr-Token und Sperre müssen stimmen (409 bei verlorener Sperre).
   */
  async evidenceScope(jobId: Id, lockToken: string): Promise<{ projectId: Id; runId: Id; phase: JobKind }> {
    return this.deps.uow.run(async (tx) => {
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      const payload = jobPayloadSchema.safeParse(job.payload);
      if (!payload.success) throw new ApiError(400, "invalid_request", `Job ${jobId} hat keine gültige Nutzlast`);
      await tx.jobs.extend(jobId, lockToken, this.deps.config.lockMs); // LockLostError (409)
      return { projectId: payload.data.projectId, runId: payload.data.runId, phase: payload.data.phase };
    });
  }

  /** Skill-Namen aus dem Standard-Branch (Abgleich je Projekt, Entscheidung 0036 A): braucht die gültige Sperre; schreibt nur in eine Datei */
  /** Prüft Job und Sperr-Token für die Abgabe der MCP-Server (verlängert die Sperre wie `acceptSkills`) */
  async verifyJob(jobId: Id, lockToken: string): Promise<void> {
    await this.deps.uow.run(async (tx) => {
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      await tx.jobs.extend(jobId, lockToken, this.deps.config.lockMs); // LockLostError (409)
    });
  }

  async acceptSkills(jobId: Id, report: SkillsReport): Promise<{ accepted: number }> {
    const projectId = await this.deps.uow.run(async (tx) => {
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      const payload = jobPayloadSchema.safeParse(job.payload);
      if (!payload.success) throw new ApiError(400, "invalid_request", `Job ${jobId} hat keine gültige Nutzlast`);
      await tx.jobs.extend(jobId, report.lockToken, this.deps.config.lockMs); // LockLostError (409)
      return payload.data.projectId;
    });
    await this.deps.projectSkills?.set(projectId, report);
    return { accepted: report.names.length };
  }

  // ---- complete / fail ---------------------------------------------------

  /**
   * Schließt einen Job ab. Bei `plan`-Jobs gehört der Plan in `result.plan`; er wird gespeichert und
   * die Aufgabe geht nach `awaiting-approval` (Autopilot: `queued`). Bei `build`-Jobs geht sie nach `in-review`.
   * Falscher Token oder abgelaufene Sperre: `LockLostError` (HTTP 409). Ein ungültiger Plan (400)
   * lässt den Job gesperrt, der Worker kann es erneut versuchen.
   */
  async complete(
    jobId: Id,
    input: { lockToken: string; result?: CompleteResult | undefined },
  ): Promise<{ planId?: Id; pullRequest?: PullRequestRef }> {
    // Der Pull Request wird vor der Transaktion geöffnet: Der Aufruf an den Hoster dauert und gehört nicht in eine Datenbank-Transaktion.
    const pullRequest = await this.preparePullRequest(jobId, input);
    /** Folgen nach dem Commit der Transaktion (Review-Agent): Fehler dort ändern den Ausgang nie */
    let after: (() => Promise<void>) | undefined;
    let built: { taskId: Id; runId: Id } | undefined;
    let checked: { taskId: Id; summary: string | undefined } | undefined;
    const result = await this.deps.uow.run(async (tx, out) => {
      after = undefined;
      built = undefined;
      checked = undefined;
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      await tx.jobs.complete(jobId, input.lockToken); // LockLostError bei falschem Token; spätere Fehler rollen das zurück

      const payload = jobPayloadSchema.safeParse(job.payload);
      if (!payload.success) {
        this.deps.log.warn("Job mit ungültiger Nutzlast abgeschlossen; Lauf und Aufgabe bleiben unverändert", { jobId });
        return {};
      }
      const run = await tx.runs.get(payload.data.runId);
      if (!run) throw notFound("Lauf", payload.data.runId);
      if (run.status === "cancelled") throw new ApiError(409, "run_cancelled", `Lauf ${run.id} wurde abgebrochen`);
      const summary = input.result?.summary;
      await tx.runs.update(run.id, {
        status: "succeeded",
        finishedAt: this.deps.now().toISOString(),
        ...(summary === undefined ? {} : { summary }),
        ...(pullRequest === undefined ? {} : { pullRequest }),
      });

      if (payload.data.phase === "answerer") {
        // Die Beantwortung ändert den Status der Aufgabe nie (sie bleibt `planning`); Änderungen am Arbeitsbereich und Pushes gibt es nicht.
        const a = payload.data.answerer;
        const clarifications = this.deps.clarifications;
        if (clarifications && a) after = () => clarifications.answererComplete({ taskId: run.taskId, round: a.round, agent: a.agent, raw: input.result?.answers });
        return {};
      }
      if (payload.data.phase === "automation") {
        // Eine Automatisierung ändert die System-Aufgabe nie. Die rohe Meldung wertet der Server nach dem Commit aus (Datei im Datenordner); ein Fehler dort
        // lässt den Auslöser stehen (zeitbasierte Wiederholung), er ist nie „abgearbeitet“.
        const automations = this.deps.automations;
        const wanted = payload.data.automation;
        const projectId = payload.data.projectId;
        if (automations && wanted) after = async () => void (await automations.complete({ projectId, runId: run.id, automationId: wanted.automationId, raw: input.result?.automation }));
        return {};
      }
      if (payload.data.phase === "analyze") {
        // Ein Analyse-Lauf ändert die System-Aufgabe nie und legt nie eine Aufgabe an: Nachweise und Vorschläge (`proposed`) entstehen erst nach dem Commit.
        const analyzer = this.deps.analyzer;
        const projectId = payload.data.projectId;
        if (analyzer) after = async () => void (await analyzer.complete({ projectId, runId: run.id, raw: input.result?.analysis }));
        return {};
      }
      if (payload.data.phase === "learner") {
        // Ein Lernlauf ändert die System-Aufgabe nie. `analyze`: Regeln validieren und als Vorschlag merken; `propose`: der Worker hat den Branch gepusht, jetzt PR öffnen bzw. aktualisieren.
        const learning = this.deps.learning;
        const job = payload.data.learner;
        const projectId = payload.data.projectId;
        if (learning && job?.kind === "analyze") {
          const result = input.result?.learning ?? { rules: [], notice: "Der Worker hat kein Ergebnis des Lernlaufs gemeldet." };
          after = async () => void (await learning.completeAnalysis({ projectId, toSeq: job.toSeq, result }));
        } else if (learning && job?.kind === "propose") {
          const push = input.result?.push;
          after = async () => {
            const project = await this.deps.uow.read.projects.get(projectId);
            if (project) await learning.completeProposal({ project, runId: run.id, push });
          };
        }
        return {};
      }
      if (payload.data.phase === "review") {
        // Ein Review ändert den Status der Aufgabe nie: Sie bleibt `in-review`, das Ergebnis geht an den Review-Agenten.
        const reviewed: ReviewResult = input.result?.review ?? { notice: "Der Worker hat kein Ergebnis des Reviews gemeldet." };
        const commit = payload.data.review?.headSha;
        const review = this.deps.review;
        if (review && commit !== undefined) after = () => review.complete({ runId: run.id, taskId: run.taskId, commit, result: reviewed, members: payload.data.review?.members });
        return {};
      }
      if (payload.data.phase === "plan-review") {
        // Eine Planprüfung ändert den Status der Aufgabe nie: Sie bleibt `planning`, das Ergebnis geht an die Planprüfung.
        const pr = payload.data.planReview;
        const planReviews = this.deps.planReviews;
        const result: PlanReviewResult = input.result?.planReview ?? { notice: "Der Worker hat kein Ergebnis der Planprüfung gemeldet." };
        if (planReviews && pr) after = () => planReviews.complete({ taskId: run.taskId, planId: pr.planId, round: pr.round, ...(pr.variant === undefined ? {} : { variant: pr.variant }), critic: pr.critic, runId: run.id, result });
        return {};
      }
      if (payload.data.phase === "plan") {
        // Fragen statt Plan (Entscheidung 0034): nur ohne gültigen Plan (plan.json gewinnt), nur wenn der Modus es erlaubt und die
        // Rundengrenze nicht erreicht ist. Alles andere verhält sich wie bisher (ein älterer Worker liefert nie `questions`).
        const clarifications = this.deps.clarifications;
        const questions = input.result?.questions;
        if (clarifications && questions !== undefined && !planResultSchema.safeParse(input.result?.plan).success) {
          const asking = await tx.tasks.get(run.taskId);
          if (asking && (await clarifications.mayAsk(asking))) {
            const file = parseQuestionsFile(questions);
            if (file.ok) {
              after = await clarifications.ask(tx, out, asking, file.data);
              // Mehrere Planer: die Runde wartet auf die Antwort; die Varianten dieser Runde sind verworfen, danach planen alle neu.
              const planner = payload.data.planner;
              if (planner) await this.deps.planVariants?.restart(run.taskId, asking.projectId, planner.round);
              return {};
            }
            this.deps.log.warn("questions.json ungültig und kein gültiger Plan: Planungsfehler", { taskId: run.taskId, issues: file.issues.slice(0, 5) });
          } else {
            this.deps.log.warn("questions.json verworfen (Modus aus oder Rundengrenze erreicht) und kein gültiger Plan: Planungsfehler", { taskId: run.taskId });
          }
        }
        const { plan: planParts, kind: planKind, split: rawSplit, behaviorChange, outcome: planOutcome } = withoutKind(this.parsePlan(input.result?.plan, await this.repoPrefixes(tx, run.taskId)));
        let parsed = await this.checkEvidence(tx, run.taskId, planParts);
        let split: Split | undefined;
        if (rawSplit !== undefined) {
          // Zerlegung (Entscheidung 0040): nur mit Angebot (planning.split = suggest, Tracker kann es, kein Teil-Ticket, keine Varianten), sonst
          // wird ein normaler Plan verlangt (das Ergebnis wird abgelehnt, der Job läuft erneut).
          const asked = await tx.tasks.get(run.taskId);
          const asker = asked ? await tx.projects.get(asked.projectId) : undefined;
          const offer = asked && asker && !payload.data.planner ? await this.deps.splits?.claimFor(asked, asker) : undefined;
          if (!offer || offer.child) {
            this.deps.log.warn("split im Plan verworfen: keine Zerlegung angeboten (planning.split aus, Tracker ohne Fähigkeit, Teil-Ticket oder Varianten)", { taskId: run.taskId });
            throw new ApiError(400, "invalid_request", "result.plan.split: Zerlegung ist für diese Aufgabe nicht erlaubt; bitte einen normalen Plan schreiben");
          }
          const checked = validateSplit(rawSplit, offer.maxChildren);
          if (!checked.ok) throw new ApiError(400, "invalid_request", "result.plan.split ist ungültig", checked.issues);
          split = checked.split;
          const readable = planFromSplit(split);
          parsed = { ...parsed, summary: readable.summary, steps: readable.steps, files: readable.files, tests: [] };
        }
        if (input.result?.codeowners !== undefined) {
          const asked = await tx.tasks.get(run.taskId);
          // Vor dem Commit ablegen: Das Ereignis task.status (Plan-Kommentar) wird mit dem Commit ausgelöst und liest den Text.
          // Datei des Servers, nicht die Datenbank; `record` wirft nie.
          if (asked) await this.deps.owners?.record(asked.projectId, input.result.codeowners);
        }
        const planner = payload.data.planner;
        const variants = this.deps.planVariants;
        // Ticket-Typ nach dem Commit der Transaktion (nicht erst bei der Freigabe); Fehler dort werden nur geloggt.
        const kinds = this.deps.ticketKinds;
        const typeTask = kinds ? await tx.tasks.get(run.taskId) : undefined;
        const setType = async (proposal: { kind?: string; kindReason?: string } = planKind): Promise<void> => {
          if (kinds && typeTask) await kinds.afterPlan(typeTask, proposal);
        };
        if (planner && variants) {
          // Variantenmodus: Der Plan ist nur eine Variante; ob und wann ein Plan entsteht, entscheidet `PlanVariants` mit der letzten Variante.
          if (await variants.complete({ taskId: run.taskId, round: planner.round, number: planner.number, runId: run.id, plan: parsed, ...planKind, ...(behaviorChange === undefined ? {} : { behaviorChange }), ...(planOutcome === undefined ? {} : { outcome: planOutcome }) })) {
            after = async () => {
              // Der erste Vorschlag aller Varianten gilt (nicht nur der der letzten).
              await setType(await variants.firstKind(run.taskId));
              await variants.finishIfComplete(run.taskId);
            };
          }
          return {};
        }
        if (typeTask) after = () => setType();
        const planId = uuidv7();
        // Vor dem Commit ablegen (wie CODEOWNERS): Freigabe und Planprüfung lesen die Zerlegung; ein verwaister Eintrag schadet nicht.
        const splitTask = split ? await tx.tasks.get(run.taskId) : undefined;
        if (split && splitTask) await this.deps.splits?.record(run.taskId, splitTask.projectId, planId, split);
        const created = await tx.plans.insert({
          id: planId,
          taskId: run.taskId,
          ...parsed,
          author: { agent: run.agent },
        });
        await this.deps.quality?.recordPlanFlag(run.taskId, created.id, behaviorChange);
        // Eine Zerlegung ist nie eine Prüfaufgabe
        if (!split) await this.deps.planOutcomes?.record(run.taskId, created.id, planOutcome);
        const owner = await tx.tasks.get(run.taskId);
        const planReviews = this.deps.planReviews;
        if (owner && planReviews && planReviews.critics(owner.projectId) > 0) {
          // Mit Prüfern (Entscheidung 0029, Baustein C): Der Plan bleibt in `planning`, bis die Prüfer bewertet haben; erst dann
          // `plan-ready` (und ggf. die automatische Freigabe). Ein überarbeiteter Plan ersetzt den vorigen, der als überholt abgelehnt wird.
          const previous = (await tx.plans.list({ taskId: run.taskId })).filter((p) => p.id !== created.id).at(-1);
          if (previous && previous.approval === undefined && (await planReviews.revisionFor(run.taskId, previous.id)) !== undefined) {
            await tx.plans.update(previous.id, { approval: { by: "system", at: this.deps.now().toISOString(), decision: "rejected", comment: "überarbeitet nach der Planprüfung" } });
          }
          await planReviews.begin(run.taskId, created.id, { id: owner.projectId });
          return { planId: created.id };
        }
        await this.deps.clarifications?.planCreated(run.taskId);
        out.push({ type: "plan.ready", plan: created });
        // Eine Zerlegung gibt nie der Autopilot frei (sie legt Tickets an): wie bei der Planprüfung gilt die Stufe halbautomatisch.
        const task = split
          ? await this.deps.workflow.tryApply(tx, run.taskId, "plan-ready", out, undefined, "semi-auto")
          : await this.deps.workflow.apply(tx, run.taskId, "plan-ready", out);
        if (!task) throw new ApiError(409, "invalid_state", "plan-ready ist für diese Aufgabe nicht möglich");
        if (task.status === "queued") {
          // Autopilot: Es gibt keine menschliche Freigabe. Der Plan gilt trotzdem als freigegeben,
          // damit `retry` später direkt nach `queued` führt statt neu zu planen.
          await tx.plans.update(created.id, {
            approval: { by: "autopilot", at: this.deps.now().toISOString(), decision: "approved", comment: "automatisch (Autopilot)" },
          });
        }
        return { planId: created.id };
      }
      if (input.result?.push === undefined && input.result?.ciProposal !== undefined && input.result?.fixOutcome === undefined) {
        // Nur CI-Dateien geändert und zurückgehalten (Entscheidung 0045): Es gibt keinen PR, also keinen Weg nach Review/Merge. Endzustand ist
        // `failed` mit Hinweis; der Vorschlag steht am Ticket, ein Mensch entscheidet (CI-Änderung selbst einbringen oder neu anstoßen).
        await this.deps.workflow.apply(tx, run.taskId, "run-failed", out, "CI-Dateien zurückgehalten: Es blieb keine Änderung zum Einreichen übrig; der Vorschlag steht am Ticket.");
        built = { taskId: run.taskId, runId: run.id };
        return {};
      }
      if (input.result?.checkOutcome === true) {
        // Prüfaufgabe ohne Änderung: kein PR, kein Review. Laut Workflow `running → done` (Ereignis `merged`, mit eigenem Grund: es war kein
        // Merge; Benachrichtigungen unterscheiden daran). Abhängige Aufgaben werden wie bei jedem `done` freigegeben.
        await this.deps.workflow.apply(tx, run.taskId, "merged", out, CHECK_DONE_REASON);
        checked = { taskId: run.taskId, summary };
        return {};
      }
      await this.deps.workflow.apply(tx, run.taskId, "run-succeeded", out, summary);
      built = { taskId: run.taskId, runId: run.id };
      // Der PR ist offen: Der Commit soll vom Review-Agenten geprüft werden (nur mit `review.agent` ≠ `off`).
      const push = input.result?.push;
      const review = this.deps.review;
      if (review && pullRequest !== undefined && push) {
        // PR-Gruppe: jeder gepushte Kopf, der noch nicht geprüft ist, löst das gemeinsame Review aller Repos aus
        const commits = input.result?.pushes?.map((x) => x.commit) ?? [push.commit];
        after = async () => {
          for (const c of commits) await review.notePush(run.taskId, c);
        };
      }
      const outcome = input.result?.fixOutcome;
      const fix = payload.data.fix;
      const fixes = this.deps.fixes;
      if (outcome && (fix || outcome.kind === "branch-moved") && fixes) after = () => fixes.reportOutcome({ taskId: run.taskId, fix, outcome, summary, ...(input.result?.ciProposal ? { ciProposal: input.result.ciProposal } : {}) });
      // Konfliktlauf ohne Konfliktstellen: Erstattung (`fix.freeCleanMerges`); ein Fehler dabei ist nur eine Warnung
      if (input.result?.mergedClean === true && fix?.kind === "conflict" && push && fixes) {
        const before = after as (() => Promise<void>) | undefined;
        after = async () => {
          await before?.();
          await fixes.refundCleanMerge(run.taskId, fix).catch((error: unknown) => this.deps.log.warn("Erstattung des Konfliktlaufs fehlgeschlagen", { jobId, message: error instanceof Error ? error.message : String(error) }));
        };
      }
      return pullRequest === undefined ? {} : { pullRequest };
    });
    this.forgetJob(jobId);
    try {
      await (after as (() => Promise<void>) | undefined)?.();
    } catch (error) {
      this.deps.log.warn("Review-Agent: Folge nach dem Abschluss des Jobs fehlgeschlagen", { jobId, message: error instanceof Error ? error.message : String(error) });
    }
    // Prüfaufgabe ohne Änderung: Ergebnis als Kommentar ans Ticket (geschlossen wird es von der Statusabgleichung); Fehler dort ändern nichts
    const checkedNow = checked as { taskId: Id; summary: string | undefined } | undefined;
    if (checkedNow && this.deps.checkOutcome) {
      const read = this.deps.uow.read;
      const task = await read.tasks.get(checkedNow.taskId).catch(() => undefined);
      const project = task ? await read.projects.get(task.projectId).catch(() => undefined) : undefined;
      if (task && project) await this.deps.checkOutcome.report({ task, project, summary: checkedNow.summary }).catch(() => undefined);
    }
    // Vorschau je PR: Kommentar am Pull Request (nur wenn der Lauf Bilder hat); Fehler dort ändern nichts
    const done = built as { taskId: Id; runId: Id } | undefined;
    if (done && pullRequest !== undefined && this.deps.preview) {
      const read = this.deps.uow.read;
      const task = await read.tasks.get(done.taskId).catch(() => undefined);
      const project = task ? await read.projects.get(task.projectId).catch(() => undefined) : undefined;
      if (task && project) await this.deps.preview.comment(task, project, done.runId, pullRequest);
    }
    // CI-Dateien zurückgehalten (Entscheidung 0045): Meldung am Ticket, ohne PR mit dem Vorschlag; Fehler dort ändern nichts
    const held = input.result?.ciProposal;
    if (done && held && this.deps.ciHold) {
      const read = this.deps.uow.read;
      const task = await read.tasks.get(done.taskId).catch(() => undefined);
      const project = task ? await read.projects.get(task.projectId).catch(() => undefined) : undefined;
      const commit = input.result?.push?.commit ?? done.runId;
      // Nachbesserung ohne Push: Der Vorschlag steht als Kommentar im bestehenden PR (`Conflicts.reportOutcome`), am Ticket nur die Kurzmeldung
      const existing = pullRequest === undefined && input.result?.fixOutcome !== undefined && task
        ? latestPullRequest(await read.runs.list({ taskId: task.id }).catch(() => []))
        : undefined;
      if (task && project) await this.deps.ciHold.report({ task, project, commit, proposal: held, hasPullRequest: pullRequest !== undefined || existing !== undefined }).catch(() => undefined);
    }
    this.deps.agentSecrets?.release(jobId);
    return result;
  }

  /**
   * Bei build-Jobs: Push prüfen, Pull Request öffnen (oder den vorhandenen weiterbenutzen). Vorher wird gelesen, ob der Job
   * dem Aufrufer noch gehört, damit kein PR für einen Worker entsteht, dessen Sperre verloren ist. Plan-Jobs: nichts.
   */
  private async preparePullRequest(jobId: Id, input: { lockToken: string; result?: CompleteResult | undefined }): Promise<PullRequestRef | undefined> {
    const read = this.deps.uow.read;
    const job = await read.jobs.get(jobId);
    if (!job) throw notFound("Job", jobId);
    if (job.status !== "locked" || job.lockToken !== input.lockToken) throw lockLost(jobId);
    const payload = jobPayloadSchema.safeParse(job.payload);
    if (!payload.success || payload.data.phase !== "build") return undefined;
    const run = await read.runs.get(payload.data.runId);
    if (!run || run.status === "cancelled") return undefined; // die Transaktion meldet das Nötige
    // Gemergt oder geschlossen (Abgleich der PRs): kein neuer PR. Die Transaktion meldet 409, der Worker verwirft den Lauf.
    const current = await read.tasks.get(run.taskId);
    if (current && (current.status === "done" || current.status === "cancelled")) return undefined;

    const push = input.result?.push;
    const outcome = input.result?.fixOutcome;
    if (input.result?.mergedClean !== undefined && (payload.data.fix?.kind !== "conflict" || !push)) {
      throw new ApiError(400, "invalid_request", "result.mergedClean gibt es nur bei Konfliktläufen (fix.kind conflict) mit Push");
    }
    if (input.result?.planCheck !== undefined && payload.data.fix) {
      throw new ApiError(400, "invalid_request", "result.planCheck gibt es nicht bei Nachbesserungs-Jobs (fix)");
    }
    if (input.result?.checkOutcome === true && (outcome || input.result.ciProposal !== undefined)) {
      throw new ApiError(400, "invalid_request", "result.checkOutcome schließt result.fixOutcome und result.ciProposal aus");
    }
    if (outcome) {
      // Nachbesserung ohne Push: kein PR, keine Prüfung des Branches; gilt nur für Jobs mit `fix`. Verworfen (`branch-moved`) kann
      // auch ein Lauf sein, der auf dem Branch eines früheren PR arbeitet.
      const movedOnPr = outcome.kind === "branch-moved" && latestPullRequest(await read.runs.list({ taskId: run.taskId })) !== undefined;
      if (!payload.data.fix && !movedOnPr) throw new ApiError(400, "invalid_request", "result.fixOutcome gibt es nur bei Nachbesserungs-Jobs (fix)");
      if (push) throw new ApiError(400, "invalid_request", "result.push und result.fixOutcome schließen sich aus");
      return undefined;
    }
    // Nur CI-Dateien geändert und zurückgehalten (Entscheidung 0045): nichts zu pushen, kein PR; der Vorschlag geht ins Ticket.
    if (!push && input.result?.ciProposal !== undefined) return undefined;
    // Prüfaufgabe ohne Änderung: nur, wenn der Server den freigegebenen Plan selbst als Prüfung kennt und kein fix im Job steht
    if (input.result?.checkOutcome === true) {
      if (push || (input.result.pushes?.length ?? 0) > 0) throw new ApiError(400, "invalid_request", "result.checkOutcome und result.push schließen sich aus");
      if (payload.data.fix) throw new ApiError(400, "invalid_request", "result.checkOutcome gibt es nicht bei Nachbesserungs-Jobs (fix)");
      if (!(await this.isCheckPlan(run.taskId, await read.plans.list({ taskId: run.taskId })))) {
        throw new ApiError(400, "invalid_request", "result.checkOutcome: der freigegebene Plan ist keine Prüfaufgabe");
      }
      return undefined;
    }
    if (!push) throw new ApiError(400, "invalid_request", "result.push fehlt (bei build-Jobs erforderlich)");
    const task = await read.tasks.get(run.taskId);
    if (!task) throw notFound("Aufgabe", run.taskId);
    const expectedBranch = await this.branchOf(read, task, undefined);
    if (push.branch !== expectedBranch) {
      throw new ApiError(400, "invalid_request", `result.push.branch muss ${expectedBranch} sein`);
    }
    // Eine Reparatur ohne Änderung am Branch ist ein Fehlschlag, kein Erfolg: sonst gäbe es eine Endlosschleife aus Neuabfragen.
    const fix = payload.data.fix;
    const pushedCommit = fix?.repoId === undefined ? push.commit : input.result?.pushes?.find((x) => x.repoId === fix.repoId)?.commit;
    if (fix?.kind === "ci" && pushedCommit === fix.headSha) {
      throw new ApiError(400, "no_changes", "Die Reparatur hat den Branch nicht verändert (der Kopf-Commit ist derselbe wie bei der roten CI)");
    }
    const project = await read.projects.get(task.projectId);
    if (!project) throw notFound("Projekt", task.projectId);
    const plans = await read.plans.list({ taskId: task.id });
    const plan = [...plans].reverse().find((p) => p.approval?.decision === "approved") ?? plans.at(-1);
    const previous = latestPullRequest(await read.runs.list({ taskId: task.id }));
    const repair = fix ? { kind: fix.kind, attempt: fix.attempt, ...(fix.kind === "feedback" ? { refs: fix.refs } : {}), ...(fix.kind === "review-agent" ? { round: fix.round, rounds: fix.rounds } : {}) } : undefined;
    // Plan-Abgleich: entschärft und gekürzt, der Text des Plans steht neben der Kennung
    const planCheck = input.result?.planCheck && !fix ? planCheckView(input.result.planCheck, plan) : undefined;
    // Mehrere Repos (Entscheidung 0039, Baustein B): ein PR je gepushtem Repo, in `pr-groups.json` zur Gruppe verbunden
    const pushes = input.result?.pushes;
    if (pushes !== undefined && pushes.length > 0 && this.deps.pullRequests.openGroupFor && this.deps.repos) {
      const repos = await this.deps.repos.claimRepos(project).catch(() => []);
      const ids = new Set<string>();
      for (const p of pushes) {
        if (p.branch !== expectedBranch) throw new ApiError(400, "invalid_request", `result.pushes.branch muss ${expectedBranch} sein (${p.repoId})`);
        if (!repos.some((r) => r.id === p.repoId)) throw new ApiError(400, "invalid_request", `result.pushes: unbekanntes Repo ${p.repoId}`);
        if (ids.has(p.repoId)) throw new ApiError(400, "invalid_request", `result.pushes: Repo ${p.repoId} doppelt`);
        ids.add(p.repoId);
      }
      const group = await this.deps.pullRequests.openGroupFor({
        project,
        task,
        plan,
        previous,
        pushes,
        repos,
        summary: input.result?.summary,
        ...(planCheck ? { planCheck } : {}),
        ...(repair ? { repair } : {}),
      });
      await this.notePlanCheck(task.id, pushes.map((x) => x.commit), planCheck);
      return group;
    }
    const opened = await this.deps.pullRequests.openFor({
      project,
      task,
      plan,
      previous,
      push,
      files: input.result?.files ?? [],
      warnings: input.result?.warnings ?? [],
      summary: input.result?.summary,
      ...(input.result?.ciProposal ? { ciProposal: input.result.ciProposal } : {}),
      ...(planCheck ? { planCheck } : {}),
      ...(repair ? { repair } : {}),
    });
    await this.notePlanCheck(task.id, [push.commit], planCheck);
    return opened;
  }

  /** Plan-Abgleich je Kopf-Commit für den späteren review-Job festhalten (best effort, vor dem Vormerken des Reviews) */
  private async notePlanCheck(taskId: Id, commits: readonly string[], view: PlanCheckView | undefined): Promise<void> {
    if (!view) return;
    await this.deps.review?.notePlanCheck?.(taskId, commits, view).catch((error: unknown) => this.deps.log.warn("review-agent.json: Plan-Abgleich konnte nicht festgehalten werden", { message: error instanceof Error ? error.message : String(error) }));
  }

  /** Repo-IDs bei Projekten mit weiteren Repos (Entscheidung 0039); leer bei einem Repo */
  private async repoPrefixes(tx: StorageProvider, taskId: Id): Promise<string[]> {
    if (!this.deps.repos) return [];
    const task = await tx.tasks.get(taskId);
    const project = task ? await tx.projects.get(task.projectId) : undefined;
    if (!project) return [];
    return (await this.deps.repos.claimRepos(project).catch(() => [])).map((r) => r.id);
  }

  private parsePlan(plan: unknown, prefixes: readonly string[] = []): z.infer<typeof planResultSchema> {
    const parsed = planResultSchema.safeParse(plan);
    if (!parsed.success) {
      throw new ApiError(
        400,
        "invalid_request",
        "result.plan fehlt oder ist ungültig (bei plan-Jobs erforderlich)",
        parsed.error.issues.map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`),
      );
    }
    const prefixProblems = checkFilePrefixes(parsed.data.files, prefixes);
    if (prefixProblems.length > 0) throw new ApiError(400, "invalid_request", "result.plan: files brauchen bei Projekten mit mehreren Repos den Präfix <repo-id>:", prefixProblems);
    return parsed.data;
  }

  /**
   * Meldet einen fehlgeschlagenen Versuch. Solange `attempts < maxAttempts`: Job mit `retryAfter` neu einreihen.
   * Danach endgültig (`fail()` ohne `retryAfter`) und `run-failed` bzw. `step-failed` an der Aufgabe.
   * Die Versuche zählt der Job selbst (`attempts`), auch nach einem Neustart des Servers.
   */
  async fail(
    jobId: Id,
    input: { lockToken: string; error: string; retry?: boolean },
  ): Promise<{ retry: boolean; attempts: number; retryAfter?: string }> {
    const { maxAttempts, retryDelayMs } = this.deps.config;
    const defer: Defer = [];
    const result = await this.deps.uow.run(async (tx, out) => {
      defer.length = 0;
      const job = await tx.jobs.get(jobId);
      if (!job) throw notFound("Job", jobId);
      const attempts = job.attempts;
      const payload = jobPayloadSchema.safeParse(job.payload);
      if (!payload.success) {
        await tx.jobs.fail(jobId, input.lockToken, input.error);
        this.deps.log.warn("Job mit ungültiger Nutzlast fehlgeschlagen; Lauf und Aufgabe bleiben unverändert", { jobId });
        return { retry: false, attempts };
      }
      const run = await tx.runs.get(payload.data.runId);
      if (!run) throw notFound("Lauf", payload.data.runId);
      // `retry: false` (Worker): Ein neuer Versuch würde dieselben Prüfrunden wiederholen; der Job endet sofort.
      if (attempts < maxAttempts && input.retry !== false) {
        const retryAfter = new Date(this.deps.now().getTime() + retryDelayMs).toISOString();
        await tx.jobs.fail(jobId, input.lockToken, input.error, retryAfter);
        if (!FINISHED.has(run.status)) await tx.runs.update(run.id, { status: "queued", summary: input.error });
        return { retry: true, attempts, retryAfter };
      }
      await this.finalFailure(tx, out, { jobId, token: input.lockToken, run, taskId: run.taskId, error: input.error }, defer, payload.data.planReview, payload.data.learner ? { job: payload.data.learner, projectId: payload.data.projectId } : undefined, payload.data.answerer, payload.data.planner, payload.data.automation ? { projectId: payload.data.projectId, automationId: payload.data.automation.automationId } : undefined, payload.data.review?.headSha);
      return { retry: false, attempts };
    });
    await this.runDeferred(defer);
    this.forgetJob(jobId);
    this.deps.agentSecrets?.release(jobId);
    return result;
  }

  private async finalFailure(
    tx: StorageProvider,
    out: EventQueue,
    f: { jobId: Id; token: string; run: Run; taskId: Id; error: string },
    defer: Defer,
    planReview?: { planId: Id; variant?: number; critic: number; round: number },
    learner?: { job: LearnerJob; projectId: Id },
    answerer?: { round: number; agent: number },
    planner?: { number: number; of: number; round: number },
    automation?: { projectId: Id; automationId: Id },
    reviewHead?: string,
  ): Promise<void> {
    await tx.jobs.fail(f.jobId, f.token, f.error);
    if (!FINISHED.has(f.run.status)) {
      await tx.runs.update(f.run.id, { status: "failed", finishedAt: this.deps.now().toISOString(), summary: f.error });
    }
    // Eine gescheiterte Automatisierung ändert die System-Aufgabe nie; der Auslöser bleibt stehen und wird zeitbasiert wiederholt.
    if (automation) {
      const automations = this.deps.automations;
      if (automations) defer.push(() => automations.failed(automation.projectId, automation.automationId, f.error));
      return;
    }
    // Ein gescheiterter Analyse-Lauf ändert die System-Aufgabe nie; der Wunsch ist erledigt (ein Mensch startet neu).
    if (f.run.phase === "analyze") {
      const analyzer = this.deps.analyzer;
      const failedTask = await tx.tasks.get(f.taskId);
      if (analyzer && failedTask) defer.push(() => analyzer.failed(failedTask.projectId));
      return;
    }
    // Ein gescheiterter Lernlauf ändert die System-Aufgabe nie; der Lernlauf-Planer wartet das Intervall ab bzw. verwirft den Vorschlag nach zwei Fehlern.
    if (learner) {
      const learning = this.deps.learning;
      if (learning) defer.push(() => learning.failed(learner.projectId, learner.job.kind));
      return;
    }
    // Ein gescheiterter Beantworter ändert die Aufgabe nicht: Die Klärung fällt auf den Menschen zurück (Modus auto).
    if (answerer) {
      const clarifications = this.deps.clarifications;
      if (clarifications) defer.push(() => clarifications.answererFailed({ taskId: f.taskId, round: answerer.round, agent: answerer.agent, error: f.error }));
      return;
    }
    // Ein gescheiterter Review ändert die Aufgabe nicht: Sie bleibt `in-review`, der Mensch prüft den PR wie sonst.
    if (f.run.phase === "review") {
      // Delta-Review (`review.deltaAfterMerge`): Scheitert der Job, gilt der Kopf als ungeprüft; dann läuft ein volles Review.
      const reviewer = this.deps.review;
      if (reviewer?.deltaFailed && reviewHead !== undefined) defer.push(() => reviewer.deltaFailed?.(f.taskId, reviewHead) ?? Promise.resolve());
      return;
    }
    // Ein gescheiterter Prüfer zählt als nicht bestanden (Hinweis), die Aufgabe bleibt `planning`: Die Planprüfung entscheidet, nie eine Endlosschleife.
    if (f.run.phase === "plan-review") {
      const planReviews = this.deps.planReviews;
      if (planReviews && planReview) defer.push(() => planReviews.failed({ taskId: f.taskId, planId: planReview.planId, round: planReview.round, ...(planReview.variant === undefined ? {} : { variant: planReview.variant }), critic: planReview.critic, runId: f.run.id, error: f.error }));
      return;
    }
    // Mehrere Planer: Ein gescheiterter Lauf zählt als fehlende Variante; erst wenn keine bleibt, gilt der Planungsfehler wie bisher.
    const variants = this.deps.planVariants;
    if (f.run.phase === "plan" && planner && variants) {
      defer.push(async () => {
        if (await variants.planFailed({ taskId: f.taskId, round: planner.round, number: planner.number })) await variants.finishIfComplete(f.taskId);
      });
      return;
    }
    const event = f.run.phase === "plan" ? "step-failed" : "run-failed";
    await this.deps.workflow.tryApply(tx, f.taskId, event, out, f.error);
  }

  // ---- Abbruch -----------------------------------------------------------

  /**
   * Bricht alle laufenden Läufe einer Aufgabe ab. Ist der zugehörige Job bekannt (Zwischenspeicher),
   * wird er sofort geschlossen; sonst läuft seine Sperre aus und er wird bei der nächsten Vergabe verworfen.
   * Gibt eine Funktion zurück, die nach dem Commit den Zwischenspeicher bereinigt.
   */
  async cancelRuns(tx: StorageProvider, taskId: Id): Promise<() => void> {
    const cancelled: Id[] = [];
    for (const run of await tx.runs.list({ taskId })) {
      if (!IN_PROGRESS.has(run.status)) continue;
      await tx.runs.update(run.id, {
        status: "cancelled",
        finishedAt: this.deps.now().toISOString(),
        summary: "Aufgabe abgebrochen",
      });
      cancelled.push(run.id);
      const jobId = this.jobByRun.get(run.id);
      const job = jobId === undefined ? undefined : await tx.jobs.get(jobId);
      if (job?.status === "locked" && job.lockToken !== undefined) await tx.jobs.complete(job.id, job.lockToken);
    }
    return () => {
      for (const id of cancelled) this.jobByRun.delete(id);
      // Die Aufgabe ist abgebrochen: Eine laufende Planprüfung ist erledigt.
      if (cancelled.length > 0) {
        void this.deps.planReviews?.drop(taskId).catch((error: unknown) => this.deps.log.warn("plan-review.json: Zustand konnte nicht entfernt werden", { taskId, message: error instanceof Error ? error.message : String(error) }));
        void this.deps.planVariants?.drop(taskId).catch((error: unknown) => this.deps.log.warn("plan-variants.json: Zustand konnte nicht entfernt werden", { taskId, message: error instanceof Error ? error.message : String(error) }));
      }
    };
  }

  /**
   * Die Aufgabe hat `in-review` verlassen (Hook von `TaskWorkflow`, läuft in dessen Transaktion): offene Läufe der Phase
   * `review` werden abgebrochen und ihre Jobs geschlossen, soweit sie bekannt sind (sonst läuft die Sperre ab, `handleClaimed`
   * verwirft den Job). Der Worker erfährt es über `cancel: true` bei Herzschlag und Ereignissen.
   */
  async cancelReviewRuns(tx: StorageProvider, taskId: Id): Promise<void> {
    for (const run of await tx.runs.list({ taskId })) {
      if (run.phase !== "review" || !IN_PROGRESS.has(run.status)) continue;
      await tx.runs.update(run.id, { status: "cancelled", finishedAt: this.deps.now().toISOString(), summary: "Aufgabe nicht mehr in Prüfung" });
      const jobId = this.jobByRun.get(run.id);
      const job = jobId === undefined ? undefined : await tx.jobs.get(jobId);
      if (job?.status === "locked" && job.lockToken !== undefined) await tx.jobs.complete(job.id, job.lockToken);
    }
  }

  private forgetJob(jobId: Id): void {
    for (const [runId, id] of this.jobByRun) if (id === jobId) this.jobByRun.delete(runId);
  }
}
