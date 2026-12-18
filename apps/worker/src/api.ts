import type { SkillDownload } from "./skills.js";
import type { RepoInfo } from "./workspace-repos.js";
import type { DiskReport } from "./disk.js";
import type { HostReport } from "./host-stats.js";
import type { SweepStats } from "./janitor.js";
import type { NetCheckResult } from "./net-check.js";
import type { LearningChanges } from "./learnings.js";
import type { McpClaimInfo, ResolvedMcpServer } from "./mcp-run.js";
import type { AgentEvent, Job, Plan, Project, Run, Task } from "@quine/plugin-sdk";

/** Antwort `POST /worker/claim`: der Job samt Lauf, Aufgabe, Projekt und allen Plänen der Aufgabe. */
/** Reparatur einer roten CI (Entscheidung 0022): Kopf-Commit des PR und Log-Auszüge der fehlgeschlagenen Läufe (vom Server entschärft). */
export interface CiFixInfo {
  /** Fehlt bei älteren Servern; dann gilt `ci` */
  kind?: "ci";
  /** Repo der PR-Gruppe, zu dem die Nachbesserung gehört (Mehr-Repo-Projekte, Entscheidung 0039); fehlt bei einem Repo */
  repoId?: string;
  attempt: number;
  headSha: string;
  failures: { name: string; url?: string; log: string }[];
  /** Offene wichtige Befunde des Reviews (`fix.reviewFirst`): Zusatzauftrag, vom Server entschärft; fehlt bei älteren Servern */
  reviewFindings?: string;
}

/** Merge-Konflikt des PR mit dem Ziel-Branch (Entscheidung 0027, Baustein A): `base` ist der Name des Ziel-Branches. */
export interface ConflictFixInfo {
  kind: "conflict";
  /** Repo der PR-Gruppe, zu dem die Nachbesserung gehört (Mehr-Repo-Projekte, Entscheidung 0039); fehlt bei einem Repo */
  repoId?: string;
  attempt: number;
  headSha: string;
  base: string;
}

/** Aufträge per `/quine`-Kommentar im PR (Entscheidung 0027, Baustein B): `text` ist der gesammelte Auftragstext (vom Server entschärft), `refs` Autor und Auszug je Kommentar */
export interface FeedbackFixInfo {
  kind: "feedback";
  /** Repo der PR-Gruppe, zu dem die Nachbesserung gehört (Mehr-Repo-Projekte, Entscheidung 0039); fehlt bei einem Repo */
  repoId?: string;
  attempt: number;
  headSha: string;
  text: string;
  refs: { author: string; excerpt: string }[];
}

/** Wichtige Befunde des Review-Agenten (Entscheidung 0027, Baustein C): `text` sind die Befunde (vom Server entschärft), `round` von `rounds` */
export interface ReviewAgentFixInfo {
  kind: "review-agent";
  /** Repo der PR-Gruppe, zu dem die Nachbesserung gehört (Mehr-Repo-Projekte, Entscheidung 0039); fehlt bei einem Repo */
  repoId?: string;
  attempt: number;
  headSha: string;
  text: string;
  round: number;
  rounds: number;
}

/** Nachbesserung auf dem PR-Branch (Entscheidung 0027): `kind` = `ci` (fehlt bei älteren Servern), `conflict`, `feedback` oder `review-agent` */
export type FixInfo = CiFixInfo | ConflictFixInfo | FeedbackFixInfo | ReviewAgentFixInfo;

/** Ergebnis einer Nachbesserung ohne Push (Entscheidung 0027): nichts zu tun, nicht gelöst (nur Pfade), über dem Plan oder verworfen, weil sich der PR-Branch während des Laufs bewegt hat */
export type FixOutcome = { kind: "up-to-date" } | { kind: "unresolved"; files: string[]; reason: string } | { kind: "needs-plan"; text: string } | { kind: "branch-moved" };

/** Wirksame Einstellungen `decisions.*` des Projekts (Entscheidung 0021, Baustein B) */
export interface DecisionsSettings {
  record: boolean;
  path: string;
}

/** Ein Befund des Review-Agenten */
export interface ReviewFinding {
  severity: "important" | "minor";
  file: string;
  line?: number;
  reason: string;
  /** Einordnung (`review.changes = auto`): innerhalb des freigegebenen Plans oder darüber hinaus; fehlt = darüber hinaus */
  scope?: "plan" | "beyond";
  /** Folgerunde (`review.followUpScope = fix`): Kennzeichnung eines wichtigen Befunds in unverändertem Code */
  exception?: "security" | "data-loss" | "hard-rule";
}

