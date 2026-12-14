import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { ReviewStats } from "./review-stats.js";
import { dirname, join } from "node:path";
import { InvalidTransitionError, type PluginHost, type TypedEventBus } from "@quine/core";
import type { Id, Logger, Plan, Project, Task, TaskStatus, TrackerBlocker, TrackerComment, TrackerIssue, TrackerProvider } from "@quine/plugin-sdk";
import { FailureThrottle } from "./failure-throttle.js";
import { splitTitle } from "./app.js";
import type { ServerConfig } from "./config.js";
import {
  MAX_BLOCKER_CALLS,
  REPLANNABLE,
  SETTLED_OR_RUNNING,
  SYNCABLE,
  IGNORABLE,
  cycleComment,
  dependencyEndedComment,
  dependencyRef,
  findCycle,
  latestTaskFor,
  mapBlockers,
  mergeDependsOn,
  planWaitComment,
  priorityFromLabels,
  replanComment,
  replanTrigger,
  shortRef,
  stalePlanReason,
  waitComment,
  waitItems,
  waitKey,
} from "./dependencies.js";
import type { DependencyIgnoreLog, IgnoredEntry } from "./dependency-ignore-log.js";
import { ApiError } from "./errors.js";
import { latestPullRequest, pullRequestTitle } from "./pull-requests.js";
import { orderMembers, type PrGroupStore } from "./pr-groups.js";
import { IN_PROGRESS } from "./scheduler.js";
import type { TaskService } from "./task-service.js";
import type { TaskPauseStore } from "./task-pause.js";
import type { ReposStore } from "./project-repos.js";
import type { PlanReviews } from "./plan-review.js";
import { reviewsSection } from "./plan-review.js";
import { isBotLogin, type AnswerPolicy, type Clarifications } from "./clarifications.js";
import type { Owners } from "./owners.js";
import type { TaskSplits } from "./task-split.js";
import { REGISTRY, type BoolSettingDef, type SettingsService } from "./settings.js";
import { LATE_PLAN_NOTE, marker, planComment, withMarker } from "./ticket-comment.js";
import type { TicketIdentities } from "./ticket-identity.js";
import type { Right } from "./roles.js";
import { SYSTEM_AUDIT_ACTOR, ticketActor, type AuditLog, type AuditResult } from "./audit-log.js";
import { DECISION_LABELS, hasQuineMarker, LABEL_PAUSE, approvalNote, LABEL_RESTART, NO_REASON_HINT, mayDecide, parseApprovers, parseRequesters, latestAddedBy, latestAddedAfter, deniedIntakeComment, pickDecision, pickRestart, rejectionReason, restartNote, safeLogin, statusLabelMatches, CONTROL_LABELS, supportsLabelDecision, type LabelDecisionTracker } from "./ticket-decision.js";
import type { UnitOfWork } from "./unit.js";
import type { TaskWorkflow } from "./workflow.js";

const SHARED_DEF = REGISTRY.find((e): e is BoolSettingDef => e.key === "tickets.sharedAccount" && e.type === "bool");

export { priorityFromLabels };

/** Abstand des vollen Abgleichs der Status-Labels (Abfrage ohne `since`). */
export const FULL_CHECK_MS = 30 * 60 * 1000;

/** Höchstlänge des Issue-Textes, der übernommen wird (Issue-Texte sind fremde Eingaben und landen in Prompts). */
export const MAX_ISSUE_BODY = 20_000;
export const TRUNCATED_NOTE = "[gekürzt, vollständiger Text im Issue]";

/** Findet das Tracker-Plugin eines Projekts im Plugin-Host. */
export class TrackerRegistry {
  constructor(private readonly host: PluginHost) {}

  get(name: string): TrackerProvider | undefined {
    const loaded = this.host.get(name);
    if (!loaded || loaded.manifest.extensionPoint !== "tracker") return undefined;
    return loaded.instance as TrackerProvider;
  }

  /** Geprüfte Konfiguration des geladenen Tracker-Plugins (inklusive Defaults), nicht die Datei plugins.json. */
  configOf(name: string): Record<string, unknown> | undefined {
    const loaded = this.host.get(name);
    if (!loaded || loaded.manifest.extensionPoint !== "tracker") return undefined;
    return loaded.config;
  }

  /** Prüft beim Anlegen oder Ändern eines Projekts: Das Plugin muss geladen sein und ein `tracker`-Plugin sein. */
  check(name: string): void {
    if (!this.get(name)) throw new ApiError(400, "unknown_tracker_plugin", `Tracker-Plugin ${name} ist nicht geladen (oder kein tracker-Plugin)`);
  }
}

/**
 * Leitet das Tracker-Projekt (`owner/name`) aus der Repo-Adresse ab: `https://github.com/owner/name(.git)`.
 * Gilt nur für Hoster mit dieser Form; `Project` hat dafür kein eigenes Feld. Wirft bei allem anderen.
 */
export function trackerProjectFromRepoUrl(repoUrl: string): string {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    throw new Error(`Tracker-Projekt (owner/name) lässt sich nicht aus der Repo-Adresse ableiten: keine gültige URL`);
  }
  const parts = url.pathname.split("/").filter((p) => p !== "");
  const last = parts[1]?.replace(/\.git$/, "");
  if (url.protocol !== "https:" || parts.length !== 2 || !parts[0] || !last) {
    throw new Error("Tracker-Projekt (owner/name) lässt sich nicht aus der Repo-Adresse ableiten (erwartet https://<host>/<owner>/<name>)");
  }
  return `${parts[0]}/${last}`;
}

/** Aufgabe aus einem Issue: erste Zeile des Titels als Titel, Text des Issues (auf 20000 Zeichen begrenzt) als Beschreibung. */
export function taskFromIssue(issue: Pick<TrackerIssue, "title" | "body" | "externalId">): { title: string; body: string } {
  let body = issue.body ?? "";
  if (body.length > MAX_ISSUE_BODY) {
    let cut = body.slice(0, MAX_ISSUE_BODY);
    if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1); // keine halbe Surrogat-Paarung
    body = `${cut}\n\n${TRUNCATED_NOTE}`;
  }
  // Auch der Titel ist begrenzt: nur die ersten 2000 Zeichen kommen in `splitTitle`.
  const split = splitTitle({ title: issue.title.slice(0, 2000), body });
  return { title: split.title === "" ? `Issue ${issue.externalId}` : split.title, body: split.body };
}

// ---- Zustand (intake.json) --------------------------------------------------

export type OutboxEntry =
  | { taskId: Id; kind: "status"; value: TaskStatus }
  | { taskId: Id; kind: "link"; value: string; title: string }
  /** `planId`: Plan-Kommentar; nach dem Senden wird der Zeitpunkt in `planCommentAt` gemerkt. */
  | { taskId: Id; kind: "comment"; value: string; planId?: Id };

interface IntakeState {
  version: 1;
  /** Zeitpunkt der letzten vollständig erfolgreichen Abfrage je Projekt */
  since: Record<Id, string>;
  /** Bereich (Tracker-Plugin und Label, als JSON-Schlüssel), mit dem `since` je Projekt ermittelt wurde. Fehlt er (alte Datei), gilt `since` weiter. */
  sinceScope: Record<Id, string>;
  /** Noch nicht angekommene Rückmeldungen */
  outbox: OutboxEntry[];
  /** Schon gemeldete Links und Kommentare (damit nichts doppelt ankommt, auch nach Neustart) */
  reported: string[];
  /** Zeitpunkt, zu dem der Plan-Kommentar zu einem Plan erfolgreich gesendet wurde. Nur Label-Ereignisse ab hier zählen. */
  planCommentAt: Record<Id, string>;
  /** Offene Blocker je Aufgabe, zu denen es keine Quine-Aufgabe gibt (`externalId`s); der Scheduler baut solche Aufgaben nicht. */
  externalBlockers: Record<Id, string[]>;
  /** Einträge in `dependsOn`, die aus dem Ticket stammen (alle anderen sind von Hand oder per API gesetzt und bleiben). */
  ticketDeps: Record<Id, Id[]>;
  /** Offene externe Blocker zu dem Zeitpunkt, als der jüngste Plan der Aufgabe fertig war (fehlt das Feld: leer). Dient dem Erkennen veralteter Pläne. */
  planExternal: Record<Id, string[]>;
  /** Blocker-Aufgaben je Aufgabe, deren Ticket „completed“ geschlossen ist (aus dem Abgleich; Entscheidung 0028). Der Scheduler liest nur das. */
  ticketDone: Record<Id, Id[]>;
  /** `ticketDone` zu dem Zeitpunkt, als der jüngste Plan der Aufgabe fertig war. Dient dem Erkennen veralteter Pläne. */
  planDone: Record<Id, Id[]>;
  /**
   * Entscheidungs-Labels, die länger als eine Runde nicht angewendet werden konnten, je Aufgabe (für die Timeline). Nur im Zustand,
   * nicht im Export (wie `planCommentAt`); eine alte Datei ohne das Feld ergibt leere Listen.
   */
  labelNotices: Record<Id, LabelNotice[]>;
}

export interface LabelNotice {
  /** `<Aufgabe>:<Bezug>:<Label>:<Grund>`, damit derselbe Grund nur einmal gemeldet wird */
  key: string;
  at: string;
  text: string;
}

const MAX_NOTICES_PER_TASK = 20;

const emptyState = (): IntakeState => ({ version: 1, since: {}, sinceScope: {}, outbox: [], reported: [], planCommentAt: {}, externalBlockers: {}, ticketDeps: {}, planExternal: {}, ticketDone: {}, planDone: {}, labelNotices: {} });

/** Felder des Zustands, die je Aufgabe geführt und aufgeräumt werden */
const PER_TASK_LISTS = ["externalBlockers", "ticketDeps", "planExternal", "ticketDone", "planDone"] as const;

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : undefined;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseState(raw: unknown): IntakeState {
  if (!isObject(raw)) throw new Error("kein Objekt");
  const state = emptyState();
  if (isObject(raw["since"])) {
    for (const [key, value] of Object.entries(raw["since"])) if (typeof value === "string") state.since[key] = value;
  }
  if (isObject(raw["sinceScope"])) {
    for (const [key, value] of Object.entries(raw["sinceScope"])) if (typeof value === "string") state.sinceScope[key] = value;
  }
  if (Array.isArray(raw["outbox"])) {
    for (const e of raw["outbox"] as unknown[]) {
      if (!isObject(e) || typeof e["taskId"] !== "string" || typeof e["value"] !== "string") continue;
      if (e["kind"] === "status") state.outbox.push({ taskId: e["taskId"], kind: "status", value: e["value"] as TaskStatus });
      else if (e["kind"] === "comment") state.outbox.push({ taskId: e["taskId"], kind: "comment", value: e["value"], ...(typeof e["planId"] === "string" ? { planId: e["planId"] } : {}) });
      else if (e["kind"] === "link" && typeof e["title"] === "string") state.outbox.push({ taskId: e["taskId"], kind: "link", value: e["value"], title: e["title"] });
    }
  }
  if (Array.isArray(raw["reported"])) state.reported = (raw["reported"] as unknown[]).filter((k): k is string => typeof k === "string");
  if (isObject(raw["planCommentAt"])) {
    for (const [key, value] of Object.entries(raw["planCommentAt"])) if (typeof value === "string" && !Number.isNaN(Date.parse(value))) state.planCommentAt[key] = value;
  }
  if (isObject(raw["labelNotices"])) {
    for (const [taskId, value] of Object.entries(raw["labelNotices"])) {
      if (!Array.isArray(value)) continue;
      const list = value.filter((n): n is LabelNotice => isObject(n) && typeof n["key"] === "string" && typeof n["text"] === "string" && typeof n["at"] === "string" && !Number.isNaN(Date.parse(n["at"])));
      if (list.length > 0) state.labelNotices[taskId] = list.slice(-MAX_NOTICES_PER_TASK);
    }
  }
  // Fehlende Felder (ältere Dateien) ergeben leere Werte.
  for (const field of PER_TASK_LISTS) {
    const raw_ = raw[field];
    if (!isObject(raw_)) continue;
    for (const [key, value] of Object.entries(raw_)) {
      const list = stringList(value);
      if (list !== undefined && list.length > 0) state[field][key] = list;
    }
  }
  return state;
}

