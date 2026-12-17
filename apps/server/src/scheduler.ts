import type { Id, Project, Run, StorageProvider, Task } from "@quine/plugin-sdk";
import { isDependencySatisfied } from "./dependencies.js";
import type { AutomationJob } from "./automations.js";
import type { LearnerJob } from "./learning.js";

/** Job-Arten = Phasen, die ein Worker übernehmen kann. */
export const JOB_KINDS = ["plan", "plan-review", "build", "review", "learner", "answerer", "analyze", "automation"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** Aufgabenstatus, in dem ein Lauf der jeweiligen Phase sinnvoll ist. */
const STATUS_FOR_KIND: Record<JobKind, Task["status"]> = { plan: "planning", "plan-review": "planning", build: "queued", review: "in-review", learner: "in-review", answerer: "planning", analyze: "in-review", automation: "in-review" };

/** Läufe, die Platz in `maxParallelRuns` belegen. Pausierte Läufe (`limit-paused`) tun das nicht. */
const OCCUPYING: ReadonlySet<Run["status"]> = new Set(["queued", "running"]);

/** Läufe, die eine Aufgabe „in Arbeit“ halten: Es wird kein zweiter Lauf für sie begonnen. */
const IN_PROGRESS: ReadonlySet<Run["status"]> = new Set(["queued", "running", "limit-paused"]);

/**
 * Wartet die Aufgabe auf einen offenen Blocker außerhalb von Quine (Entscheidung 0020)? Die Abfrage darf nicht in die Datenbank
 * schreiben oder lesen, sie kommt aus der Transaktion der Vergabe; die Aufgabe und ihr Projekt bekommt sie mit.
 */
export type ExternalBlocker = (taskId: Id, context: { task: Task; project: Project }) => boolean | Promise<boolean>;

/** Ist das Ticket der Abhängigkeit `dependencyId` (Blocker von `taskId`) mit Grund „completed“ geschlossen? Nur lesend, nie die Datenbank (Entscheidung 0028). */
export type DependencySatisfied = (taskId: Id, dependencyId: Id) => boolean;

/** Plant das Projekt schon vor den Abhängigkeiten (`deps.planEarly`)? */
export type PlanEarly = (projectId: Id) => boolean;

/** Ist das Projekt pausiert (`project.paused`)? Dann vergibt der Scheduler keine neuen Jobs für seine Aufgaben. */
export type IsPaused = (projectId: Id) => boolean;

/** Ist das Projekt für die Job-Art gerade außerhalb der Betriebszeit (`schedule.*`)? Dann vergibt der Scheduler keinen neuen Job dieser Art. */
export type IsClosed = (projectId: Id, kind: JobKind) => boolean;

/** Ist die einzelne Aufgabe pausiert (`TaskPauseStore`)? Dann vergibt der Scheduler keinen Job für sie. */
export type IsTaskPaused = (taskId: Id) => boolean;

/** Hat die Aufgabe offene Nacharbeit an ihrem PR (Konflikt, CI-Reparatur, Review-Nachbesserung, `main` nachziehen: ein anstehender Fix)? */
export type PrWork = (taskId: Id) => boolean | Promise<boolean>;

/** Belegung eines Workers laut seiner letzten Meldung (bis zu einer Minute alt); `undefined`, wenn unbekannt. */
export type WorkerLoad = (workerId: string | undefined) => { capacity: number; busy: number } | undefined;

/** Der Wert von `scheduler.reserveForPrWork` für das Projekt (Projektwert vor globalem Wert) */
export type ReserveForPrWork = (projectId: Id) => number;

/**
 * Wirksamer reservierter Platz: bei Kapazität 1 immer 0, sonst höchstens Kapazität − 1 (ein Platz bleibt immer für Planung und neue Builds).
 * `configured` ist der Wert der Einstellung (0 = aus).
 */
export function effectiveReserve(configured: number, capacity: number): number {
  if (capacity < 2) return 0;
  return Math.max(0, Math.min(Math.floor(configured), capacity - 1));
}

/** Gruppe in der Vergabereihenfolge: 0 = Nacharbeit an einem offenen PR, 1 = alles andere (Planung, neuer Build, …) */
export type Tier = 0 | 1;

/** Vergabereihenfolge: erst Nacharbeit, dann Priorität (0 = höchste), dann das Alter der Aufgabe. */
export function compareOrder(a: { tier: number; priority: number; createdAt: string }, b: { tier: number; priority: number; createdAt: string }): number {
  return a.tier - b.tier || a.priority - b.priority || a.createdAt.localeCompare(b.createdAt);
}

/** Erlaubte Worker des Projekts (`workers.allowed`); leere Liste = jeder Worker */
export type AllowedWorkers = (projectId: Id) => readonly string[];

/** Darf der Worker `workerId` Jobs des Projekts bekommen? Ohne Kennung (alter Worker) nur Projekte ohne Liste. */
export function workerMayServe(allowed: readonly string[], workerId: string | undefined): boolean {
  return allowed.length === 0 || (workerId !== undefined && allowed.includes(workerId));
}

export interface Candidate {
  task: Task;
  project: Project;
  kind: JobKind;
  /** Nur bei `review`: der Commit, der geprüft werden soll */
  commit?: string;
  /** Nur bei `plan-review`: Plan, Prüfer-Nummer und Runde (Entscheidung 0029, Baustein C) */
  planReview?: { planId: Id; variant?: number; critic: number; round: number };
  /** Nur bei `plan` mit mehreren aktiven Planern: Nummer (ab 1), Zahl der Planer und Runde (Entscheidung 0036, Baustein C) */
  planner?: PlannerJob;
  /** Nur bei `learner`: Lernlauf oder Vorschlags-Job des Projekts (Entscheidung 0033); `task` ist die System-Aufgabe des Projekts */
  learner?: LearnerJob;
  /** Nur bei `answerer`: Runde und Agent (ab 1) der automatischen Beantwortung (Entscheidung 0034, Baustein B) */
  answerer?: AnswererJob;
  /** Nur bei `analyze`: Analyse-Lauf des Projekts (Entscheidung 0043, Baustein C); `task` ist die System-Aufgabe des Projekts */
  analyze?: { kind: "analyze" };
  /** Nur bei `automation`: Automatisierung und Auslöser (Entscheidung 0047, Baustein A); `task` ist die System-Aufgabe des Projekts */
  automation?: AutomationJob;
}

/** Ein Planer-Job im Variantenmodus: Nummer des Planers (ab 1), Zahl der Planer, Runde */
export interface PlannerJob {
  number: number;
  of: number;
  round: number;
}

/** Woher der Scheduler weiß, ob der freigegebene Plan eine Zerlegung ist (Entscheidung 0040): Dann ist die Aufgabe „zerlegt“ und wird nie gebaut. */
export interface SplitSource {
  isSplitPlan(planId: Id): Promise<boolean>;
}

/** Woher der Scheduler weiß, ob mehrere Planer Varianten schreiben (Entscheidung 0036, Baustein C): `PlanVariants` des Servers. */
export interface PlanVariantsSource {
  /** Gilt für plan-Jobs der Aufgabe der Variantenmodus (mindestens zwei aktive Planer oder eine laufende Runde)? */
  isCollecting(taskId: Id, projectId: Id): Promise<boolean>;
  /** Der nächste Planer-Job der Runde (nacheinander); `undefined`, wenn gerade einer läuft oder die Runde vollständig ist */
  pendingPlanner(taskId: Id, projectId: Id): Promise<PlannerJob | undefined>;
}

/** Ein Beantworter-Job: Runde der Klärung, Nummer des Agenten (ab 1) und Zahl der Agenten */
export interface AnswererJob {
  round: number;
  agent: number;
  agents: number;
}

/** Woher der Scheduler weiß, ob ein Beantworter antwortet (Entscheidung 0034, Baustein B): die Klärung des Servers. */
export interface AnswererSource {
  /** Antwortet gerade ein Beantworter? Der Planer wartet dann. */
  isAnswering(taskId: Id): Promise<boolean>;
  /** Der nächste Beantworter-Job, der noch zu vergeben ist */
  pendingAnswerer(taskId: Id): Promise<AnswererJob | undefined>;
}

/** Woher der Scheduler die Analyse-Läufe nimmt (Entscheidung 0043, Baustein C): der Analyzer des Servers. Nur Läufe, die ein Mensch gestartet hat. */
export interface AnalyzerSource {
  next(projectId: Id): Promise<{ kind: "analyze" } | undefined>;
  systemTask(tx: StorageProvider, project: Project): Promise<Task>;
}

/** Woher der Scheduler die Läufe der Automatisierungen nimmt (Entscheidung 0047, Baustein A): die Automatisierungen des Servers. Zeitplan und gemerkte Merges. */
export interface AutomationSource {
  next(projectId: Id): Promise<AutomationJob | undefined>;
  systemTask(tx: StorageProvider, project: Project): Promise<Task>;
}

/** Woher der Scheduler die Lernläufe nimmt (Entscheidung 0033, Baustein A): der Lernlauf-Planer des Servers. */
export interface LearnerSource {
  /** Was für das Projekt ansteht (nur bei `learning.mode` = `suggest`) */
  next(projectId: Id): Promise<LearnerJob | undefined>;
  /** Die System-Aufgabe des Projekts (wird bei Bedarf angelegt; läuft in der Transaktion der Vergabe) */
  systemTask(tx: StorageProvider, project: Project): Promise<Task>;
}

/** Woher der Scheduler weiß, ob ein Plan geprüft wird (Entscheidung 0029, Baustein C): die Planprüfung des Servers. */
export interface PlanReviewSource {
  /** Läuft die Prüfung des jüngsten Plans bzw. der Varianten (der Planer wartet dann)? Ohne Plan (`undefined`) nur im Variantenmodus. */
  isReviewing(taskId: Id, latestPlanId: Id | undefined): Promise<boolean>;
  /** Der nächste Prüfer (im Variantenmodus mit der Variante), für den noch ein Job zu vergeben ist */
  pendingCritic(taskId: Id, latestPlanId: Id | undefined): Promise<{ planId: Id; variant?: number; critic: number; round: number } | undefined>;
}

/** Woher der Scheduler die Kandidaten für `review` nimmt (Entscheidung 0022, Baustein C): der Review-Agent des Servers. */
export interface ReviewSource {
  /** Ist `review.agent` im Projekt an? */
  enabled(projectId: Id): boolean;
  /** Der Commit, der für die Aufgabe noch geprüft werden soll */
  pendingCommit(taskId: Id): Promise<string | undefined>;
  /** Wie `pendingCommit`, aber mit Sperre bis die CI fertig ist (`review.waitForCi`); ohne: `pendingCommit` */
  reviewCommit?(task: Task): Promise<string | undefined>;
}

/**
 * Wählt, welche Aufgabe als Nächstes einen Lauf bekommt. Der Scheduler läuft
 * „auf Zug“: Erst wenn ein Worker `claim` ruft, wird die beste Aufgabe zu einem
 * Job. Dadurch gilt zum Zeitpunkt der Vergabe immer der aktuelle Stand:
 *
 * - pausierte Projekte (`project.paused`) bekommen keine neuen Jobs; ihre Aufgaben warten unverändert,
 * - außerhalb der Betriebszeit (`schedule.*`) bekommt die Phase (Planung und/oder Bau) keine neuen Jobs; Läufe in Arbeit laufen weiter,
 * - pausierte Aufgaben (`TaskPauseStore`) bekommen keine neuen Jobs (plan, build, review); sie behalten ihren Status,
 * - `maxParallelRuns` je Projekt (Läufe `queued`/`running` zählen),
 * - Priorität (0 = höchste), bei Gleichstand die ältere Aufgabe,
 * - `isExternallyBlocked`: `plan` und `build` warten auch auf offene Blocker ohne Quine-Aufgabe;
 * - `review` (Review-Agent): nur Aufgaben in `in-review` in Projekten mit `review.agent` ≠ `off` und einem noch nicht geprüften Commit;
 *   Abhängigkeiten und Blocker spielen keine Rolle, `maxParallelRuns` und „kein Lauf in Arbeit“ gelten weiter;
 * - `dependsOn`: `plan` und `build` warten, bis alle Abhängigkeiten erfüllt sind (Entscheidung 0005, Punkt 7, geändert durch den
 *   Nachtrag zu 0020 und Entscheidung 0028): Aufgabe `done`, Ticket „completed“ geschlossen oder von Hand ignoriert. Ist eine
 *   Abhängigkeit `cancelled`, `rejected` oder `failed`, bleibt die Aufgabe stehen, bis jemand ignoriert.
 *   Ausnahme: Hat das Projekt `deps.planEarly` auf an, wird sofort geplant und nur der Build wartet (der Plan kann dann veralten).
 */
export class Scheduler {
  private reviewSource: ReviewSource | undefined;
  private planReviewSource: PlanReviewSource | undefined;
  private planVariantsSource: PlanVariantsSource | undefined;
  private splitSource: SplitSource | undefined;
  private learnerSource: LearnerSource | undefined;
  private analyzerSource: AnalyzerSource | undefined;
  private automationSource: AutomationSource | undefined;
  private answererSource: AnswererSource | undefined;
  private dependencySatisfied: DependencySatisfied | undefined;
  private prWork: PrWork | undefined;
  private workerLoad: WorkerLoad | undefined;
  private reserveForPrWork: ReserveForPrWork | undefined;

  constructor(
    private externalBlocker?: ExternalBlocker,
    private planEarly?: PlanEarly,
    private isPaused?: IsPaused,
  ) {}

  private isTaskPaused: IsTaskPaused | undefined;
  private isSystemPaused: (() => boolean) | undefined;
  private isClosed: IsClosed | undefined;
  private allowedWorkers: AllowedWorkers | undefined;

  /** Bindet die Abfrage `workers.allowed` nachträglich (sie kommt aus den Einstellungen). */
  setAllowedWorkers(fn: AllowedWorkers | undefined): void {
    this.allowedWorkers = fn;
  }

  /** Bindet die globale Pause nachträglich: pausiert vergibt der Scheduler gar keine Jobs (alle Arten). */
  setIsSystemPaused(fn: (() => boolean) | undefined): void {
    this.isSystemPaused = fn;
  }

  /** Bindet die Abfrage der Betriebszeit (`schedule.*`) nachträglich. */
  setIsClosed(fn: IsClosed | undefined): void {
    this.isClosed = fn;
  }

  /** Bindet die Abfrage der Aufgabenpause nachträglich. */
  setIsTaskPaused(fn: IsTaskPaused | undefined): void {
    this.isTaskPaused = fn;
  }

  /** Bindet die Abfrage `project.paused` nachträglich (sie kommt aus den Einstellungen). */
  setIsPaused(fn: IsPaused | undefined): void {
    this.isPaused = fn;
  }

  /** Bindet die Kandidaten für `review` nachträglich (der Review-Agent entsteht nach dem Scheduler). */
  setReviewSource(source: ReviewSource | undefined): void {
    this.reviewSource = source;
  }

  /** Bindet die Planprüfung nachträglich (Entscheidung 0029, Baustein C); ohne sie gibt es keine `plan-review`-Jobs. */
  setPlanReviewSource(source: PlanReviewSource | undefined): void {
    this.planReviewSource = source;
  }

  /** Bindet die Zerlegungen nachträglich (Entscheidung 0040); ohne sie baut der Scheduler jede freigegebene Aufgabe. */
  setSplitSource(source: SplitSource | undefined): void {
    this.splitSource = source;
  }

  /** Bindet die Planer-Varianten nachträglich (Entscheidung 0036, Baustein C); ohne sie gibt es nur einen Planer-Job je Aufgabe. */
  setPlanVariantsSource(source: PlanVariantsSource | undefined): void {
    this.planVariantsSource = source;
  }

  /** Bindet den Lernlauf-Planer nachträglich (Entscheidung 0033); ohne ihn gibt es keine `learner`-Jobs. */
  setLearnerSource(source: LearnerSource | undefined): void {
    this.learnerSource = source;
  }

  /** Bindet den Analyzer nachträglich (Entscheidung 0043, Baustein C); ohne ihn gibt es keine `analyze`-Jobs. */
  setAnalyzerSource(source: AnalyzerSource | undefined): void {
    this.analyzerSource = source;
  }

  /** Bindet die Automatisierungen nachträglich (Entscheidung 0047, Baustein A); ohne sie gibt es keine `automation`-Jobs. */
  setAutomationSource(source: AutomationSource | undefined): void {
    this.automationSource = source;
  }

  /** Bindet die automatische Beantwortung nachträglich (Entscheidung 0034, Baustein B); ohne sie gibt es keine `answerer`-Jobs. */
  setAnswererSource(source: AnswererSource | undefined): void {
    this.answererSource = source;
  }

  /** Bindet die Abfrage „Nacharbeit an offenem PR“ nachträglich (sie kommt aus `CiRepair`); ohne sie gibt es nur `review` als Nacharbeit. */
  setPrWork(fn: PrWork | undefined): void {
    this.prWork = fn;
  }

  /** Bindet Belegung des Workers und `scheduler.reserveForPrWork` nachträglich; ohne sie gibt es keinen reservierten Platz. */
  setReserve(load: WorkerLoad | undefined, reserve: ReserveForPrWork | undefined): void {
    this.workerLoad = load;
    this.reserveForPrWork = reserve;
  }

  /** Bindet die Abfrage `deps.planEarly` nachträglich (sie kommt aus den Einstellungen). */
  setPlanEarly(fn: PlanEarly | undefined): void {
    this.planEarly = fn;
  }

  /** Bindet die Abfrage „Ticket der Abhängigkeit completed geschlossen“ nachträglich (sie kommt aus der Ticket-Annahme). Ohne Abfrage zählen nur `done` und ignoriert. */
  setDependencySatisfied(fn: DependencySatisfied | undefined): void {
    this.dependencySatisfied = fn;
  }

  private async isSplitTask(tx: StorageProvider, taskId: Id, source: SplitSource): Promise<boolean> {
    const approved = (await tx.plans.list({ taskId })).filter((p) => p.approval?.decision === "approved").at(-1);
    return approved !== undefined && (await source.isSplitPlan(approved.id));
  }

  /** Bindet die Abfrage nachträglich (der Scheduler entsteht vor der Ticket-Annahme, die sie beantwortet). */
  setExternalBlocker(fn: ExternalBlocker | undefined): void {
    this.externalBlocker = fn;
  }

  /**
   * Wählt die nächste Aufgabe für eine der Phasen `kinds`, oder `undefined`. Schreibt nichts.
   * Mit `worker` bekommt nur Projekte, die diesen Worker erlauben (`workers.allowed`); ohne `worker` wird nicht nach Worker gefiltert.
   */
  async pickNext(tx: StorageProvider, kinds: readonly JobKind[], worker?: { id: string | undefined }): Promise<Candidate | undefined> {
    if (this.isSystemPaused?.()) return undefined;
    const pending: { task: Task; kind: JobKind; commit?: string; planReview?: { planId: Id; variant?: number; critic: number; round: number }; planner?: PlannerJob; learner?: LearnerJob; answerer?: AnswererJob; analyze?: { kind: "analyze" }; automation?: AutomationJob }[] = [];
    for (const kind of JOB_KINDS) {
      if (!kinds.includes(kind)) continue;
      if (kind === "analyze") {
        // Wie der Lernlauf je Projekt an der System-Aufgabe; ein Lauf steht nur an, wenn ein Mensch ihn gestartet hat (nie periodisch).
        const source = this.analyzerSource;
        if (!source) continue;
        for (const project of await tx.projects.list()) {
          const job = await source.next(project.id);
          if (job) pending.push({ task: await source.systemTask(tx, project), kind, analyze: job });
        }
        continue;
      }
      if (kind === "automation") {
        // Wie der Lernlauf je Projekt an der System-Aufgabe; fällig durch Zeitplan, gemerkten Merge oder einen Menschen (nichts bei Einstellung aus).
        const source = this.automationSource;
        if (!source) continue;
        for (const project of await tx.projects.list()) {
          const job = await source.next(project.id);
          if (job) pending.push({ task: await source.systemTask(tx, project), kind, automation: job });
        }
        continue;
      }
      if (kind === "learner") {
        // Nicht je Aufgabe, sondern je Projekt: Der Lernlauf hängt an der System-Aufgabe des Projekts.
        const source = this.learnerSource;
        if (!source) continue;
        for (const project of await tx.projects.list()) {
          const job = await source.next(project.id);
          if (job) pending.push({ task: await source.systemTask(tx, project), kind, learner: job });
        }
        continue;
      }
      for (const task of await tx.tasks.list({ status: STATUS_FOR_KIND[kind] })) {
        if (kind === "answerer") {
          const job = await this.answererSource?.pendingAnswerer(task.id);
          if (job) pending.push({ task, kind, answerer: job });
          continue;
        }
        // Solange ein Beantworter antwortet (Modus auto), wartet der Planer.
        if (kind === "plan" && (await this.answererSource?.isAnswering(task.id))) continue;
        if (kind === "plan" || kind === "plan-review") {
          // Mit Prüfern: Der jüngste Plan wird geprüft (`plan-review`, je Prüfer ein Job) statt neu geplant.
          // Im Variantenmodus gibt es bis zur Entscheidung keinen Plan (`latest` fehlt oder ist ein älterer): der Zustand der Prüfung entscheidet.
          const source = this.planReviewSource;
          const latest = source ? (await tx.plans.list({ taskId: task.id })).at(-1) : undefined;
          if (kind === "plan-review") {
            const critic = source ? await source.pendingCritic(task.id, latest?.id) : undefined;
            if (critic) pending.push({ task, kind, planReview: critic });
          } else if (!(source && (await source.isReviewing(task.id, latest?.id)))) {
            // Mehrere aktive Planer: je Planer ein Job, nacheinander; sind alle Varianten da, wartet der Planer auf die Bewertung.
            const variants = this.planVariantsSource;
            if (variants && (await variants.isCollecting(task.id, task.projectId))) {
              const planner = await variants.pendingPlanner(task.id, task.projectId);
              if (planner) pending.push({ task, kind, planner });
            } else {
              pending.push({ task, kind });
            }
          }
          continue;
        }
        if (kind !== "review") {
          // „zerlegt“ (Entscheidung 0040): Der freigegebene Plan ist eine Zerlegung, die Teil-Tickets bauen, das Eltern-Ticket nie.
          if (kind === "build" && this.splitSource && (await this.isSplitTask(tx, task.id, this.splitSource))) continue;
          pending.push({ task, kind });
          continue;
        }
        const source = this.reviewSource;
        if (!source) continue;
        const project = await tx.projects.get(task.projectId);
        if (!project || !source.enabled(project.id)) continue;
        const commit = await (source.reviewCommit ? source.reviewCommit(task) : source.pendingCommit(task.id));
        if (commit !== undefined) pending.push({ task, kind, commit });
      }
    }
    if (pending.length === 0) return undefined;
    const tiers = new Map<Id, Tier>();
    for (const p of pending) {
      const key = `${p.kind}:${p.task.id}`;
      tiers.set(key, p.kind === "review" || (p.kind === "build" && ((await this.prWork?.(p.task.id)) ?? false)) ? 0 : 1);
    }
    const tierOf = (p: { kind: JobKind; task: Task }): Tier => tiers.get(`${p.kind}:${p.task.id}`) ?? 1;
    pending.sort((a, b) => compareOrder({ tier: tierOf(a), ...a.task }, { tier: tierOf(b), ...b.task }));
    // Reservierter Platz: Sind nur noch so viele Plätze des Workers frei, bekommt ihn nur Nacharbeit (Annäherung an die Meldung des Workers).
    const slots = worker ? this.workerLoad?.(worker.id) : undefined;
    const free = slots ? slots.capacity - slots.busy : undefined;

    const load = await this.loadByProject(tx);
    const projects = new Map<Id, Project | undefined>();
    for (const { task, kind, commit, planReview, planner, learner, answerer, analyze, automation } of pending) {
      let project = projects.get(task.projectId);
      if (!projects.has(task.projectId)) {
        project = await tx.projects.get(task.projectId);
        projects.set(task.projectId, project);
      }
      if (!project) continue;
      if (this.isPaused?.(project.id)) continue;
      if (this.isTaskPaused?.(task.id)) continue;
      if (this.isClosed?.(project.id, kind)) continue;
      if (slots && free !== undefined && tierOf({ kind, task }) === 1) {
        // Nur bei eingeschalteter Reserve: Bei 0 gilt die (bis zu einer Minute alte) Meldung des Workers nicht, der Worker fragt nur mit freiem Platz.
        const reserve = effectiveReserve(this.reserveForPrWork?.(project.id) ?? 0, slots.capacity);
        if (reserve > 0 && free <= reserve) continue;
      }
      if (worker && this.allowedWorkers && !workerMayServe(this.allowedWorkers(project.id), worker.id)) continue;
      if ((load.get(project.id) ?? 0) >= project.maxParallelRuns) continue;
      const runs = await tx.runs.list({ taskId: task.id });
      if (runs.some((r) => IN_PROGRESS.has(r.status))) continue;
      if (kind === "review") return { task, project, kind, ...(commit === undefined ? {} : { commit }) };
      // Der Beantworter folgt auf einen Planer-Lauf: Abhängigkeiten sind dann geprüft (oder `deps.planEarly`); er zählt wie ein Planer-Lauf.
      if (kind === "answerer") return { task, project, kind, ...(answerer ? { answerer } : {}) };
      // Der Lernlauf hängt nicht von Abhängigkeiten ab; Pause, erlaubte Worker, `maxParallelRuns` und „kein Lauf in Arbeit“ gelten.
      if (kind === "learner") return { task, project, kind, ...(learner ? { learner } : {}) };
      if (kind === "analyze") return { task, project, kind, ...(analyze ? { analyze } : {}) };
      if (kind === "automation") return { task, project, kind, ...(automation ? { automation } : {}) };
      // Die Prüfung des Plans hängt nicht von Abhängigkeiten ab: der Plan ist da, der Prüfer liest ihn nur.
      if (kind === "plan-review") return { task, project, kind, ...(planReview ? { planReview } : {}) };
      // Der Build wartet immer; die Planung nur, solange das Projekt nicht früh plant.
      if (kind === "plan" && this.planEarly?.(project.id)) return { task, project, kind, ...(planner ? { planner } : {}) };
      if (!(await this.dependenciesDone(tx, task))) continue;
      if (this.externalBlocker && (await this.externalBlocker(task.id, { task, project }))) continue;
      return { task, project, kind, ...(planner ? { planner } : {}) };
    }
    return undefined;
  }

  /** Anzahl der Läufe, die im Projekt Platz belegen; `exceptRun` zählt nicht mit. */
  async occupied(tx: StorageProvider, projectId: Id, exceptRun?: Id): Promise<number> {
    const load = await this.loadByProject(tx, exceptRun);
    return load.get(projectId) ?? 0;
  }

  private async loadByProject(tx: StorageProvider, exceptRun?: Id): Promise<Map<Id, number>> {
    const load = new Map<Id, number>();
    const taskProject = new Map<Id, Id | undefined>();
    for (const status of OCCUPYING) {
      for (const run of await tx.runs.list({ status })) {
        if (run.id === exceptRun) continue;
        if (!taskProject.has(run.taskId)) taskProject.set(run.taskId, (await tx.tasks.get(run.taskId))?.projectId);
        const projectId = taskProject.get(run.taskId);
        if (projectId !== undefined) load.set(projectId, (load.get(projectId) ?? 0) + 1);
      }
    }
    return load;
  }

  private async dependenciesDone(tx: StorageProvider, task: Task): Promise<boolean> {
    for (const id of task.dependsOn) {
      const dependency = await tx.tasks.get(id);
      if (!dependency) return false;
      const ticketDone = new Set<Id>(this.dependencySatisfied?.(task.id, id) ? [id] : []);
      if (!isDependencySatisfied(task, dependency, ticketDone)) return false;
    }
    return true;
  }
}

export function isJobKind(value: string): value is JobKind {
  return (JOB_KINDS as readonly string[]).includes(value);
}

export { STATUS_FOR_KIND, IN_PROGRESS };