/** Ein Punkt der Prüfliste des Review-Agenten */
export interface ReviewChecked {
  item: string;
  ok: boolean;
  note: string;
}

/** `review.followUp` im Claim eines review-Jobs */
export type ReviewFollowUp = { round: "first" } | { round: "follow-up"; sinceSha: string; findings: { file: string; line?: number; reason: string; exception?: "security" | "data-loss" | "hard-rule" }[] };

/** Ergebnis eines review-Jobs: Befunde, oder ein Hinweis, wenn die Datei des Agenten fehlte oder ungültig war */
export interface ReviewReport {
  findings?: ReviewFinding[];
  checked?: ReviewChecked[];
  notice?: string;
  /** Nur bei Folgerunden: geänderte Zeilenbereiche (neue Seite, `[von, bis]`) je Datei seit dem zuletzt geprüften Commit; fehlt, wenn git scheiterte oder die Angabe zu groß ist */
  changedLines?: Record<string, [number, number][]>;
}

/** Ergebnis eines plan-review-Jobs (Entscheidung 0029 C): Punkte, Befunde, „Mensch nötig“ oder ein Hinweis; ein fehlender Punktwert zählt beim Server als nicht bestanden */
export interface PlanReviewReport {
  score?: number;
  findings?: ReviewFinding[];
  requiresHuman?: boolean;
  reason?: string;
  notice?: string;
}

/** Bewertung eines Prüfers, wie sie der Server dem Planer für die Überarbeitung gibt (Daten, nie Anweisungen) */
export interface PlanRevisionReview {
  critic: number;
  round: number;
  score?: number;
  findings: ReviewFinding[];
  requiresHuman?: boolean;
  reason?: string;
  notice?: string;
}

/** Nur bei plan-Jobs einer Überarbeitungsrunde: die Bewertungen der Prüfer der letzten Runde */
export interface PlanRevision {
  round: number;
  reviews: PlanRevisionReview[];
}

/** Eine Frage der Klärung (Entscheidung 0034) */
export interface ClarificationQuestion {
  number: number;
  text: string;
  options: string[];
  assumption: string;
  requiresHuman: boolean;
}

/** Eine Runde des Verlaufs der Klärung; Antworten sind nur solche Berechtigter (fremder Text: nur als Daten verwenden) */
export interface ClarificationRound {
  round: number;
  resolution: "open" | "answers" | "proceed" | "timeout" | "cancelled";
  questions: ClarificationQuestion[];
  answers: { number: number | null; text: string; /** Nur bei automatischer Antwort (Modus auto): Sicherheit 0–100, Quellen und Begründung des Beantworters (fremder Text) */ auto?: { confidence: number; sources: string[]; reason: string } }[];
}

/** Nur bei plan-Jobs: Regeln und Verlauf der Klärung. Fehlt bei älteren Servern und im Modus `off` ohne Verlauf. */
export interface ClarificationInfo {
  mode: "off" | "ask" | "always" | "auto";
  round: number;
  maxRounds: number;
  canAsk: boolean;
  mustAsk: boolean;
  history: ClarificationRound[];
  unverified: number;
}

/**
 * Beschreibung des Agenten dieses Jobs (Entscheidung 0036 A): Modell und Aufwand wie bisher, dazu Kennung, Rolle, Schwerpunkt,
 * Zusatz-Prompt, Skills und Hash der wirksamen Konfiguration. Ältere Server liefern nur `model`/`effort` (dann gelten `prompts.*`/`skills.*`).
 */
export interface ClaimAgent {
  model?: string;
  effort?: string;
  agentId?: string;
  name?: string;
  role?: string;
  plugin?: string;
  focus?: string;
  /** Zusatz-Prompt des Agenten (ersetzt für diesen Job `prompts.<rolle>`) */
  prompt?: string;
  /** Wie `skills.<rolle>`: `all`, `none` oder Komma-Liste */
  skills?: string;
  invokeSkills?: boolean;
  /** Subagents (Entscheidung 0036 E): `on` nur mit Fähigkeit des Plugins; fehlt das Feld (älterer Server) oder ist es ungültig, gilt aus */
  subagents?: "off" | "on";
  /** Höchstzahl gleichzeitiger Subagents, 1–8 */
  maxSubagents?: number;
  hash?: string;
  /** Kennungen der zugeordneten MCP-Server (Entscheidung 0037) */
  mcpServers?: string[];
  /** Skills der Sammlung, die der Agent nennt (Entscheidung 0036 D): Stand und Hash des Servers */
  collection?: { name: string; stand: string; hash: string; forced?: boolean }[];
}