/** Zustand einer Aufgabe in `intake.json`, wie ihn der Export mitnimmt. */
export interface TaskIntakeExport {
  outbox: OutboxEntry[];
  reported: string[];
  planCommentAt: Record<Id, string>;
  externalBlockers: string[];
  ticketDeps: Id[];
  planExternal: string[];
  ticketDone: Id[];
  planDone: Id[];
}
export interface IntakeExport {
  since: Record<Id, string>;
  tasks: Record<Id, TaskIntakeExport>;
}

interface ReplanFound {
  task: Task;
  planId: Id;
  merged: string[];
  closed: string[];
  ignored: string[];
  trigger: string;
}

/** Schlüssel eines Eintrags der Warteschlange für die Drosselung von Fehlermeldungen. */
const outboxKey = (entry: OutboxEntry): string => `outbox:${entry.taskId}:${entry.kind}${entry.kind === "status" ? "" : `:${entry.value}`}`;

export interface IntakeDeps {
  uow: UnitOfWork;
  tasks: TaskService;
  /** Für das Ereignis `replan` (in der Transaktion, die auch den Status prüft) */
  workflow: TaskWorkflow;
  trackers: TrackerRegistry;
  bus: TypedEventBus;
  config: Pick<ServerConfig, "intakePollMs" | "webPublicUrl" | "dataDir">;
  log: Logger;
  now: () => Date;
  /** `deps.planEarly` des Projekts; ohne Angabe plant Quine erst, wenn alle Abhängigkeiten erledigt sind */
  planEarly?: (projectId: Id) => boolean;
  /** Verlauf des Ignorierens (Entscheidung 0028): Zeitpunkt, um ein Ignorieren nach dem Plan zu erkennen */
  ignoreLog?: Pick<DependencyIgnoreLog, "list">;
  /** Pause einzelner Aufgaben: wer und wie (Web oder Label) pausiert hat; für `quine:pause` */
  pauses?: Pick<TaskPauseStore, "get">;
  /** Bewertungen der Planprüfung (Entscheidung 0029, Baustein C) für den Plan-Kommentar; ohne: keine */
  planReviews?: Pick<PlanReviews, "viewOf">;
  /** PR-Gruppen (Entscheidung 0039, Baustein B): das Ticket verlinkt alle PRs; ohne: nur der PR des Laufs */
  prGroups?: Pick<PrGroupStore, "get">;
  /** Weitere Repos je Projekt (Entscheidung 0039): der Plan-Kommentar zeigt die Repos als Abschnitte; ohne: wie bei einem Repo */
  repos?: Pick<ReposStore, "claimRepos">;
  /** Zerlegung (Entscheidung 0040): Teil-Tickets (Marker im Text) und das Label `quine:epic` merken; ohne: nichts */
  splits?: Pick<TaskSplits, "classifyChild" | "noteIntake">;
  /** Klärung im Ticket (Entscheidung 0034, Baustein A): Antworten im Ticket auswerten; ohne: keine Rückfragen im Ticket */
  clarifications?: Pick<Clarifications, "processTicketComments" | "hasHistory" | "watchesObjections">;
  /** Zuständigkeit aus CODEOWNERS: Abschnitt „Zuständige“ im Plan-Kommentar; ohne oder `off`: nichts */
  owners?: Pick<Owners, "planSection">;
  /** Ticket-Logins → Benutzer (Entscheidung 0038, Baustein C); ohne: nur `approvers`/`requesters` */
  identities?: Pick<TicketIdentities, "resolve" | "applies">;
  /** Einstellungen (`tickets.sharedAccount`); ohne: gemeinsames Konto aus */
  settings?: Pick<SettingsService, "resolve">;
  /** Audit-Log: Entscheidungen per Label im Ticket (Akteur `ticket`); ohne: kein Eintrag */
  audit?: Pick<AuditLog, "record">;
  /** Nach der Rückmeldung eines Statuswechsels (Label, Kommentare): nativen Ticket-Status abgleichen (`TicketStatusSync`); ein Fehler blockiert nichts und wird gedrosselt gemeldet */
  afterStatus?: (taskId: Id, status: TaskStatus) => Promise<unknown>;
  /** Abbruch durch `/quine abbrechen` im Ticket */
  cancelTask?: (taskId: Id, reason: string) => Promise<unknown>;
  /** Trefferquote der Reviews (Entscheidung 0033): neues Fix-Ticket mit Verweis auf einen kürzlich gemergten PR; ohne: nichts */
  stats?: Pick<ReviewStats, "noteTicket">;
  reportError: (error: unknown, source: string) => void;
}

/**
 * Ticket-Annahme: fragt in Phase 1 ohne Webhooks alle `intakePollMs` die Tracker der Projekte ab, legt je neuem Issue genau
 * eine Aufgabe an und meldet Statusänderungen, Pull Requests und Freigabe-Bedarf zurück. Tracker-Fehler werden als
 * `server.error` gemeldet und beim nächsten Durchlauf wiederholt. Aufrufe an den Tracker laufen nie in einer Datenbank-Transaktion.
 */
export class Intake {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private state: IntakeState | undefined;
  /** Serialisiert Rückmeldungen und Schreibzugriffe auf den Zustand. */
  private chain: Promise<void> = Promise.resolve();
  private readonly file: string;
  private readonly off: () => void;
  /** Nur im Speicher: Meldungen, die je Plugin höchstens einmal ins Log sollen. */
  private readonly noted = new Set<string>();
  /** Nur im Speicher: Aufgaben, deren Blocker seit dem Start erfolgreich abgeglichen wurden, und wann zuletzt. */
  private readonly synced = new Map<Id, number>();
  private loading: Promise<IntakeState> | undefined;
  /** Nur im Speicher: Zeitpunkt (ms) des letzten vollen Abgleichs je Projekt; nach dem Start läuft sofort einer. */
  private readonly lastFullCheck = new Map<Id, number>();
  /** Nur im Speicher: dauerhaft wiederkehrende Tracker-Fehler werden je Schlüssel und Text nur einmal gemeldet. */
  private readonly failures: FailureThrottle;
  /** Nur im Speicher: Zähler der Durchläufe (`poll`); Grundlage für „länger als eine Runde“ bei `noticeLabel`. */
  private round = 0;
  /** Nur im Speicher: `issue.updatedAt` der letzten Prüfung ohne Treffer je beendeter Aufgabe (Neuannahme), gegen wiederholte Abfragen. */
  private readonly reintakeChecked = new Map<Id, string>();
  /** Nur im Speicher: Runde des ersten und des letzten Auftretens eines nicht anwendbaren Labels je Schlüssel. */
  private readonly noticeSeen = new Map<string, { last: number; published: boolean }>();
  /** Die Prüfung beim Start (einmal je Prozess). */
  private recovery: Promise<void> | undefined;

  constructor(private readonly deps: IntakeDeps) {
    this.failures = new FailureThrottle(deps.now);
    this.file = join(deps.config.dataDir, "intake.json");
    this.off = deps.bus.on("task.status", (event) => {
      this.enqueue(() => this.onStatus(event.taskId, event.status, event.via));
    });
  }

  // ---- Zeitplan ---------------------------------------------------------