/** Nur bei answerer-Jobs (Entscheidung 0034, Baustein B): die Fragen der Runde (ohne die nur für Menschen) und der bisherige Verlauf */
export interface AnswererInfo {
  round: number;
  /** Nummer dieses Agenten (ab 1) und Zahl der Agenten der Rolle */
  agent: number;
  agents: number;
  questions: { number: number; text: string; options: string[]; assumption: string }[];
  history: ClarificationRound[];
}

/** Ein vom Server ausgegebener Wert der Agent-Zugangsdaten (Entscheidung 0048); Spiegel von `AgentSecretGrant` des Servers. Der Wert steht nur hier, nie loggen. */
export interface AgentSecretGrant {
  name: string;
  value: string;
  version: number;
  scope: "project" | "global";
  rotating: boolean;
}

/** Name und Grund eines nicht ausgegebenen Werts (nie ein Wert) */
export interface AgentSecretSkipped {
  name: string;
  reason: "transport" | "busy" | "vault";
}

/** Antwort `POST /worker/jobs/:id/agent-secret`: übernommen oder mit Grund nicht übernommen */
export interface AgentSecretReturnReply {
  applied: boolean;
  version?: number;
  reason?: string;
}

export interface ClaimResponse {
  job: Job;
  run: Run;
  task: Task;
  project: Project;
  plans: Plan[];
  /** Branch der Aufgabe (`scm.branchTemplate`); ältere Server liefern es nicht (dann `quine/<task-id>`) */
  branch?: string;
  /** Nur bei build-Jobs: der Server hat noch keinen Stand von main für die Scorecard; der Worker misst zusätzlich die Merge-Basis. Ältere Server liefern es nicht. */
  baselineNeeded?: boolean;
  /** Nur bei build-Jobs, die die rote CI des PR beheben sollen */
  fix?: FixInfo;
  /** Nur bei build-Jobs ohne `fix`, wenn der freigegebene Plan eine Prüfaufgabe ist; ältere Server liefern es nicht (dann: „keine Dateien geändert“ bleibt ein Fehlschlag) */
  planOutcome?: "check";
  /** Optional: ältere Server liefern es nicht (dann wie `record: false`) */
  decisions?: DecisionsSettings;
  /** Optional: Modell und Aufwand der Rolle dieses Jobs laut Server (Projekt vor global); ältere Server liefern es nicht, ein leerer Wert fehlt */
  agentOptions?: ClaimAgent;
  /** Zugeordnete, aktive MCP-Server dieses Laufs (Entscheidung 0037): nur Namen, Art, Hosts; die Werte gibt `mcpServers()` einmal ab. Ältere Server liefern es nicht. */
  mcp?: McpClaimInfo[];
  /** Nur bei Projekten mit weiteren Repos (Entscheidung 0039): Haupt-Repo (`main`) zuerst; Befehle roh (leer = Wert des Projekts). Ältere Server liefern es nicht. */
  repos?: RepoInfo[];
  /** Nur bei review-Jobs (Entscheidung 0022, Baustein C): der zu prüfende Commit und der Basis-Branch des Pull Requests */
  review?: { headSha: string; base: string; /** Delta-Review nach Merge von main (`review.deltaAfterMerge`): der zuletzt geprüfte Kopf und die geänderten Stellen (Patch je Datei, fremder Text) */ delta?: { base: string; changes: { file: string; patch: string }[] }; /** PR-Gruppe (Entscheidung 0039): Kopf und Basis je Repo; das Review sieht alle Diffs */ members?: { repoId: string; headSha: string; base: string }[]; /** Vorschau des Builds: Routen, Zahl der Nachher-Bilder, ob der Reviewer sie sehen kann (Fähigkeit images) */ preview?: { routes: string[]; images: number; imagesAllowed: boolean }; /** CI-Ergebnis des Kopfs (Jobs mit Status/Ergebnis); ältere Server liefern es nicht */ ci?: { runs: { name: string; status: string; conclusion?: string }[]; notFinished?: boolean }; /** Plan-Abgleich des Builds (`build.planCheck`), vom Server entschärft und gekürzt; fehlt ohne Liste und bei älteren Servern */ planCheck?: { items: { item: string; text: string; status: "done" | "skipped"; where?: string[]; reason?: string }[]; gaps: string[] }; /** Nur bei `review.followUpScope = fix`: erste Runde oder Folgerunde mit zuletzt geprüftem Commit und den wichtigen Befunden der Vorrunde (fremder Text, vom Server entschärft); fehlt bei `full` und bei älteren Servern */ followUp?: ReviewFollowUp };
  /** Nur bei plan-review-Jobs (Entscheidung 0029 C): der zu bewertende Plan, die Nummer des Prüfers (1..critics) und die Runde */
  planReview?: { planId: string; critic: number; critics: number; round: number; /** Text der Zerlegung, wenn der Plan eine Zerlegung in Teil-Tickets ist (Entscheidung 0040) */ splitText?: string; /** Der Plan ist als Prüfaufgabe gekennzeichnet; fehlt bei älteren Servern */ check?: true; /** Mehrere Planer als Varianten (Entscheidung 0036 C): Nummer der bewerteten Variante (ab 1) und Zahl der Varianten; der Plan ist der letzte in `plans` */ variant?: number; variants?: number };
  /** Nur bei plan-Jobs im Variantenmodus (Entscheidung 0036 C): dieser Planer ist einer von `of` Planern, die unabhängig je einen Plan schreiben */
  planner?: { number: number; of: number };
  /** Nur bei plan-Jobs einer Überarbeitungsrunde (Entscheidung 0029 C) */
  revision?: PlanRevision;
  /** Nur bei plan-Jobs (Entscheidung 0034): Verlauf und Regeln der Klärung */
  clarification?: ClarificationInfo;
  /** Nur bei plan-Jobs mit `planning.split = suggest` (Entscheidung 0040): Angebot zur Zerlegung; fehlt bei älteren Servern und sonst */
  split?: { maxChildren: number; child: boolean; epic: boolean };
  /** Nur bei plan-Jobs mit `evidence.planner` (Entscheidung 0043, Baustein B): gekürzte, geschwärzte Nachweise als Daten für den Prompt; fehlt bei älteren Servern und sonst */
  evidence?: { id: string; kind: string; claim: string; confidence: number; coverage: string; limits: string }[];
  /** Wirksames `learning.mode` des Projekts (Entscheidung 0033); fehlt bei älteren Servern (dann wie `off`) */
  learning?: { mode: "off" | "suggest" | "use-only" };
  /** Wirksames `owners.mode` des Projekts (Zuständigkeit aus CODEOWNERS); fehlt bei älteren Servern (dann wie `off`: CODEOWNERS wird nicht gelesen und nichts gemeldet) */
  owners?: { mode: "off" | "info" | "route" };
  /** Nur mit eingeschaltetem `agentSecrets.enabled`, Fähigkeit `agent-secrets` und sicherem Transport (Entscheidung 0048): Zugangsdaten des Agenten dieses Jobs aus dem Tresor; nur im Speicher halten, nie loggen. Ältere Server liefern es nicht. */
  agentSecrets?: AgentSecretGrant[];
  /** Namen (nie Werte), die nicht ausgegeben wurden (Transport, belegt, Tresorfehler); der Worker nimmt dann `.env` */
  agentSecretsSkipped?: AgentSecretSkipped[];
  /** Wirksames `ci.allowChanges` des Projekts (Entscheidung 0045); fehlt bei älteren Servern (dann wie `off`: CI-Dateien werden zurückgehalten, fail closed) */
  ci?: { allowChanges: "off" | "on" };
  /** Nur bei build-Jobs ohne `fix` mit `build.planCheck` = on: Der Worker gleicht den Plan vor dem Push ab und meldet `result.planCheck`; ältere Server liefern es nicht (dann kein Abgleich, kein Ergebnisfeld) */
  planCheck?: { enabled: true };
  /** Der Server nimmt `mergedClean` im Ergebnis an; fehlt bei älteren Servern (dann sendet der Worker das Feld nicht, sie lehnen unbekannte Felder ab) */
  acceptsMergedClean?: boolean;
  /** Nur bei Jobs der Art `learner` (Entscheidung 0033): Rohdaten zum Verdichten (`analyze`) oder der Vorschlag für den PR (`propose`) */
  learner?: LearnerInfo;
  /** Nur bei Jobs der Art `answerer` (Entscheidung 0034, Baustein B): Fragen der Runde und Verlauf; die Antworten gehören in `answers.json` */
  answerer?: AnswererInfo;
  /** Nur bei Jobs der Art `analyze` (Entscheidung 0043, Baustein C): Modus (nur `clean-room`), Obergrenze der Vorschläge und der MCP-Server des Analyzer-Plugins; keine Zugangsdaten */
  analyzer?: AnalyzerInfo;
  /** Nur bei Jobs der Art `automation` (Entscheidung 0047, Baustein A): Name, Befehl, Zeitlimit, Auslöser und Stand (main); keine Zugangsdaten */
  automation?: AutomationInfo;
}

export interface AutomationInfo {
  automationId: string;
  name: string;
  type: string;
  trigger: "schedule" | "after-merge" | "manual";
  command: string;
  timeoutMinutes: number;
  ref: "main";
}

export interface AnalyzerInfo {
  mode: "clean-room";
  maxProposals: number;
  mcpServer: { command: string; args?: string[] };
}

/** Ein entschärftes Ereignis des Servers (Entscheidung 0033) */
export interface LearningEventInfo {
  id: string;
  source: string;
  at: string;
  ref?: string;
  text: string;
}

/** Wirkung einer Regel laut Server: Treffer derselben Art vor und nach „seit“ und Alter in Tagen */
export interface LearningImpactInfo {
  id: string;
  ageDays: number;
  before: number;
  after: number;
}

/** Eine aktive Regel aus `.quine/learnings.md` des Standard-Branches, wie der Worker sie dem Server meldet */
export interface ActiveRuleInfo {
  id: string;
  since: string;
  evidence: string[];
  roles: string[];
}

export type LearnerInfo =
  | { kind: "analyze"; events: LearningEventInfo[]; /** Wirkung der bekannten Regeln (Baustein B); fehlt bei älteren Servern */ impact?: LearningImpactInfo[] }
  | { kind: "propose"; branch: string; changes: LearningChanges };