  /** Startet die regelmäßige Abfrage (Standard alle 2 Minuten); `intakePollMs = 0` schaltet sie ab. */
  start(): void {
    const { intakePollMs } = this.deps.config;
    // Einmal je Prozess: fehlende Plan-Kommentare nachholen, unabhängig vom Zeitplan; blockiert weder den Scheduler noch die erste Runde.
    if (this.recovery === undefined) {
      if (intakePollMs <= 0) this.deps.log.info("Ticket-Annahme ist abgeschaltet (QUINE_INTAKE_POLL_MS=0): nur die Prüfung der Freigaben beim Start läuft");
      this.recovery = this.recoverApprovals();
    }
    if (this.timer || intakePollMs <= 0) return;
    this.timer = setInterval(() => void this.pollOnce(), intakePollMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.off();
    await this.polling?.catch(() => undefined);
    await this.idle();
  }

  /** Wartet, bis alle angestoßenen Rückmeldungen verarbeitet sind (für Tests und `stop`). */
  async idle(): Promise<void> {
    await this.recovery;
    await this.chain;
  }

  /** Eine Runde: neue Issues holen, dann offene Rückmeldungen nachholen. Läuft schon eine, wartet der Aufruf auf diese. */
  pollOnce(): Promise<void> {
    this.polling ??= this.poll().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private async poll(): Promise<void> {
    this.round++;
    let projects: Project[];
    try {
      projects = await this.deps.uow.read.projects.list();
    } catch (error) {
      this.deps.reportError(error, "intake");
      return;
    }
    for (const project of projects) {
      if (project.trackerPlugin === undefined || project.trackerPlugin === "") continue;
      try {
        const ok = await this.pollProject(project, project.trackerPlugin);
        if (ok && this.failures.recoveredPrefix(`poll:${project.id}`)) {
          this.deps.log.info("Abfrage des Trackers funktioniert wieder", { project: project.name });
        }
      } catch (error) {
        // Ein Fehler bei einem Projekt (Token, 403, Netz) hält die anderen nicht auf; `since` bleibt, der nächste Durchlauf holt dasselbe.
        this.reportThrottled(`poll:${project.id}`, error);
      }
    }
    await this.enqueue(() => this.flush());
  }

  // ---- Abfrage ----------------------------------------------------------

  /** Gibt `true` zurück, wenn der Durchlauf des Projekts ohne Fehler war. */
  private async pollProject(project: Project, pluginName: string): Promise<boolean> {
    const tracker = this.deps.trackers.get(pluginName);
    if (!tracker) throw new Error(`Tracker-Plugin ${pluginName} ist nicht geladen (oder kein tracker-Plugin), Projekt ${project.name}`);
    const trackerProject = trackerProjectFromRepoUrl(project.repoUrl);
    const state = await this.load();
    // Bereich, mit dem abgefragt wird (zu Beginn gelesen). Weicht er vom gespeicherten ab, gilt `since` nicht mehr: Neubeginn ohne `since`.
    const scope = JSON.stringify([pluginName, project.intakeLabel]);
    const storedScope = state.sinceScope[project.id];
    const scopeChanged = storedScope !== undefined && storedScope !== scope;
    if (scopeChanged) {
      this.deps.log.info("Tracker oder Label des Projekts geändert: Abfrage beginnt ohne since", { project: project.name });
      this.lastFullCheck.delete(project.id);
      // Vor der Abfrage speichern, damit ein Fehler den alten `since` nicht wieder gültig macht.
      await this.enqueue(async () => {
        const current = await this.load();
        delete current.since[project.id];
        delete current.sinceScope[project.id];
        await this.save();
      });
    }
    const fullCheck = scopeChanged || this.deps.now().getTime() - (this.lastFullCheck.get(project.id) ?? Number.NEGATIVE_INFINITY) >= FULL_CHECK_MS;
    const since = fullCheck ? undefined : state.since[project.id];
    // `since` ist der Zeitpunkt VOR der Abfrage: Was währenddessen geändert wird, kommt beim nächsten Mal wieder (Duplikate fängt `externalId` ab).
    const startedAtMs = this.deps.now().getTime();
    const startedAt = new Date(startedAtMs).toISOString();
    let issues: TrackerIssue[] = [];
    let listError: unknown;
    try {
      issues = await tracker.listIssues({ project: trackerProject, label: project.intakeLabel, ...(since === undefined ? {} : { since }) });
    } catch (error) {
      listError = error; // der Abgleich der Blocker läuft trotzdem (er braucht listIssues nicht), der Fehler kommt danach
    }
    if (listError !== undefined) {
      await this.syncDependencies(project, tracker);
      throw listError;
    }
    const decider = supportsLabelDecision(tracker) ? tracker : undefined;
    if (!decider && this.noteOnce(`no-label-decision:${pluginName}`)) {
      this.deps.log.info("Tracker-Plugin hat listComments/listLabelEvents nicht: keine Freigabe per Label", { plugin: pluginName });
    }
    let failed = 0;
    for (const issue of issues) {
      try {
        await this.accept(project, pluginName, tracker, issue);
        await this.catchUpPlanComment(project, tracker, issue);
        if (decider) await this.decideByLabel(project, pluginName, decider, issue);
        if (decider) await this.restartByLabel(project, pluginName, decider, issue);
        if (decider) await this.pauseByLabel(project, pluginName, decider, issue);
        if (decider) await this.answerByComment(project, pluginName, decider, issue);
        await this.reconcileStatusLabel(project, issue, startedAtMs); // zuletzt: setStatus entfernt alle anderen quine:-Labels
      } catch (error) {
        failed++;
        this.reportThrottled(`poll:${project.id}:${issue.externalId}`, error);
      }
    }
    // Der aktuelle Labelstand offener Entscheidungen wird in jeder Runde geprüft, nicht nur bei Issues aus der `since`-Abfrage.
    failed += await this.checkPendingLabels(project, pluginName, tracker, decider, trackerProject, new Set(issues.map((i) => i.externalId)));
    // Der Abgleich der Blocker darf `since` nicht blockieren, meldet aber den Durchlauf als fehlgeschlagen (wie `accept`).
    const syncFailed = await this.syncDependencies(project, tracker);
    if (failed > 0) return false; // `since` bleibt: der nächste Durchlauf holt alles erneut
    await this.enqueue(async () => {
      const current = await this.load();
      current.since[project.id] = startedAt;
      current.sinceScope[project.id] = scope;
      await this.save();
    });
    if (fullCheck && syncFailed === 0) this.lastFullCheck.set(project.id, startedAtMs);
    if (syncFailed > 0) throw new Error(`Abgleich der Blocker für ${syncFailed} Aufgabe(n) von ${project.name} fehlgeschlagen, nächster Durchlauf versucht es erneut`);
    return true;
  }

  /**
   * Aufgaben des Projekts, die auf eine Entscheidung per Label warten (`awaiting-approval` mit offenem Plan, `failed`, `cancelled`;
   * ohne Entscheidung per Label nur `awaiting-approval` mit Plan ohne gesendeten Plan-Kommentar, damit der Kommentar nachgeholt wird):
   * ihre Issues werden ohne `since` abgefragt (nur wenn es solche gibt, höchstens ein Aufruf je Projekt und Runde), sofern sie nicht
   * schon in der `since`-Abfrage waren. Gibt die Zahl der fehlgeschlagenen Aufgaben zurück (der Fehler ist gemeldet).
   */
  private async checkPendingLabels(project: Project, pluginName: string, tracker: TrackerProvider, decider: LabelDecisionTracker | undefined, trackerProject: string, handled: Set<string>): Promise<number> {
    const snapshotAt = this.deps.now().getTime();
    const read = this.deps.uow.read;
    const pending = new Set<string>();
    try {
      const state = await this.load();
      const all = await read.tasks.list({ projectId: project.id });
      // Je Ticket zählt nur die jüngste Aufgabe (nach einer Neuannahme gibt es mehrere).
      const latestIds = new Set<Id>();
      for (const externalId of new Set(all.map((t) => t.source.externalId))) {
        const latest = externalId === undefined ? undefined : latestTaskFor(all, externalId);
        if (latest) latestIds.add(latest.id);
      }
      for (const t of all) {
        const externalId = t.source.externalId;
        if (t.source.kind !== "tracker" || externalId === undefined || handled.has(externalId) || !latestIds.has(t.id)) continue;
        if (decider && (t.status === "failed" || t.status === "cancelled")) pending.add(externalId);
        else if (decider && t.status === "waiting-for-info") pending.add(externalId); // Antworten im Ticket (Entscheidung 0034)
        else if (decider && (await this.deps.clarifications?.watchesObjections(t.id, t.status))) pending.add(externalId); // Widerspruch nach automatischer Antwort (Baustein B)
        else if (t.status === "awaiting-approval") {
          const plan = (await read.plans.list({ taskId: t.id })).at(-1);
          if (plan && !plan.approval && (decider || state.planCommentAt[plan.id] === undefined)) pending.add(externalId);
        }
      }
    } catch (error) {
      this.reportThrottled(`poll:${project.id}:pending`, error);
      return 1;
    }
    if (pending.size === 0) return 0;
    let current: TrackerIssue[];
    try {
      current = await tracker.listIssues({ project: trackerProject, label: project.intakeLabel });
    } catch (error) {
      this.reportThrottled(`poll:${project.id}:pending-list`, error);
      return 1;
    }
    let failed = 0;
    for (const issue of current) {
      if (!pending.has(issue.externalId)) continue;
      try {
        await this.catchUpPlanComment(project, tracker, issue);
        if (decider) {
          await this.decideByLabel(project, pluginName, decider, issue);
          await this.restartByLabel(project, pluginName, decider, issue);
          await this.pauseByLabel(project, pluginName, decider, issue);
          await this.answerByComment(project, pluginName, decider, issue);
        }
        await this.reconcileStatusLabel(project, issue, snapshotAt);
      } catch (error) {
        failed++;
        this.reportThrottled(`poll:${project.id}:${issue.externalId}`, error);
      }
    }
    return failed;
  }

  /**
   * Gleicht das Status-Label des Issues mit dem Status der Aufgabe ab (Absturz vor dem Flush, von Hand entfernte Labels).
   * Passt es nicht, kommt `setStatus` in die Warteschlange; sonst passiert nichts. Der Status wird erst in der Warteschlange gelesen.
   */
  private reconcileStatusLabel(project: Project, issue: TrackerIssue, snapshotAt: number): Promise<void> {
    // Ein Entscheidungs-Label ist noch nicht verarbeitet (oder bleibt bewusst stehen): `setStatus` würde es entfernen.
    if (issue.labels.some((l) => CONTROL_LABELS.includes(l))) return Promise.resolve();
    return this.enqueue(async () => {
      const task = latestTaskFor(await this.deps.uow.read.tasks.list({ projectId: project.id }), issue.externalId);
      if (!task) return;
      // Endzustand: ein von Hand wieder geöffnetes Issue nicht wieder schließen und nicht umlabeln.
      if (task.status === "done" || task.status === "cancelled") {
        this.deps.log.debug("Status-Label nicht abgeglichen: Aufgabe im Endzustand", { taskId: task.id, status: task.status });
        return;
      }
      // Hat sich der Status seit der Abfrage geändert, ist der Labelstand veraltet; die Rückmeldung zur Änderung läuft über `onStatus`.
      if (Date.parse(task.updatedAt) > snapshotAt) return;
      const state = await this.load();
      if (state.outbox.some((e) => e.taskId === task.id && e.kind === "status")) return; // kommt ohnehin
      if (statusLabelMatches(issue.labels, task.status)) return;
      state.outbox.push({ taskId: task.id, kind: "status", value: task.status });
      await this.save();
      await this.flush();
    });
  }

  /** Warnung zu einem vorhandenen, aber nicht geltenden Entscheidungslabel; je Aufgabe, Bezug, Label und Grund einmal. */
  private warnLabel(task: Task, ref: string, label: string, reason: string): void {
    this.noticeLabel(task, ref, label, reason);
    if (!this.noteOnce(`label-ignored:${task.id}:${ref}:${label}:${reason}`)) return;
    this.deps.log.warn(`Label ${label} gilt nicht: ${reason}`, { taskId: task.id, externalId: task.source.externalId, label });
  }

  /**
   * Sichtbar machen (nicht nur im Log): Besteht derselbe Grund für dasselbe Label in zwei aufeinanderfolgenden Runden, also
   * länger als eine Runde, kommt er als Ereignis in die Timeline der Aufgabe und einmal als Kommentar ins Ticket. Ein Grund, der
   * in der nächsten Runde nicht wiederkehrt (das Label wurde entfernt, Ereignis noch nicht sichtbar), erzeugt nichts; ein späteres
   * Auftreten zählt von vorn. Einmaligkeit über den Schlüssel in `reported` (auch nach Neustart).
   */
  private noticeLabel(task: Task, ref: string, label: string, reason: string): void {
    const key = `${task.id}:${ref}:${label}:${reason}`;
    const seen = this.noticeSeen.get(key);
    if (!seen || seen.last < this.round - 1) {
      this.noticeSeen.set(key, { last: this.round, published: false });
      return;
    }
    if (seen.last === this.round || seen.published) return; // dieselbe Runde, oder schon gemeldet
    seen.last = this.round;
    seen.published = true;
    void this.enqueue(() => this.publishNotice(task, key, label, reason));
  }

  private async publishNotice(task: Task, key: string, label: string, reason: string): Promise<void> {
    const state = await this.load();
    const reportedKey = `label-notice:${key}`;
    if (state.reported.includes(reportedKey)) return;
    state.reported.push(reportedKey);
    const list = (state.labelNotices[task.id] ??= []);
    list.push({ key, at: this.deps.now().toISOString(), text: `${label} (${reason})` });
    if (list.length > MAX_NOTICES_PER_TASK) list.splice(0, list.length - MAX_NOTICES_PER_TASK);
    if (task.source.kind === "tracker" && task.source.externalId !== undefined) {
      state.outbox.push({ taskId: task.id, kind: "comment", value: withMarker(`Das Label \`${label}\` gilt nicht: ${reason}.`, "label-notice", task.id) });
    }
    await this.save();
    await this.flush();
  }

  /** Nicht angewendete Labels der Aufgabe für die Timeline (`TaskView.notices`), älteste zuerst. */
  async noticesOf(taskId: Id): Promise<{ at: string; text: string }[]> {
    return ((await this.load()).labelNotices[taskId] ?? []).map(({ at, text }) => ({ at, text }));
  }

  // ---- Plan-Kommentar nachholen -------------------------------------------

  /** Aufgabe zum Issue suchen; nur in `awaiting-approval` kann ein Plan-Kommentar fehlen. */
  private async catchUpPlanComment(project: Project, tracker: TrackerProvider, issue: TrackerIssue): Promise<void> {
    const task = latestTaskFor(await this.deps.uow.read.tasks.list({ projectId: project.id }), issue.externalId);
    if (task?.status === "awaiting-approval") await this.backfillPlanComment(project, tracker, task);
  }

  /**
   * Holt den Plan-Kommentar nach, wenn die Aufgabe in `awaiting-approval` ist und der jüngste Plan weder eine Entscheidung noch
   * einen gesendeten Kommentar (`planCommentAt`) hat (ältere Pläne, verlorene Rückmeldung). Der Weg ist derselbe wie sonst:
   * Warteschlange, `flush` setzt `planCommentAt`. Genau ein Kommentar je Plan: liegt er schon in der Warteschlange, wird nur gesendet.
   * Zuerst kommt das Status-Label (`setStatus` entfernt alle Entscheidungs-Labels, die es bis dahin gab), dann der Kommentar; was
   * danach gesetzt wird, zählt über `pickDecision`. Ob im Ticket schon ein Kommentar mit Marker steht, wird bewusst nicht geprüft
   * (fälschbar, und ohne `planCommentAt` gäbe es keinen Zeitpunkt): Nach einem Absturz zwischen Senden und Speichern kann ein
   * zweiter Kommentar entstehen, mehr nicht.
   */
  private backfillPlanComment(project: Project, tracker: TrackerProvider, task: Task): Promise<void> {
    return this.enqueue(async () => {
      const read = this.deps.uow.read;
      const current = await read.tasks.get(task.id);
      if (!current || current.status !== "awaiting-approval" || current.source.kind !== "tracker" || current.source.externalId === undefined) return;
      const plan = (await read.plans.list({ taskId: current.id })).at(-1);
      if (!plan || plan.approval) return;
      const state = await this.load();
      if (state.planCommentAt[plan.id] !== undefined) return;
      if (!state.outbox.some((e) => e.taskId === current.id && e.kind === "comment" && e.planId === plan.id)) {
        this.deps.log.info("Plan-Kommentar fehlt im Ticket: wird nachgeholt", { taskId: current.id, externalId: current.source.externalId, project: project.name });
        state.outbox = state.outbox.filter((e) => !(e.taskId === current.id && e.kind === "status"));
        state.outbox.push({ taskId: current.id, kind: "status", value: current.status });
        const key = `approval:${current.id}:${plan.id}`;
        if (!state.reported.includes(key)) state.reported.push(key);
        state.outbox.push({ taskId: current.id, kind: "comment", value: await this.planCommentFor(current, plan, tracker, LATE_PLAN_NOTE), planId: plan.id });
        await this.save();
      }
      await this.flush();
    });
  }

  /** Prüfung beim Start: Aufgaben in `awaiting-approval` mit Ticket, dessen Issue der Tracker noch liefert, bekommen fehlende Plan-Kommentare. */
  private async recoverApprovals(): Promise<void> {
    try {
      const read = this.deps.uow.read;
      const byProject = new Map<Id, Task[]>();
      for (const t of await read.tasks.list({ status: "awaiting-approval" })) {
        if (t.source.kind !== "tracker" || t.source.externalId === undefined) continue;
        byProject.set(t.projectId, [...(byProject.get(t.projectId) ?? []), t]);
      }
      for (const [projectId, tasks] of byProject) {
        const project = await read.projects.get(projectId);
        const tracker = project?.trackerPlugin ? this.deps.trackers.get(project.trackerPlugin) : undefined;
        if (!project || !tracker) continue;
        try {
          const issues = await tracker.listIssues({ project: trackerProjectFromRepoUrl(project.repoUrl), label: project.intakeLabel });
          const open = new Set(issues.map((i) => i.externalId));
          for (const task of tasks) if (open.has(task.source.externalId ?? "")) await this.backfillPlanComment(project, tracker, task);
        } catch (error) {
          this.reportThrottled(`recover:${project.id}`, error);
        }
      }
    } catch (error) {
      this.reportThrottled("recover", error);
    }
  }

  private infoLabel(task: Task, label: string, login: string): void {
    this.deps.log.info(`Entscheidung per Label ${label} übernommen`, { taskId: task.id, externalId: task.source.externalId, label, login });
  }

  /** Legt die Aufgabe an, wenn es zu `externalId` im Projekt noch keine gibt (Prüfung und Insert in derselben Transaktion). */
  private async accept(project: Project, pluginName: string, tracker: TrackerProvider, issue: TrackerIssue): Promise<void> {
    // Nur unbekannte Issues werden geprüft (lesend, vor der Transaktion; Tracker-Aufrufe laufen nie darin). Bestehende Aufgaben sind nicht betroffen.
    const seen = latestTaskFor(await this.deps.uow.read.tasks.list({ projectId: project.id }), issue.externalId);
    if (seen && (seen.status === "failed" || seen.status === "cancelled")) {
      await this.reintake(project, pluginName, tracker, issue, seen);
      return;
    }
    if (!seen) {
      // Teil-Tickets, die der Server selbst angelegt hat (Merker in task-split.json, nie der Marker im Text allein): Die Freigabe der
      // Zerlegung ersetzt die Annahme, der Label-Setzer (das Quine-Konto) wird nicht gegen `requesters` geprüft.
      const child = (await this.deps.splits?.classifyChild(issue.externalId, issue.body)) ?? { kind: "none" as const };
      if (child.kind === "pending") return; // Rennen zwischen createIssue und Merker: der nächste Durchlauf holt es nach
      if (child.kind === "own") {
        this.deps.log.info("Teil-Ticket der Zerlegung angenommen", { externalId: issue.externalId, parent: child.parent });
        await this.deps.audit?.record({ actor: SYSTEM_AUDIT_ACTOR, action: "task.create", projectId: project.id, target: { type: "issue", id: issue.externalId }, result: "ok", detail: `Teil-Ticket der Zerlegung ${child.parent}` });
      } else if (!(await this.admitNew(project, pluginName, tracker, issue))) return;
    }
    const { title, body } = taskFromIssue(issue);
    let created = false;
    let createdId: Id | undefined;
    await this.deps.uow.run(async (tx, out) => {
      created = false;
      const priority = priorityFromLabels(issue.labels);
      const existing = await tx.tasks.list({ projectId: project.id });
      const known = latestTaskFor(existing, issue.externalId);
      if (known) {
        // Die Priorität folgt dem Label, solange der Build nicht läuft; Status wird in dieser Transaktion gelesen.
        if (SYNCABLE.has(known.status) && known.priority !== priority) await tx.tasks.update(known.id, { priority });
        return;
      }
      createdId = (
        await this.deps.tasks.createTaskFrom(tx, out, { projectId: project.id, title, body, priority, dependsOn: [], createdBy: "system" }, {
          kind: "tracker",
          externalId: issue.externalId,
          url: issue.url,
        })
      ).id;
      created = true;
    });
    if (created && createdId !== undefined) await this.deps.splits?.noteIntake(createdId, { body: issue.body, labels: issue.labels });
    if (created) await this.deps.stats?.noteTicket(project.id, { ref: issue.externalId, title: issue.title, body: issue.body, labels: issue.labels }, project.repoUrl);
  }

  // ---- Reihenfolge und Abhängigkeiten aus dem Ticket (Entscheidung 0020) ---------

  /**
   * Fragt der Scheduler vor jedem Build: Wartet die Aufgabe auf einen offenen Blocker, zu dem es keine Quine-Aufgabe gibt?
   * Fail closed: Ist die Aufgabe seit dem Start noch nie abgeglichen worden und hat ihr Tracker `listBlockers`, gilt sie als blockiert.
   * Ist die Ticket-Annahme abgeschaltet (`intakePollMs <= 0`), wird nie abgeglichen: dann gibt es keine Blocker-Prüfung (immer `false`, ein Hinweis im Log).
   * Liest nur den zwischengespeicherten Zustand und die übergebenen Objekte, nie die Datenbank (der Aufruf kommt aus einer Transaktion).
   */
  async isExternallyBlocked(taskId: Id, context: { task: Task; project: Project }): Promise<boolean> {
    const { task, project } = context;
    if (this.deps.config.intakePollMs <= 0) {
      if (this.noteOnce("external-blockers-off")) {
        this.deps.log.info("Ticket-Annahme ist abgeschaltet (QUINE_INTAKE_POLL_MS=0): externe Blocker werden nicht geprüft");
      }
      return false;
    }
    if (task.source.kind !== "tracker" || !project.trackerPlugin) return false;
    if (!this.deps.trackers.get(project.trackerPlugin)?.listBlockers) return false;
    if (!this.synced.has(taskId)) return true;
    return ((await this.load()).externalBlockers[taskId]?.length ?? 0) > 0;
  }

  /**
   * Nur lesend (Export, Entscheidung 0024): der aktuelle Zustand aus `intake.json` zu den gegebenen Aufgaben und Projekten.
   * Wartet auf die Warteschlange, damit nichts Angenommenes fehlt; verändert nichts. `since` je Projekt, alles andere je Aufgabe
   * (`planIds`: Pläne der Aufgabe, zu denen `planCommentAt` und Schlüssel in `reported` gehören).
   */
  async exportState(scope: { tasks: readonly { id: Id; planIds: readonly Id[] }[]; projectIds: readonly Id[] }): Promise<IntakeExport> {
    await this.chain;
    const state = await this.load();
    const since: Record<Id, string> = {};
    for (const id of scope.projectIds) if (state.since[id] !== undefined) since[id] = state.since[id];
    const tasks: Record<Id, TaskIntakeExport> = {};
    for (const { id, planIds } of scope.tasks) {
      const own = new Set<Id>([id, ...planIds]);
      const mentions = (key: string): boolean => key.split(":").some((part) => own.has(part));
      const entry: TaskIntakeExport = {
        outbox: structuredClone(state.outbox.filter((e) => e.taskId === id)),
        reported: state.reported.filter(mentions),
        planCommentAt: Object.fromEntries(planIds.filter((p) => state.planCommentAt[p] !== undefined).map((p) => [p, state.planCommentAt[p] as string])),
        externalBlockers: [...(state.externalBlockers[id] ?? [])],
        ticketDeps: [...(state.ticketDeps[id] ?? [])],
        planExternal: [...(state.planExternal[id] ?? [])],
        ticketDone: [...(state.ticketDone[id] ?? [])],
        planDone: [...(state.planDone[id] ?? [])],
      };
      const empty = entry.outbox.length === 0 && entry.reported.length === 0 && Object.keys(entry.planCommentAt).length === 0 && entry.externalBlockers.length === 0 && entry.ticketDeps.length === 0 && entry.planExternal.length === 0 && entry.ticketDone.length === 0 && entry.planDone.length === 0;
      if (!empty) tasks[id] = entry;
    }
    return { since, tasks };
  }

  /**
   * Schreibend (Import, Entscheidung 0024): ergänzt den Zustand neu übernommener Aufgaben und den `since` neu übernommener
   * Projekte. Läuft in der Warteschlange (`chain`), nie daran vorbei. Vorhandenes wird nie überschrieben und nichts doppelt
   * eingetragen (Wiederholung ist harmlos); Fehler werden geworfen, nicht verschluckt.
   */
  async importState(input: { since: Record<Id, string>; tasks: Record<Id, TaskIntakeExport> }): Promise<void> {
    const run = this.chain.then(async () => {
      const state = await this.load();
      for (const [projectId, at] of Object.entries(input.since)) if (state.since[projectId] === undefined) state.since[projectId] = at;
      for (const [taskId, entry] of Object.entries(input.tasks)) {
        const have = new Set(state.outbox.map((e) => JSON.stringify(e)));
        for (const item of entry.outbox) {
          const key = JSON.stringify(item);
          if (have.has(key)) continue;
          have.add(key);
          // Je Aufgabe zählt nur der jüngste Status.
          if (item.kind === "status") state.outbox = state.outbox.filter((e) => !(e.taskId === taskId && e.kind === "status"));
          state.outbox.push(structuredClone(item));
        }
        for (const key of entry.reported) if (!state.reported.includes(key)) state.reported.push(key);
        for (const [planId, at] of Object.entries(entry.planCommentAt)) if (state.planCommentAt[planId] === undefined) state.planCommentAt[planId] = at;
        if (entry.externalBlockers.length > 0) state.externalBlockers[taskId] ??= [...entry.externalBlockers];
        if (entry.ticketDeps.length > 0) state.ticketDeps[taskId] ??= [...entry.ticketDeps];
        if (entry.planExternal.length > 0) state.planExternal[taskId] ??= [...entry.planExternal];
        if (entry.ticketDone.length > 0) state.ticketDone[taskId] ??= [...entry.ticketDone];
        if (entry.planDone.length > 0) state.planDone[taskId] ??= [...entry.planDone];
      }
      await this.save();
    });
    this.chain = run.catch(() => undefined);
    await run;
  }

  /**
   * Ist das Ticket der Abhängigkeit `depId` (Blocker von `taskId`) mit Grund „completed“ geschlossen? Nur lesend aus dem
   * Zwischenspeicher des Abgleichs, nie die Datenbank (der Aufruf kommt aus einer Transaktion). Vor dem ersten Abgleich nach dem
   * Start und bei abgeschalteter Annahme: `false` (fail closed).
   */
  isDependencyClosedCompleted(taskId: Id, depId: Id): boolean {
    return this.state?.ticketDone[taskId]?.includes(depId) ?? false;
  }

  /** Offene externe Blocker einer Aufgabe (für die API); leer ab dem Start des Laufs. */
  async externalBlockersOf(taskId: Id): Promise<string[]> {
    return [...((await this.load()).externalBlockers[taskId] ?? [])];
  }

  /**
   * Gleicht für jede Tracker-Aufgabe des Projekts im Status `new` bis `queued` die Blocker ab (auch ohne Treffer in `listIssues`).
   * Tracker-Aufrufe laufen nie in einer Transaktion. Gibt die Zahl der fehlgeschlagenen Aufgaben zurück; Fehler sind schon gemeldet.
   */
  private async syncDependencies(project: Project, tracker: TrackerProvider): Promise<number> {
    const listBlockers = tracker.listBlockers?.bind(tracker);
    if (!listBlockers) return 0;
    const read = this.deps.uow.read;
    let failed = 0;
    let candidates: Task[];
    try {
      candidates = (await read.tasks.list({ projectId: project.id })).filter(
        (t) => t.source.kind === "tracker" && t.source.externalId !== undefined && SYNCABLE.has(t.status),
      );
    } catch (error) {
      this.deps.reportError(error, "intake");
      return 1;
    }
    // Zuerst, was am längsten nicht abgeglichen wurde (nie abgeglichen = ganz vorn), dann die ältere Aufgabe.
    candidates.sort((a, b) => (this.synced.get(a.id) ?? 0) - (this.synced.get(b.id) ?? 0) || a.createdAt.localeCompare(b.createdAt));
    if (candidates.length > MAX_BLOCKER_CALLS) {
      if (this.noteOnce(`blocker-limit:${project.id}`)) {
        this.deps.reportError(new Error(`Projekt ${project.name}: höchstens ${MAX_BLOCKER_CALLS} Blocker-Abfragen je Durchlauf, die übrigen Aufgaben folgen in den nächsten Durchläufen`), "intake");
      }
      candidates = candidates.slice(0, MAX_BLOCKER_CALLS);
    }
    for (const task of candidates) {
      try {
        await this.syncTask(task, listBlockers);
      } catch (error) {
        failed++;
        this.deps.reportError(error, "intake");
      }
    }
    try {
      await this.cleanState();
    } catch (error) {
      this.deps.reportError(error, "intake");
    }
    return failed;
  }

  private async syncTask(task: Task, listBlockers: (externalId: string) => Promise<TrackerBlocker[]>): Promise<void> {
    const externalId = task.source.externalId as string;
    const blockers = await listBlockers(externalId); // Fehler: bisheriger Stand bleibt, nächster Durchlauf wiederholt
    const state = await this.load();
    const outcome = await this.deps.uow.run(async (tx) => {
      const current = await tx.tasks.get(task.id);
      if (!current || !SYNCABLE.has(current.status)) return undefined; // inzwischen gestartet: nichts mehr ändern
      const all = await tx.tasks.list();
      const mapped = mapBlockers(current, blockers, all);
      const merged = mergeDependsOn(current.id, current.dependsOn, state.ticketDeps[current.id] ?? [], mapped.deps);
      const cycle = findCycle(all, current.id, merged.dependsOn);
      if (cycle) return { current, mapped, cycle, merged, dependencies: [] as Task[] };
      const changed = merged.dependsOn.length !== current.dependsOn.length || merged.dependsOn.some((id, i) => id !== current.dependsOn[i]);
      if (changed) await tx.tasks.update(current.id, { dependsOn: merged.dependsOn });
      const dependencies = merged.dependsOn.map((id) => all.find((t) => t.id === id)).filter((t): t is Task => t !== undefined);
      return { current, mapped, cycle: undefined, merged, dependencies };
    });
    if (!outcome) return;
    const { current, mapped, merged } = outcome;
    if (outcome.cycle) {
      const names = blockers.map((b) => b.externalId).sort();
      const key = `cycle:${current.id}:${names.join(",")}`;
      await this.enqueue(async () => {
        const st = await this.load();
        if (st.reported.includes(key)) return;
        this.deps.reportError(new Error(`Abhängigkeiten zu ${externalId} ergeben einen Kreis und werden nicht übernommen`), "intake");
        this.once(st, key, { taskId: current.id, kind: "comment", value: withMarker(cycleComment(names), "cycle", current.id) });
        await this.save();
      });
      return;
    }
    await this.enqueue(async () => {
      const st = await this.load();
      if (mapped.external.length > 0) st.externalBlockers[task.id] = mapped.external;
      else delete st.externalBlockers[task.id];
      if (merged.ticketDeps.length > 0) st.ticketDeps[task.id] = merged.ticketDeps;
      else delete st.ticketDeps[task.id];
      const done = mapped.completed.filter((id) => merged.dependsOn.includes(id));
      if (done.length > 0) st.ticketDone[task.id] = done;
      else delete st.ticketDone[task.id];
      const completedSet = new Set(done);
      this.synced.set(task.id, this.deps.now().getTime());
      // Wartet die Aufgabe nur noch auf Abhängigkeiten, einmal je Stand ein Kommentar.
      if (current.status === "queued" || current.status === "approved") {
        const items = waitItems(current, outcome.dependencies, mapped.external, completedSet);
        if (items.length > 0) this.once(st, waitKey(current.id, items), { taskId: current.id, kind: "comment", value: withMarker(waitComment(items), "waiting", current.id) });
      } else if (current.status === "planning" && !this.planEarly(current.projectId)) {
        // Die Planung wartet (kein `deps.planEarly`): schon vor dem Plan sagen, worauf.
        const items = waitItems(current, outcome.dependencies, mapped.external, completedSet);
        if (items.length > 0) this.once(st, waitKey(current.id, items), { taskId: current.id, kind: "comment", value: withMarker(planWaitComment(items), "waiting", current.id) });
      }
      // Ein Blocker ist abgebrochen, abgelehnt oder fehlgeschlagen und weder per Ticket erfüllt noch ignoriert: einmal je Endzustand sagen, was zu tun ist.
      for (const dep of outcome.dependencies) {
        if (!IGNORABLE.has(dep.status) || completedSet.has(dep.id) || (current.ignoredDependencies ?? []).includes(dep.id)) continue;
        this.once(st, `dep-ended:${current.id}:${dep.id}:${dep.status}`, { taskId: current.id, kind: "comment", value: withMarker(dependencyEndedComment(dependencyRef(current, dep), dep.status), "dependency-ended", current.id) });
      }
      await this.save();
    });
    await this.checkStalePlan(current);
  }

  private planEarly(projectId: Id): boolean {
    return this.deps.planEarly?.(projectId) ?? false;
  }

  // ---- Veralteter Plan (Nachtrag zu Entscheidung 0020) ---------------------------

  /**
   * Wurde eine Abhängigkeit oder ein externer Blocker erst nach dem Plan erledigt, ersetzt `replan` den Plan einer noch nicht
   * gebauten Aufgabe (`awaiting-approval`, `approved`, `queued`) und das Ticket bekommt einen Kommentar, einmal je Stand.
   * Ab `running` ändert sich nichts. `justIgnored`: gerade ignorierte Abhängigkeiten, falls der Verlauf den Zeitpunkt nicht kennt. Gibt `true` zurück, wenn neu geplant wird. Nicht aus der Warteschlange (`chain`) aufrufen.
   */
  async checkStalePlan(task: Task, justIgnored: readonly Id[] = []): Promise<boolean> {
    const found = await this.replanIfStale(task.id, justIgnored);
    if (!found) return false;
    await this.enqueue(async () => {
      this.queueReplanComment(await this.load(), found);
      await this.save();
    });
    return true;
  }

  /** Prüft und ersetzt den Plan in einer Transaktion: Status und Läufe werden dort gelesen, damit kein Start dazwischenkommt. */
  private async replanIfStale(taskId: Id, justIgnored: readonly Id[] = []): Promise<ReplanFound | undefined> {
    const state = await this.load();
    const found = await this.deps.uow.run(async (tx, out) => {
      const task = await tx.tasks.get(taskId);
      if (!task || !REPLANNABLE.has(task.status)) return undefined;
      const runs = await tx.runs.list({ taskId });
      // Ein Lauf ist unterwegs (auch nur beansprucht) oder es gab schon einen Bau (z. B. Reparatur nach roter CI): nicht anfassen.
      if (runs.some((r) => IN_PROGRESS.has(r.status) || r.phase === "build")) return undefined;
      const plan = (await tx.plans.list({ taskId })).at(-1);
      if (!plan) return undefined;
      const planFinishedAt = runs
        .filter((r) => r.phase === "plan" && r.status === "succeeded" && r.finishedAt !== undefined)
        .map((r) => r.finishedAt as string)
        .sort()
        .at(-1);
      const dependencies: Task[] = [];
      for (const id of task.dependsOn) {
        const dependency = await tx.tasks.get(id);
        if (dependency) dependencies.push(dependency);
      }
      // Externe Blocker zählen erst, wenn sie seit dem Start abgeglichen wurden (sonst wäre „nicht mehr offen“ nur ein leerer Speicher).
      const openExternal = this.synced.has(taskId) ? (state.externalBlockers[taskId] ?? []) : (state.planExternal[taskId] ?? []);
      const ticketCompleted = new Set(state.ticketDone[taskId] ?? []);
      // Ignoriert nach dem Plan: Eintrag im Verlauf mit `at` nach dem Plan-Lauf; fehlt der Eintrag, gilt der Rückfall `justIgnored`.
      const own = task.ignoredDependencies ?? [];
      const ignoredAfterPlan = new Set<Id>(justIgnored.filter((id) => own.includes(id)));
      if (planFinishedAt !== undefined && own.length > 0) {
        let entries: IgnoredEntry[] = [];
        try {
          entries = (await this.deps.ignoreLog?.list(taskId)) ?? [];
        } catch {
          entries = [];
        }
        const planAt = Date.parse(planFinishedAt);
        for (const e of entries) if (own.includes(e.dependencyId) && Date.parse(e.at) > planAt) ignoredAfterPlan.add(e.dependencyId);
      }
      const reason = stalePlanReason({ dependencies, planFinishedAt, planExternal: state.planExternal[taskId] ?? [], openExternal, ticketCompleted, planTicketCompleted: state.planDone[taskId] ?? [], ignoredAfterPlan });
      if (!reason) return undefined;
      const isIgnored = (d: Task): boolean => d.status !== "done" && ignoredAfterPlan.has(d.id);
      const merged = reason.dependencies.filter((d) => !isIgnored(d)).map((d) => dependencyRef(task, d)).sort();
      const ignored = reason.dependencies.filter(isIgnored).map((d) => dependencyRef(task, d)).sort();
      const closed = reason.external.map((id) => shortRef(id, task.source.externalId)).sort();
      const trigger = [...merged, ...ignored, ...closed].join(", ");
      await this.deps.workflow.apply(tx, taskId, "replan", out, `Plan veraltet: ${trigger}`);
      // Der ersetzte Plan gilt nicht mehr, auch wenn er freigegeben war (sonst zählt er für `retry` und den Build weiter).
      await tx.plans.update(plan.id, { approval: { by: "system", at: this.deps.now().toISOString(), decision: "rejected", comment: `veraltet: ${trigger}` } });
      return { task, planId: plan.id, merged, closed, ignored, trigger: replanTrigger(reason) };
    });
    if (found) {
      // Der neue Plan hat neue offene Blocker; `planExternal` gilt nur für den ersetzten.
      delete state.planExternal[taskId];
      delete state.planDone[taskId];
    }
    return found;
  }

  private queueReplanComment(state: IntakeState, found: ReplanFound): void {
    const { task, planId, merged, closed, ignored, trigger } = found;
    this.once(state, `replan:${task.id}:${planId}:${trigger}`, { taskId: task.id, kind: "comment", value: withMarker(replanComment({ merged, closed, ignored }), "replan", task.id) });
  }

  /** Eine Abhängigkeit ist erledigt: Aufgaben, die davon abhängen und schon einen Plan haben, neu planen lassen (auch ohne Ticket-Abgleich). */
  private async replanDependents(dependencyId: Id): Promise<void> {
    const all = await this.deps.uow.read.tasks.list();
    for (const task of all) {
      if (!task.dependsOn.includes(dependencyId) || !REPLANNABLE.has(task.status)) continue;
      const found = await this.replanIfStale(task.id);
      if (!found) continue;
      // Wir laufen schon in der Warteschlange: nicht erneut einreihen, sonst warten wir auf uns selbst.
      this.queueReplanComment(await this.load(), found);
    }
  }

  /** Räumt Einträge für Aufgaben auf, die laufen, erledigt oder verschwunden sind. */
  private async cleanState(): Promise<void> {
    const state = await this.load();
    const ids = new Set(PER_TASK_LISTS.flatMap((field) => Object.keys(state[field])));
    if (ids.size === 0) return;
    const gone: Id[] = [];
    for (const id of ids) {
      const task = await this.deps.uow.read.tasks.get(id);
      if (!task || SETTLED_OR_RUNNING.has(task.status)) gone.push(id);
    }
    if (gone.length === 0) return;
    await this.enqueue(async () => {
      const st = await this.load();
      for (const id of gone) {
        for (const field of PER_TASK_LISTS) delete st[field][id];
      }
      await this.save();
    });
  }

  private noteOnce(key: string): boolean {
    if (this.noted.has(key)) return false;
    this.noted.add(key);
    return true;
  }

  // ---- Freigabe und Ablehnung per Label (Entscheidung 0018, Baustein B) -------

  /** `approvers` des Plugins; `undefined` bei ungültigem Wert (dann darf niemand), einmal gemeldet. */
  private approversOf(pluginName: string): string[] | undefined {
    const approvers = parseApprovers(this.deps.trackers.configOf(pluginName)?.["approvers"]);
    if (approvers === undefined && this.noteOnce(`approvers-invalid:${pluginName}`)) {
      this.deps.reportError(new Error(`Konfiguration approvers von ${pluginName} ist ungültig (erwartet: Liste von Logins): niemand darf per Label freigeben`), "intake");
    }
    return approvers;
  }

  /** `requesters` des Plugins; `undefined` bei ungültigem Wert (dann darf niemand), einmal gemeldet. */
  private requestersOf(pluginName: string): string[] | undefined {
    const requesters = parseRequesters(this.deps.trackers.configOf(pluginName)?.["requesters"]);
    if (requesters === undefined && this.noteOnce(`requesters-invalid:${pluginName}`)) {
      this.deps.reportError(new Error(`Konfiguration requesters von ${pluginName} ist ungültig (erwartet: Liste von Logins): niemand darf Quine Aufgaben geben`), "intake");
    }
    return requesters;
  }

  /**
   * Darf der Login im Ticket handeln? Mit Konto (Identität des Trackers + Login) zählt das Recht im Projekt, ein gesperrter
   * Benutzer darf nichts, `by` ist die Benutzer-ID; die Listen gelten dann nicht. Ohne Konto: `list` der Tracker-Konfiguration
   * (`approvers` bzw. `requesters`), `by` ist `github:<login>`.
   */
  /** Eintrag im Audit-Log zu einer Handlung per Label im Ticket (wirft nie). `by` ist die Benutzer-ID oder `github:<login>`. */
  private async auditLabel(project: Project, login: string, by: string, action: string, result: AuditResult, target: { type: string; id: string }, detail?: string): Promise<void> {
    await this.deps.audit?.record({ actor: ticketActor(login, by), action, projectId: project.id, target, result, ...(detail === undefined ? {} : { detail }) });
  }

  private async mayAct(project: Project, pluginName: string, login: string, right: Right, list: "approvers" | "requesters"): Promise<{ allowed: boolean; by: string; account: boolean }> {
    const identity = (await this.deps.identities?.resolve(pluginName, login, project.id)) ?? { kind: "none" as const };
    if (identity.kind === "user") return { allowed: !identity.disabled && identity.can(right), by: identity.userId, account: true };
    const names = list === "approvers" ? this.approversOf(pluginName) : this.requestersOf(pluginName);
    const allowed = list === "approvers" ? mayDecide(names, login) : names !== undefined && (names.length === 0 || (login !== "" && names.includes(login.toLowerCase())));
    return { allowed, by: `github:${login}`, account: false };
  }

  /**
   * Darf ein neues Issue angenommen werden (`requesters`)? Leere Liste: ja. Sonst zählt, wer das Label `intakeLabel` zuletzt gesetzt hat.
   * Fehlt das Ereignis, wird geworfen (`since` bleibt, nächster Durchlauf versucht es erneut). Abweisung: einmal je Issue und Login ein Kommentar.
   */
  private async admitNew(project: Project, pluginName: string, tracker: TrackerProvider, issue: TrackerIssue): Promise<boolean> {
    const requesters = this.requestersOf(pluginName);
    // Mit Konten (auth-Plugin) muss der Setzer auch bei leerer Liste bekannt sein: Betrachter und Gesperrte werden abgewiesen.
    const accounts = this.deps.identities?.applies(pluginName) === true;
    if (requesters !== undefined && requesters.length === 0 && !(accounts && typeof tracker.listLabelEvents === "function")) return true;
    if (typeof tracker.listLabelEvents !== "function") {
      if (this.noteOnce(`requesters-no-events:${pluginName}`)) {
        this.deps.reportError(new Error(`Tracker-Plugin ${pluginName} hat listLabelEvents nicht: mit gesetzter Liste requesters darf niemand Quine Aufgaben geben`), "intake");
      }
      return false;
    }
    const by = latestAddedBy(await tracker.listLabelEvents(issue.externalId, {}), project.intakeLabel);
    if (!by) throw new Error(`Label-Ereignis zu ${issue.externalId} noch nicht abrufbar, nächster Durchlauf versucht es erneut`);
    return this.admitBy(project, pluginName, tracker, issue, by, `denied-intake:${issue.externalId}:${by.actor.toLowerCase()}`);
  }

  /**
   * Prüft den Setzer des Annahme-Labels gegen `requesters` (gemeinsam für neue Issues und die Neuannahme). Abweisung: Warnung im Log
   * und einmal je Schlüssel ein Kommentar ins Ticket.
   */
  private async admitBy(project: Project, pluginName: string, tracker: TrackerProvider, issue: TrackerIssue, by: { actor: string; at: string }, key: string): Promise<boolean> {
    const requester = await this.mayAct(project, pluginName, by.actor, "task.create", "requesters");
    await this.auditLabel(project, by.actor, requester.by, "task.create", requester.allowed ? "ok" : "denied", { type: "issue", id: issue.externalId }, `Label ${project.intakeLabel}`);
    if (requester.allowed) return true;
    this.deps.log.warn("Issue nicht angenommen: Setzer des Labels darf Quine keine Aufgaben geben", { externalId: issue.externalId, login: by.actor });
    if (!(await this.load()).reported.includes(key)) {
      await tracker.comment(issue.externalId, withMarker(deniedIntakeComment(by.actor), "denied-intake", issue.externalId));
      await this.remember(key);
    }
    return false;
  }

  /**
   * Neuannahme: Die jüngste Aufgabe zum Issue ist `failed` oder `cancelled`. Wurde `intakeLabel` nach ihrem Ende (`updatedAt`) neu gesetzt,
   * entsteht eine neue Aufgabe (gleiche `externalId`, ohne Zähler der alten); die alte bleibt im Verlauf, das Ticket bekommt einen
   * Kommentar mit Verweis. Mit `requesters` zählt, wer das Label gesetzt hat. Label-Ereignisse werden nur geholt, wenn das Issue nach dem
   * Ende geändert wurde und seit der letzten Prüfung (im Speicher) eine neue Änderung vorliegt; ohne Treffer bleibt alles still.
   */
  private async reintake(project: Project, pluginName: string, tracker: TrackerProvider, issue: TrackerIssue, task: Task): Promise<void> {
    if (typeof tracker.listLabelEvents !== "function") return;
    const endedAt = task.updatedAt;
    if (!(Date.parse(issue.updatedAt) > Date.parse(endedAt))) return;
    if (this.reintakeChecked.get(task.id) === issue.updatedAt) return;
    const events = await tracker.listLabelEvents(issue.externalId, { since: endedAt }); // Fehler: kein Merker, nächste Runde wiederholt
    const by = latestAddedAfter(events, project.intakeLabel, endedAt);
    if (!by) {
      this.reintakeChecked.set(task.id, issue.updatedAt);
      return; // das Label stand schon vor dem Ende (oder wurde wieder entfernt)
    }
    if (!(await this.admitBy(project, pluginName, tracker, issue, by, `denied-intake:${issue.externalId}:${by.actor.toLowerCase()}:${by.at}`))) {
      this.reintakeChecked.set(task.id, issue.updatedAt);
      return;
    }
    const { title, body } = taskFromIssue(issue);
    const created = await this.deps.uow.run(async (tx, out) => {
      const latest = latestTaskFor(await tx.tasks.list({ projectId: project.id }), issue.externalId);
      // Parallel schon neu angelegt oder neu gestartet: nichts mehr tun.
      if (!latest || latest.id !== task.id || (latest.status !== "failed" && latest.status !== "cancelled")) return undefined;
      return this.deps.tasks.createTaskFrom(tx, out, { projectId: project.id, title, body, priority: priorityFromLabels(issue.labels), dependsOn: [], createdBy: "system" }, {
        kind: "tracker",
        externalId: issue.externalId,
        url: issue.url,
      });
    });
    if (!created) return;
    await this.deps.splits?.noteIntake(created.id, { body: issue.body, labels: issue.labels });
    this.deps.log.info("Issue erneut angenommen: neues Label nach dem Ende der Aufgabe", { externalId: issue.externalId, oldTaskId: task.id, taskId: created.id, login: by.actor });
    await this.enqueue(async () => {
      const state = await this.load();
      // Ein noch nicht gesendeter Hinweis „Neu starten“ der alten Aufgabe ist überholt.
      state.outbox = state.outbox.filter((e) => e.taskId !== task.id);
      const base = this.deps.config.webPublicUrl;
      const text = `Dieses Ticket wurde erneut angenommen: neue Aufgabe ${base}/tasks/${created.id} (die bisherige Aufgabe ${base}/tasks/${task.id} bleibt im Verlauf).`;
      this.once(state, `reintake:${task.id}`, { taskId: created.id, kind: "comment", value: withMarker(text, "reintake", created.id) });
      await this.save();
      await this.flush();
    });
  }

  /** Entfernt die Entscheidungs-Labels: `setStatus` mit dem aktuellen Status lässt nur das Status-Label stehen. */
  private removeLabels(tracker: TrackerProvider, task: Task): Promise<void> {
    return tracker.setStatus(task.source.externalId ?? "", task.status);
  }

  private async decideByLabel(project: Project, pluginName: string, tracker: LabelDecisionTracker, issue: TrackerIssue): Promise<void> {
    const present = issue.labels.filter((l) => DECISION_LABELS.includes(l));
    if (present.length === 0) return;
    const read = this.deps.uow.read;
    const task = latestTaskFor(await read.tasks.list({ projectId: project.id }), issue.externalId);
    if (!task) return;
    const first = present[0] as string;
    if (task.status !== "awaiting-approval") {
      this.warnLabel(task, task.status, first, `Aufgabe ist nicht in awaiting-approval (Status ${task.status})`);
      await this.removeLabels(tracker, task);
      return;
    }
    const plan = (await read.plans.list({ taskId: task.id })).at(-1);
    if (!plan) {
      this.warnLabel(task, "no-plan", first, "es gibt keinen Plan");
      return;
    }
    if (plan.approval) return; // schon entschieden: nichts zu tun
    // Der Zeitpunkt kommt aus dem Zustand des Servers (Plan-Kommentar erfolgreich gesendet), nicht aus dem Ticket: Markierungen im Ticket kann jeder fälschen.
    const planAt = (await this.load()).planCommentAt[plan.id];
    if (planAt === undefined) {
      // älterer Plan oder Kommentar noch nicht gesendet: nicht per Label entscheiden, den Kommentar nachholen (Labels davor gelten nicht).
      // Bleibt er liegen (Tracker-Fehler), steht der Grund nach mehr als einer Runde in der Timeline.
      this.warnLabel(task, plan.id, first, "kein Plan-Kommentar gesendet (Zeitpunkt unbekannt)");
      await this.backfillPlanComment(project, tracker, task);
      return;
    }
    const events = await tracker.listLabelEvents(issue.externalId, { since: planAt });
    const { winner, unseen } = pickDecision(events, planAt, present);
    if (!winner) {
      if (unseen.length > 0) throw new Error(`Label-Ereignis zu ${issue.externalId} noch nicht abrufbar, nächster Durchlauf versucht es erneut`);
      this.warnLabel(task, plan.id, first, "vor dem Plan gesetzt oder wieder entfernt");
      await this.removeLabels(tracker, task); // gilt nicht: vor dem Plan gesetzt oder wieder entfernt
      return;
    }
    const login = winner.actor;
    const decider = await this.mayAct(project, pluginName, login, "plan.approve", "approvers");
    const planAction = winner.label === DECISION_LABELS[0] ? "plan.approve" : "plan.reject";
    if (!decider.allowed) {
      await this.auditLabel(project, login, decider.by, planAction, "denied", { type: "plan", id: plan.id }, `Label ${winner.label}, Aufgabe ${task.id}`);
      this.warnLabel(task, plan.id, winner.label, `${login} ist nicht berechtigt`);
      const key = `denied:${task.id}:${plan.id}:${login.toLowerCase()}`;
      if (!(await this.load()).reported.includes(key)) {
        // Bewusst mit @: Der Betroffene soll es erfahren.
        await tracker.comment(issue.externalId, withMarker(`@${safeLogin(login)} darf nicht freigeben.`, "denied", task.id, plan.id));
        await this.remember(key);
      }
      await this.removeLabels(tracker, task);
      return;
    }
    const by = decider.by;
    if (winner.label === DECISION_LABELS[0]) {
      this.infoLabel(task, winner.label, login);
      // Vorgabe des Betreibers: Kommentar vor/mit dem Label. Ein Lesefehler verhindert die Freigabe nicht.
      let comment: string | undefined;
      try {
        comment = approvalNote(await tracker.listComments(issue.externalId, { since: planAt }), login, planAt, winner.at);
      } catch (err) {
        this.deps.log.warn("Kommentare nicht lesbar: Freigabe ohne Vorgabe", { taskId: task.id, externalId: issue.externalId, error: err instanceof Error ? err.message : String(err) });
      }
      await this.decide(() => this.deps.tasks.approvePlan(plan.id, { by, ...(comment !== undefined ? { comment } : {}) }));
      await this.auditLabel(project, login, by, planAction, "ok", { type: "plan", id: plan.id }, `Label ${winner.label}, Aufgabe ${task.id}`);
      // Stufe suggest: Die Freigabe per Label ist eine bewusste Handlung im Ticket, der Lauf startet gleich.
      const after = await read.tasks.get(task.id);
      const decided = await read.plans.get(plan.id);
      if (after?.status === "approved" && decided?.approval?.by === by) await this.deps.tasks.startTask(task.id);
      return;
    }
    const reason = rejectionReason(await tracker.listComments(issue.externalId, { since: planAt }), login, planAt);
    if (reason === undefined) {
      this.warnLabel(task, plan.id, winner.label, "kein Ablehnungsgrund (Kommentar vor dem Label fehlt)");
      const key = `reason:${task.id}:${plan.id}:${login.toLowerCase()}:${winner.at}`;
      if (!(await this.load()).reported.includes(key)) {
        await tracker.comment(issue.externalId, withMarker(NO_REASON_HINT, "hint", task.id, plan.id));
        await this.remember(key);
      }
      await this.removeLabels(tracker, task);
      return;
    }
    this.infoLabel(task, winner.label, login);
    await this.decide(() => this.deps.tasks.rejectPlan(plan.id, { by, comment: reason }));
    await this.auditLabel(project, login, by, planAction, "ok", { type: "plan", id: plan.id }, `Label ${winner.label}, Aufgabe ${task.id}`);
  }

  /**
   * Neustart per Label `quine:neustart` (Entscheidung 0025): nur bei `failed`/`cancelled`, nur ein Label-Ereignis nach dem letzten
   * Statuswechsel (`task.updatedAt`, Zeitpunkt aus dem Server), Berechtigung wie bei der Freigabe. Ein Kommentar desselben Logins nach dem
   * Ende kommt als Hinweis in den Text der Aufgabe. Das Label wird danach entfernt; in anderen Status wird es nur entfernt.
   */
  private async restartByLabel(project: Project, pluginName: string, tracker: LabelDecisionTracker, issue: TrackerIssue): Promise<void> {
    if (!issue.labels.includes(LABEL_RESTART)) return;
    const read = this.deps.uow.read;
    const task = latestTaskFor(await read.tasks.list({ projectId: project.id }), issue.externalId);
    if (!task) return;
    if (task.status !== "failed" && task.status !== "cancelled") {
      this.warnLabel(task, task.status, LABEL_RESTART, `Aufgabe ist nicht in failed/cancelled (Status ${task.status})`);
      await this.removeLabels(tracker, task);
      return;
    }
    const endedAt = task.updatedAt;
    const events = await tracker.listLabelEvents(issue.externalId, { since: endedAt });
    const { winner, unseen } = pickRestart(events, endedAt);
    if (!winner) {
      if (unseen) throw new Error(`Label-Ereignis zu ${issue.externalId} noch nicht abrufbar, nächster Durchlauf versucht es erneut`);
      this.warnLabel(task, endedAt, LABEL_RESTART, "vor dem Ende der Aufgabe gesetzt oder wieder entfernt");
      await this.removeLabels(tracker, task); // gilt nicht: vor dem Ende gesetzt oder wieder entfernt
      return;
    }
    const login = winner.actor;
    const restarter = await this.mayAct(project, pluginName, login, "task.manage", "approvers");
    if (!restarter.allowed) {
      await this.auditLabel(project, login, restarter.by, "task.retry", "denied", { type: "task", id: task.id }, `Label ${LABEL_RESTART}`);
      this.warnLabel(task, endedAt, LABEL_RESTART, `${login} ist nicht berechtigt`);
      const key = `denied-restart:${task.id}:${endedAt}:${login.toLowerCase()}`;
      if (!(await this.load()).reported.includes(key)) {
        await tracker.comment(issue.externalId, withMarker(`@${safeLogin(login)} darf nicht neu starten.`, "denied-restart", task.id));
        await this.remember(key);
      }
      await this.removeLabels(tracker, task);
      return;
    }
    const note = restartNote(await tracker.listComments(issue.externalId, { since: endedAt }), login, endedAt);
    let current = task;
    this.infoLabel(task, LABEL_RESTART, login);
    try {
      current = await this.deps.tasks.retryTask(task.id, note);
      await this.auditLabel(project, login, restarter.by, "task.retry", "ok", { type: "task", id: task.id }, `Label ${LABEL_RESTART}`);
    } catch (error) {
      // Die Web-UI war schneller: Die Aufgabe ist schon nicht mehr in failed/cancelled.
      if (!(error instanceof InvalidTransitionError)) throw error;
      current = (await read.tasks.get(task.id)) ?? task;
    }
    await this.removeLabels(tracker, current);
  }

  /**
   * Pause per Label `quine:pause`: Label vorhanden → Aufgabe pausieren (Urheber `github:<login>` aus dem jüngsten `added`-Ereignis,
   * Rechte wie bei den anderen Labels über `approvers`); Label fehlt und die Pause stammt vom Label → fortsetzen. Eine Pause per
   * Web bleibt trotz fehlendem Label. Das Label bleibt als Schalter stehen; Quine setzt und entfernt es nie.
   */
  private async pauseByLabel(project: Project, pluginName: string, tracker: LabelDecisionTracker, issue: TrackerIssue): Promise<void> {
    const read = this.deps.uow.read;
    const pauses = this.deps.pauses;
    if (!pauses) return;
    const task = latestTaskFor(await read.tasks.list({ projectId: project.id }), issue.externalId);
    if (!task) return;
    const entry = pauses.get(task.id);
    if (!issue.labels.includes(LABEL_PAUSE)) {
      if (entry?.via === "label") {
        await this.deps.tasks.resumeTask(task.id);
        await this.deps.audit?.record({ actor: SYSTEM_AUDIT_ACTOR, action: "task.resume", projectId: project.id, target: { type: "task", id: task.id }, result: "ok", detail: `Label ${LABEL_PAUSE} entfernt` });
      }
      return;
    }
    if (entry) return; // schon pausiert (per Label oder Web)
    if (task.status === "done" || task.status === "cancelled") {
      this.warnLabel(task, task.status, LABEL_PAUSE, `Aufgabe ist im Endzustand (Status ${task.status})`);
      return;
    }
    const events = await tracker.listLabelEvents(issue.externalId, {});
    const { winner, unseen } = pickDecision(events, new Date(0).toISOString(), [LABEL_PAUSE]);
    if (!winner) {
      if (unseen.length > 0) throw new Error(`Label-Ereignis zu ${issue.externalId} noch nicht abrufbar, nächster Durchlauf versucht es erneut`);
      return;
    }
    const login = winner.actor;
    const pauser = await this.mayAct(project, pluginName, login, "task.manage", "approvers");
    if (!pauser.allowed) {
      await this.auditLabel(project, login, pauser.by, "task.pause", "denied", { type: "task", id: task.id }, `Label ${LABEL_PAUSE}`);
      this.warnLabel(task, winner.at, LABEL_PAUSE, `${login} ist nicht berechtigt`);
      const key = `denied-pause:${task.id}:${winner.at}:${login.toLowerCase()}`;
      if (!(await this.load()).reported.includes(key)) {
        await tracker.comment(issue.externalId, withMarker(`@${safeLogin(login)} darf nicht pausieren.`, "denied-pause", task.id));
        await this.remember(key);
      }
      return;
    }
    this.infoLabel(task, LABEL_PAUSE, login);
    await this.deps.tasks.pauseTask(task.id, `github:${login}`, "label");
    await this.auditLabel(project, login, pauser.by, "task.pause", "ok", { type: "task", id: task.id }, `Label ${LABEL_PAUSE}`);
  }

  // ---- Klärung im Ticket (Entscheidung 0034, Baustein A) ------------------------

  /** Wer darf im Ticket antworten? `requesters` und `approvers` der Tracker-Konfiguration; beide leer oder ungültig: niemand (fail closed). */
  private answerPolicy(pluginName: string, projectId: Id): AnswerPolicy {
    const config = this.deps.trackers.configOf(pluginName);
    const lists = ["requesters", "approvers"].map((key) => parseApprovers(config?.[key]) ?? []);
    const bots = parseApprovers(config?.["botLogins"]) ?? [];
    const sharedAccount = SHARED_DEF !== undefined && this.deps.settings?.resolve(SHARED_DEF, projectId).value === true;
    return { allowed: [...new Set(lists.flat())], bots, ...(sharedAccount ? { sharedAccount } : {}) };
  }

  /**
   * Antworten im Ticket auswerten: nur in `waiting-for-info`, nur Kommentare ab der Frage. Berechtigung, Ausschluss von Quine selbst, Bots
   * und Kommentaren mit Marker, Befehle und Entschärfung stehen in `Clarifications.processTicketComments`.
   */
  private async answerByComment(project: Project, pluginName: string, tracker: LabelDecisionTracker, issue: TrackerIssue): Promise<void> {
    const clarifications = this.deps.clarifications;
    if (!clarifications) return;
    const task = (await this.deps.uow.read.tasks.list({ projectId: project.id })).find((t) => t.source.kind === "tracker" && t.source.externalId === issue.externalId);
    if (!task || (task.status !== "waiting-for-info" && !(await clarifications.watchesObjections(task.id, task.status)))) return;
    await this.pullAnswers(task, pluginName, tracker);
  }

  /**
   * Autoren der Kommentare mit Konto → dürfen sie antworten (`task.answer`)? Ohne Bots und ohne Kommentare mit Quine-Markierung
   * (Quines eigenes Konto prüft Clarifications selbst); Logins ohne Konto fehlen (dann gelten die Listen).
   */
  private async accountsAnswering(task: Task, pluginName: string, comments: readonly TrackerComment[], bots: readonly string[]): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    const identities = this.deps.identities;
    if (!identities?.applies(pluginName)) return result;
    for (const c of comments) {
      const login = c.author.toLowerCase();
      if (login === "" || result.has(login) || isBotLogin(c.author, bots) || hasQuineMarker(c.body)) continue;
      const identity = await identities.resolve(pluginName, c.author, task.projectId);
      if (identity.kind === "user") result.set(login, !identity.disabled && identity.can("task.answer"));
    }
    return result;
  }

  /** Holt die Kommentare der Aufgabe und wertet sie aus (auch für Frist und Erinnerung: Antworten gewinnen). */
  async pullAnswers(task: Task, pluginName: string, tracker: LabelDecisionTracker): Promise<void> {
    const clarifications = this.deps.clarifications;
    const externalId = task.source.externalId;
    if (!clarifications || externalId === undefined) return;
    const comments = await tracker.listComments(externalId, {});
    const policy = this.answerPolicy(pluginName, task.projectId);
    const byLogin = await this.accountsAnswering(task, pluginName, comments, policy.bots);
    const withAccounts: AnswerPolicy = {
      ...policy,
      ...(byLogin.size > 0 ? { byLogin } : {}),
      onDenied: (c) => this.postComment(task.id, `denied-answer:${task.id}:${c.id}`, withMarker(`@${safeLogin(c.author)} darf nicht antworten.`, "denied-answer", task.id)),
    };
    await clarifications.processTicketComments(task, comments, withAccounts, async (by) => {
      const cancel = this.deps.cancelTask;
      if (cancel) await cancel(task.id, `abgebrochen per Kommentar (${by})`);
    });
  }

  /** Für den Takt der Klärung: Kommentare der Aufgabe jetzt holen und auswerten. Ohne Ticket oder ohne `listComments`: nichts. */
  async pullAnswersFor(taskId: Id): Promise<void> {
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task || task.source.kind !== "tracker" || task.source.externalId === undefined) return;
    const project = await this.deps.uow.read.projects.get(task.projectId);
    if (!project?.trackerPlugin) return;
    const tracker = this.deps.trackers.get(project.trackerPlugin);
    if (!tracker || !supportsLabelDecision(tracker)) return;
    await this.pullAnswers(task, project.trackerPlugin, tracker);
  }