export interface ClaimResult {
  claim: ClaimResponse;
  /** Zeit des Servers laut `Date`-Header (Sekundengenau), falls vorhanden */
  serverTime: number | undefined;
  /** Zeit auf diesem Rechner beim Eintreffen der Antwort */
  receivedAt: number;
}

/** Ergebnis eines Jobs (`POST /worker/jobs/:id/complete`): bei plan der Plan, bei build der gepushte Branch. */
/** Push eines Repos bei Projekten mit mehreren Repos (Entscheidung 0039, Baustein B) */
export interface RepoPush {
  repoId: string;
  branch: string;
  commit: string;
  files: string[];
  warnings: string[];
}

export interface CompleteResult {
  plan?: unknown;
  /** Text von CODEOWNERS aus dem Standard-Branch (leer: keine verwertbare Datei); nur bei plan-Jobs und nur, wenn der Claim `owners.mode` ≠ off nannte, sonst fehlt das Feld (ältere Server lehnen unbekannte Felder ab) */
  codeowners?: string;
  /** Inhalt von `questions.json` (Entscheidung 0034): nur statt eines gültigen Plans und nur, wenn der Server fragen erlaubt hat */
  questions?: unknown;
  /** Inhalt von `analysis.json` eines analyze-Jobs (Entscheidung 0043, Baustein C): roh, der Server prüft, entschärft und schwärzt ihn */
  analysis?: unknown;
  /** Rohe Meldung eines automation-Jobs (Entscheidung 0047, Baustein A): Ausgabe, Exit-Code, Dauer, Hinweise; der Server wertet aus, der Worker nie */
  automation?: { output: string; exitCode: number | null; durationMs: number; hints: ("timeout" | "network")[]; truncated: boolean };
  /** Inhalt von `answers.json` eines answerer-Jobs (Entscheidung 0034, Baustein B): roh, der Server prüft und entschärft ihn */
  answers?: unknown;
  summary?: string;
  push?: { branch: string; commit: string };
  /** Pushes je geändertem Repo (nur bei Projekten mit mehreren Repos); `push` bleibt der des Haupt-Repos bzw. des ersten geänderten */
  pushes?: RepoPush[];
  /** Prüfaufgabe ohne Änderung (nur wenn der Claim `planOutcome: "check"` nannte): der Build hat keine Dateien geändert; schließt `push` aus */
  checkOutcome?: true;
  /** Nachbesserung ohne Push; schließt `push` aus */
  fixOutcome?: FixOutcome;
  /** Konfliktlauf: der Ziel-Branch wurde ohne Konfliktstellen eingemergt (der Agent musste nichts entscheiden); nur bei Push eines Konfliktlaufs, ältere Server lehnen das Feld ab */
  mergedClean?: boolean;
  /** geänderte Dateien (für den Text des Pull Requests) */
  files?: string[];
  /** Hinweise der Secret-Prüfung (nur Namen von Secrets und Mustern, Pfade; nie ein Wert) für den Text des Pull Requests */
  warnings?: string[];
  /** Zurückgehaltene CI-Dateien (Entscheidung 0045): Pfade und Diff-Vorschlag (auf Secrets geprüft, auf 20 KB gekürzt); nur bei `ci.allowChanges` = off und eigenen Änderungen an CI-Dateien */
  ciProposal?: { files: string[]; diff: string; truncated: boolean; note?: string };
  /** Plan-Abgleich (nur wenn der Claim `planCheck` nannte, sonst lehnen ältere Server das Feld ab): Liste je Planschritt/Test und offene Lücken (Texte maskiert, gekürzt) */
  planCheck?: { items: { item: string; status: "done" | "skipped"; where?: string[]; reason?: string }[]; gaps: string[] };
  /** Ergebnis eines review-Jobs */
  review?: ReviewReport;
  /** Ergebnis eines plan-review-Jobs */
  planReview?: PlanReviewReport;
  /** Ergebnis eines learner-Jobs (Entscheidung 0033): rohe Regeln (der Server prüft sie) oder ein Hinweis */
  learning?: {
    rules: unknown[];
    notice?: string;
    /** Baustein B: aktive Regeln des Standard-Branches; fehlt, wenn die Datei nicht lesbar war (dann misst und löscht der Server nichts) */
    active?: ActiveRuleInfo[];
    /** Baustein B: Einordnung Ereignis → Regel (roh, der Server prüft jede) */
    matches?: unknown[];
    /** Baustein B: Regeln, die der Agent entfernen würde (roh, nur ein Zusatz) */
    remove?: unknown[];
  };
}

/** Wirksame Werte des Workers samt Quelle (Sicht des Workers: Umgebung, Datei oder Standard) */
export interface SettingsEffective {
  "worker.concurrency": { value: number; source: "env" | "file" | "default" };
  "agent.timeoutMs": { value: number; source: "env" | "file" | "default" };
  /** Harte Obergrenze des Agent-Plugins */
  "agent.maxTimeoutMs": number | null;
}

/** Ein laufender Job in der Meldung `POST /worker/settings` (der Server ordnet Jobs keinem Worker zu) */
export interface RunningJobInfo {
  jobId: string;
  runId: string;
  taskId: string;
  kind: string;
  /** ISO-Zeit */
  startedAt: string;
}

/** Antwort `POST /worker/settings`: die UI-Werte (`null` = nicht gesetzt) und die Werte je Projekt */
export interface SettingsReply {
  values?: Record<string, number | string | null>;
  projects?: Record<string, Record<string, number | string>>;
  /** ISO-Zeit: Die Web-UI hat den Selbsttest des Sandbox-Netzes angefordert (neuer als das letzte Ergebnis = erneut ausführen) */
  selfTestRequestedAt?: string;
  /** Es liegt ein Testaufruf „Verbindung testen“ vor (Entscheidung 0037): `claimMcpTest()` holt ihn */
  mcpTestPending?: boolean;
}

/** Der Server hat mit einem Fehlerstatus geantwortet (`{ error: { code, message, details } }`). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** Keine Antwort: Server nicht erreichbar, Zeitüberschreitung, Verbindung abgebrochen. Meist vorübergehend. */
export class NetworkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "NetworkError";
  }
}

export interface ServerApiOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Zeitlimit für das Hochladen eines Patches (Entscheidung 0019 und Freigabe: 5 Minuten, nicht die 30 s der übrigen Aufrufe) */
export const PATCH_UPLOAD_TIMEOUT_MS = 5 * 60_000;

/** Fehler, bei denen sich ein neuer Versuch lohnt: Netz, Zeitüberschreitung, 5xx. */
export function isTransient(error: unknown): boolean {
  return error instanceof NetworkError || (error instanceof HttpError && error.status >= 500);
}

/**
 * Die Worker-API des Servers (`/worker/*`). Der Worker hat keinen Datenbankzugang, das ist sein einziger Weg
 * zum Server. Das Token steht nur im Header, nie in URLs, Fehlermeldungen oder Logs.
 */
/** Fähigkeiten dieses Workers (Header `x-quine-capabilities` beim claim): `agent-secrets` = versteht `agentSecrets` im Claim (Entscheidung 0048), `ci-hold` = hält Änderungen an CI-Dateien zurück (Entscheidung 0045) */
export const WORKER_CAPABILITIES = ["agent-secrets", "ci-hold"] as const;

export class ServerApi {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ServerApiOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Nächster Job oder `undefined` (204). */
  async claim(kinds: readonly string[], agent: string, workerId?: string, agents?: readonly string[]): Promise<ClaimResult | undefined> {
    // Fähigkeiten als Header (Entscheidung 0045): Ältere Server lehnen unbekannte Felder im Body ab, einen unbekannten Header ignorieren sie.
    const res = await this.request("POST", "/worker/claim", { kinds, agent, ...(agents === undefined ? {} : { agents }), ...(workerId === undefined ? {} : { workerId }) }, { "x-quine-capabilities": WORKER_CAPABILITIES.join(",") });
    if (res.status === 204) return undefined;
    const date = res.headers.get("date");
    const serverTime = date === null ? undefined : Date.parse(date);
    return { claim: res.json as ClaimResponse, serverTime: Number.isNaN(serverTime) ? undefined : serverTime, receivedAt: Date.now() };
  }