  /** Kommentar ins Ticket, einmal je `key` (auch nach Neustart). Gesendet wird über die Warteschlange. */
  postComment(taskId: Id, key: string, body: string): Promise<void> {
    return this.enqueue(async () => {
      const state = await this.load();
      this.once(state, key, { taskId, kind: "comment", value: body });
      await this.save();
      await this.flush();
    });
  }

  /** Wendet eine Entscheidung an; ist der Plan schon entschieden (Web-UI war schneller), gilt das als erledigt. */
  private async decide(apply: () => Promise<unknown>): Promise<void> {
    try {
      await apply();
    } catch (error) {
      if (error instanceof ApiError && error.code === "plan_already_decided") return;
      throw error;
    }
  }

  private remember(key: string): Promise<void> {
    return this.enqueue(async () => {
      const state = await this.load();
      if (!state.reported.includes(key)) state.reported.push(key);
      await this.save();
    });
  }

  // ---- Rückmeldung ------------------------------------------------------

  private enqueue(job: () => Promise<void>): Promise<void> {
    const run = this.chain.then(job).catch((error: unknown) => this.deps.reportError(error, "intake"));
    this.chain = run;
    return run;
  }

  private async onStatus(taskId: Id, status: TaskStatus, via?: string): Promise<void> {
    const read = this.deps.uow.read;
    if (status === "done") {
      // Gemergt trotz früherem Fehlschlag (`failed` → `done`): Ein noch nicht gesendeter Hinweis „Neu starten“ ist überholt (vor dem flush).
      const hint = marker("restart-hint", taskId);
      const pending = await this.load();
      pending.outbox = pending.outbox.filter((e) => !(e.taskId === taskId && e.kind === "comment" && e.value.includes(hint)));
      // Läuft auch für Aufgaben ohne Ticket und ohne Abgleich: Wer davon abhängt und schon einen Plan hat, plant neu.
      await this.replanDependents(taskId);
      await this.save();
      await this.flush();
    }
    const task = await read.tasks.get(taskId);
    if (!task || task.source.kind !== "tracker" || task.source.externalId === undefined) return;
    const project = await read.projects.get(task.projectId);
    if (!project?.trackerPlugin) return;
    if (await this.isSuperseded(task)) return; // eine neuere Aufgabe zum Ticket: ihr Status-Label darf nicht überschrieben werden
    const state = await this.load();
    // Plan fertig: merken, auf welche externen Blocker er gewartet hat (nur dann kann ein späteres Schließen ihn veralten lassen).
    if (via === "plan-ready") {
      const open = state.externalBlockers[taskId] ?? [];
      if (open.length > 0) state.planExternal[taskId] = [...open];
      else delete state.planExternal[taskId];
      const doneNow = state.ticketDone[taskId] ?? [];
      if (doneNow.length > 0) state.planDone[taskId] = [...doneNow];
      else delete state.planDone[taskId];
    }
    // Je Aufgabe zählt nur der jüngste Status.
    const old = state.outbox.findIndex((e) => e.taskId === taskId && e.kind === "status");
    if (old >= 0) state.outbox.splice(old, 1);
    state.outbox.push({ taskId, kind: "status", value: status });
    await this.queueExtras(task, status, state, this.deps.trackers.get(project.trackerPlugin));
    await this.save();
    await this.flush();
    if (this.deps.afterStatus) {
      try {
        await this.deps.afterStatus(taskId, status);
      } catch (error) {
        this.reportThrottled(`ticket-status:${taskId}`, error);
      }
    }
  }