  /**
   * Schickt `AgentEvent`s eines Laufs. Jeder Aufruf trägt `X-Quine-Job-Id` und `X-Quine-Lock-Token` und verlängert damit die Sperre.
   * `409`: Die Sperre ist verloren (`HttpError`); `cancel: true`: Der Lauf wurde abgebrochen.
   */
  async events(runId: string, jobId: string, lockToken: string, events: readonly AgentEvent[]): Promise<{ accepted: number; cancel: boolean }> {
    const res = await this.request("POST", `/worker/runs/${encodeURIComponent(runId)}/events`, events, {
      "x-quine-job-id": jobId,
      "x-quine-lock-token": lockToken,
    });
    return res.json as { accepted: number; cancel: boolean };
  }

  /** Verlängert die Sperre in langen stillen Phasen. */
  async heartbeat(jobId: string, lockToken: string): Promise<{ lockedUntil?: string; cancel: boolean }> {
    const res = await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/heartbeat`, { lockToken });
    return res.json as { lockedUntil?: string; cancel: boolean };
  }

  /** Meldet die im Standard-Branch gefundenen Skill-Namen (Abgleich je Projekt); ältere Server antworten 404 */
  async reportSkills(jobId: string, lockToken: string, payload: { names: string[]; paths: string[]; sha?: string }): Promise<void> {
    await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/skills`, { lockToken, ...payload });
  }

  /** Holt die MCP-Server dieses Laufs mit aufgelösten Geheimnissen (einmal je Lauf; ein zweiter Abruf ist 409). Nie loggen. */
  async mcpServers(jobId: string, lockToken: string): Promise<ResolvedMcpServer[]> {
    const res = await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/mcp`, { lockToken });
    return ((res.json ?? {}) as { servers?: ResolvedMcpServer[] }).servers ?? [];
  }

  /**
   * Gibt den erneuerten Agent-Wert (Codex `auth.json`) einmal je Job zurück (`POST /worker/jobs/:id/agent-secret`, Entscheidung 0048).
   * `version` ist die Version aus dem Claim. Der Wert steht nur im Body, nie in Fehlertext oder Log; `applied: false` nennt den Grund
   * (`stale`, `unchanged`). Ein Fehler (`HttpError`, `NetworkError`) trägt nie den Wert.
   */
  async returnAgentSecret(jobId: string, lockToken: string, body: { name: string; value: string; version: number }): Promise<AgentSecretReturnReply> {
    const res = await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/agent-secret`, body, { "x-quine-lock-token": lockToken });
    return (res.json ?? { applied: false }) as AgentSecretReturnReply;
  }

  /** Test-Konto der Vorschau aus dem Tresor des Projekts (`preview.loginSecret`); `undefined`, wenn keins eingestellt ist. Nie loggen. */
  async previewLogin(jobId: string, lockToken: string): Promise<{ value: string } | undefined> {
    const res = await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/preview-login`, { lockToken });
    if (res.status === 204) return undefined;
    return res.json as { value: string };
  }

  /** Bilder der Vorschau des Builds zu diesem Review-Job (nur Nachher-Bilder, Base64) und die Routen */
  async previewImages(jobId: string, lockToken: string): Promise<{ routes: string[]; files: { path: string; base64: string }[] }> {
    const res = await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/preview-images`, { lockToken });
    if (res.status === 204) return { routes: [], files: [] };
    return res.json as { routes: string[]; files: { path: string; base64: string }[] };
  }

  /** Nächster Testaufruf eines MCP-Servers (mit aufgelösten Werten) oder `undefined` (204) */
  async claimMcpTest(): Promise<{ id: string; server: ResolvedMcpServer } | undefined> {
    const res = await this.request("POST", "/worker/mcp-tests/claim", {});
    if (res.status === 204) return undefined;
    return res.json as { id: string; server: ResolvedMcpServer };
  }

  async reportMcpTest(id: string, result: { ok: boolean; tools?: { name: string; readOnly: boolean }[]; error?: string; warnings?: string[] }): Promise<void> {
    await this.request("POST", `/worker/mcp-tests/${encodeURIComponent(id)}/result`, result);
  }

  /** Lädt einen Stand der Skill-Sammlung (nur über die API; der Aufrufer prüft jeden Hash) */
  async fetchSkill(name: string, stand: string): Promise<SkillDownload> {
    const res = await this.request("GET", `/worker/skills/${encodeURIComponent(name)}/${encodeURIComponent(stand)}`, undefined, {}, 120_000);
    return res.json as SkillDownload;
  }

  async complete(jobId: string, lockToken: string, result?: CompleteResult): Promise<void> {
    await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/complete`, { lockToken, ...(result === undefined ? {} : { result }) });
  }

  async fail(jobId: string, lockToken: string, error: string, retry?: boolean): Promise<{ retry: boolean; attempts: number }> {
    const res = await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/fail`, { lockToken, error, ...(retry === false ? { retry } : {}) });
    return res.json as { retry: boolean; attempts: number };
  }

  /**
   * Meldet die wirksamen Werte dieses Workers und holt die in der UI gesetzten Einstellungen
   * (`POST /worker/settings`, Entscheidung 0019 B). `null` = in der UI nicht gesetzt.
   */
  async settings(workerId: string, effective: SettingsEffective, jobs?: RunningJobInfo[], sandboxNet?: NetCheckResult, extra: { disk?: DiskReport; host?: HostReport; sandboxCleanup?: SweepStats; buildSha?: string; agentSecretsEnv?: string[] } = {}): Promise<SettingsReply> {
    const res = await this.request("POST", "/worker/settings", { workerId, effective, ...(jobs ? { jobs } : {}), ...(sandboxNet ? { sandboxNet } : {}), ...(extra.disk ? { disk: extra.disk } : {}), ...(extra.host ? { host: extra.host } : {}), ...(extra.sandboxCleanup ? { sandboxCleanup: extra.sandboxCleanup } : {}), ...(extra.buildSha ? { buildSha: extra.buildSha } : {}), ...(extra.agentSecretsEnv ? { agentSecretsEnv: extra.agentSecretsEnv } : {}) });
    return (res.json ?? {}) as SettingsReply;
  }

  /**
   * Lädt den Patch eines gescheiterten build-Jobs hoch (`POST /worker/jobs/:id/patch`, roher Body, Sperr-Token im Header).
   * Eigenes Zeitlimit (Standard 5 Minuten), weil bis zu 20 MB übertragen werden.
   */
  async patch(jobId: string, lockToken: string, data: Uint8Array, timeoutMs: number = PATCH_UPLOAD_TIMEOUT_MS): Promise<void> {
    await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/patch`, data, { "content-type": "application/octet-stream", "x-quine-lock-token": lockToken }, timeoutMs);
  }

  /**
   * Lädt die Artefakte eines build-Jobs hoch (`POST /worker/jobs/:id/artifacts`, roher Body `application/zip`, Sperr-Token im
   * Header). Gleiches Zeitlimit wie der Patch.
   */
  async artifacts(jobId: string, lockToken: string, data: Uint8Array, timeoutMs: number = PATCH_UPLOAD_TIMEOUT_MS): Promise<void> {
    await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/artifacts`, data, { "content-type": "application/zip", "x-quine-lock-token": lockToken }, timeoutMs);
  }

  /**
   * Meldet die Rohwerte der Qualitäts-Scorecard eines build-Jobs (`POST /worker/jobs/:id/scorecard`, JSON, Sperr-Token im Header).
   * Ältere Server kennen die Route nicht (404): Der Aufrufer behandelt das als abgelehnt und warnt nur.
   */
  async scorecard(jobId: string, lockToken: string, body: { headSha: string; checks: unknown[]; baseline?: { sha: string; checks: unknown[] } }): Promise<void> {
    await this.request("POST", `/worker/jobs/${encodeURIComponent(jobId)}/scorecard`, body, { "x-quine-lock-token": lockToken });
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    timeoutMs: number = this.timeoutMs,
  ): Promise<{ status: number; json: unknown; headers: Headers }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.options.baseUrl.replace(/\/+$/, "")}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/json", ...headers },
        body: body instanceof Uint8Array ? new Blob([body as BlobPart]) : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new NetworkError(`Server nicht erreichbar (${method} ${path}): ${message}`, { cause });
    }
    if (res.status === 204) return { status: 204, json: undefined, headers: res.headers };
    let text: string;
    try {
      text = await res.text();
    } catch (cause) {
      throw new NetworkError(`Antwort des Servers abgebrochen (${method} ${path})`, { cause });
    }
    let json: unknown;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const error = (json as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
      throw new HttpError(res.status, error?.code ?? `http_${res.status}`, error?.message ?? `HTTP ${res.status} (${method} ${path})`, error?.details);
    }
    return { status: res.status, json, headers: res.headers };
  }
}