  /** Gibt es zum Ticket der Aufgabe eine jüngere Aufgabe (Neuannahme)? Dann gehen Rückmeldungen der älteren nicht mehr ans Ticket. */
  private async isSuperseded(task: Task): Promise<boolean> {
    if (task.source.kind !== "tracker" || task.source.externalId === undefined) return false;
    const latest = latestTaskFor(await this.deps.uow.read.tasks.list({ projectId: task.projectId }), task.source.externalId);
    return latest !== undefined && latest.id !== task.id;
  }

  /** Link zum Pull Request und Freigabe-Hinweis, je höchstens einmal. */
  private async queueExtras(task: Task, status: TaskStatus, state: IntakeState, tracker: TrackerProvider | undefined): Promise<void> {
    const read = this.deps.uow.read;
    if (status === "in-review") {
      const pr = latestPullRequest(await read.runs.list({ taskId: task.id }));
      const group = await this.deps.prGroups?.get(task);
      if (group !== undefined && group.members.length > 1) {
        // PR-Gruppe (Entscheidung 0039, Baustein B): das Ticket nennt alle PRs, je einen Link mit dem Repo im Titel
        for (const m of orderMembers(group.members)) this.once(state, `link:${task.id}:${m.url}`, { taskId: task.id, kind: "link", value: m.url, title: `${pullRequestTitle(task.title)} (${m.repoId})` });
      } else if (pr) this.once(state, `link:${task.id}:${pr.url}`, { taskId: task.id, kind: "link", value: pr.url, title: pullRequestTitle(task.title) });
    }
    if ((status === "failed" || status === "cancelled") && tracker !== undefined && supportsLabelDecision(tracker)) {
      // Einmal je Ende: `updatedAt` ist der Zeitpunkt des Statuswechsels, ein zweites Ende hat einen anderen.
      this.once(state, `restart-hint:${task.id}:${task.updatedAt}`, { taskId: task.id, kind: "comment", value: withMarker(`Neu starten mit dem Label \`${LABEL_RESTART}\``, "restart-hint", task.id) });
    }
    if (status === "awaiting-approval" || status === "approved") {
      const plan = (await read.plans.list({ taskId: task.id })).at(-1);
      if (status === "approved") {
        // Stufe „Vorschlag“: Der Mensch startet den Build. Hat die Freigabe per Label den Lauf schon gestartet, entfällt der Hinweis.
        if (task.status !== "approved") return;
        const text = withMarker(`Start nötig: ${this.deps.config.webPublicUrl}/tasks/${task.id}`, "start", task.id, plan?.id);
        this.once(state, `start:${task.id}:${plan?.id ?? status}`, { taskId: task.id, kind: "comment", value: text });
      } else if (plan) {
        if (!state.reported.includes(`approval:${task.id}:${plan.id}`)) {
          this.once(state, `approval:${task.id}:${plan.id}`, { taskId: task.id, kind: "comment", value: await this.planCommentFor(task, plan, tracker), planId: plan.id });
        }
      } else {
        this.deps.log.warn("Aufgabe wartet auf Freigabe, aber es gibt keinen Plan: kein Kommentar im Ticket", { taskId: task.id });
      }
    }
  }

  /** Text des Plan-Kommentars; mit Planprüfung: Bewertungen je Prüfer und Runde (nur, wenn der Zustand zu diesem Plan gehört). */
  private async planCommentFor(task: Task, plan: Plan, tracker: TrackerProvider | undefined, lateNote = ""): Promise<string> {
    const view = await this.deps.planReviews?.viewOf(task.id);
    const reviews = view?.planId === plan.id ? reviewsSection(view) : "";
    const clarified = (await this.deps.clarifications?.hasHistory(task.id)) ?? false;
    const project = this.deps.repos ? await this.deps.uow.read.projects.get(task.projectId) : undefined;
    const repos = project ? (await this.deps.repos?.claimRepos(project).catch(() => []))?.map((r) => r.id) ?? [] : [];
    let ownersSection = "";
    if (this.deps.owners) {
      try {
        const owned = project ?? (await this.deps.uow.read.projects.get(task.projectId));
        ownersSection = owned ? await this.deps.owners.planSection(owned, plan) : "";
      } catch (error) {
        this.deps.log.warn("Zuständige für den Plan-Kommentar nicht ermittelbar", { taskId: task.id, message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
      }
    }
    return planComment(plan, task, this.deps.config.webPublicUrl, tracker !== undefined && supportsLabelDecision(tracker), reviews, clarified, lateNote, repos, ownersSection);
  }

  private once(state: IntakeState, key: string, entry: OutboxEntry): void {
    if (state.reported.includes(key)) return;
    state.reported.push(key);
    state.outbox.push(entry);
  }

  /** Meldet einen Tracker-Fehler als `server.error`, aber je Schlüssel und Text nur einmal (erneut nach Änderung oder einer Stunde). */
  private reportThrottled(key: string, error: unknown): void {
    const message = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
    if (this.failures.shouldReport(key, message)) this.deps.reportError(error, "intake");
  }

  /** Arbeitet die Warteschlange ab; was scheitert, bleibt liegen und wird gemeldet. */
  private async flush(): Promise<void> {
    const state = await this.load();
    if (state.outbox.length === 0) return;
    const read = this.deps.uow.read;
    const rest: OutboxEntry[] = [];
    const skipFor = new Set<Id>(); // nach einem Fehler bleibt die Reihenfolge je Aufgabe erhalten
    for (const entry of state.outbox) {
      if (skipFor.has(entry.taskId)) {
        rest.push(entry);
        continue;
      }
      try {
        const task = await read.tasks.get(entry.taskId);
        const project = task ? await read.projects.get(task.projectId) : undefined;
        const externalId = task?.source.externalId;
        if (!task || !project?.trackerPlugin || externalId === undefined) {
          this.failures.recovered(outboxKey(entry)); // Aufgabe oder Tracker ist weg: nichts mehr zu melden
          continue;
        }
        if (await this.isSuperseded(task)) {
          this.failures.recovered(outboxKey(entry)); // Rückmeldung einer überholten Aufgabe: verwerfen
          continue;
        }
        const tracker = this.deps.trackers.get(project.trackerPlugin);
        if (!tracker) throw new Error(`Tracker-Plugin ${project.trackerPlugin} ist nicht geladen (oder kein tracker-Plugin)`);
        if (entry.kind === "status") await tracker.setStatus(externalId, entry.value);
        else if (entry.kind === "link") await tracker.link(externalId, entry.value, entry.title);
        else {
          await tracker.comment(externalId, entry.value);
          if (entry.planId !== undefined) state.planCommentAt[entry.planId] = this.deps.now().toISOString();
        }
        if (this.failures.recovered(outboxKey(entry))) {
          this.deps.log.info("Rückmeldung an den Tracker funktioniert wieder", { taskId: entry.taskId });
        }
      } catch (error) {
        this.reportThrottled(outboxKey(entry), error);
        skipFor.add(entry.taskId);
        rest.push(entry);
      }
    }
    // Einträge, die während der Aufrufe dazugekommen sind, gibt es nicht: alles läuft in `chain`.
    state.outbox = rest;
    await this.save();
  }

  // ---- Datei ------------------------------------------------------------

  private load(): Promise<IntakeState> {
    if (this.state) return Promise.resolve(this.state);
    // Gleichzeitige Aufrufe (Durchlauf, Scheduler, API) teilen sich ein Lesen, sonst ginge eine Änderung verloren.
    this.loading ??= this.read().then((state) => (this.state = state));
    return this.loading;
  }

  private async read(): Promise<IntakeState> {
    try {
      return parseState(JSON.parse(await readFile(this.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.deps.log.warn("intake.json ist beschädigt und wird ignoriert (Start ohne since)", { message: error instanceof Error ? error.message.split("\n")[0] : String(error) });
      }
      return emptyState();
    }
  }

  /** Atomar: in eine temporäre Datei schreiben, dann umbenennen. */
  private async save(): Promise<void> {
    if (!this.state) return;
    // Nur die letzten Einträge merken, die Datei soll nicht unbegrenzt wachsen.
    if (this.state.reported.length > 5000) this.state.reported = this.state.reported.slice(-5000);
    const planKeys = Object.keys(this.state.planCommentAt);
    if (planKeys.length > 5000) for (const key of planKeys.slice(0, planKeys.length - 5000)) delete this.state.planCommentAt[key];
    const noticeKeys = Object.keys(this.state.labelNotices);
    if (noticeKeys.length > 5000) for (const key of noticeKeys.slice(0, noticeKeys.length - 5000)) delete this.state.labelNotices[key];
    for (const field of PER_TASK_LISTS) {
      const keys = Object.keys(this.state[field]);
      if (keys.length > 5000) for (const key of keys.slice(0, keys.length - 5000)) delete this.state[field][key];
    }
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    await rename(tmp, this.file);
  }
}
