import type { Id, Project, Run, StorageProvider, Task } from "@quine/plugin-sdk";
import { isDependencySatisfied } from "./dependencies.js";

/** Job-Arten = Phasen, die ein Worker übernehmen kann. */
export const JOB_KINDS = ["plan", "build", "review"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** Aufgabenstatus, in dem ein Lauf der jeweiligen Phase sinnvoll ist. */
const STATUS_FOR_KIND: Record<JobKind, Task["status"]> = { plan: "planning", build: "queued", review: "in-review" };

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

/** Ist die einzelne Aufgabe pausiert (`TaskPauseStore`)? Dann vergibt der Scheduler keinen Job für sie. */
export type IsTaskPaused = (taskId: Id) => boolean;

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
}

/** Woher der Scheduler die Kandidaten für `review` nimmt (Entscheidung 0022, Baustein C): der Review-Agent des Servers. */
export interface ReviewSource {
  /** Ist `review.agent` im Projekt an? */
  enabled(projectId: Id): boolean;
  /** Der Commit, der für die Aufgabe noch geprüft werden soll */
  pendingCommit(taskId: Id): Promise<string | undefined>;
}

/**
 * Wählt, welche Aufgabe als Nächstes einen Lauf bekommt. Der Scheduler läuft
 * „auf Zug“: Erst wenn ein Worker `claim` ruft, wird die beste Aufgabe zu einem
 * Job. Dadurch gilt zum Zeitpunkt der Vergabe immer der aktuelle Stand:
 *
 * - pausierte Projekte (`project.paused`) bekommen keine neuen Jobs; ihre Aufgaben warten unverändert,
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
  private dependencySatisfied: DependencySatisfied | undefined;

  constructor(
    private externalBlocker?: ExternalBlocker,
    private planEarly?: PlanEarly,
    private isPaused?: IsPaused,
  ) {}

  private isTaskPaused: IsTaskPaused | undefined;
  private allowedWorkers: AllowedWorkers | undefined;

  /** Bindet die Abfrage `workers.allowed` nachträglich (sie kommt aus den Einstellungen). */
  setAllowedWorkers(fn: AllowedWorkers | undefined): void {
    this.allowedWorkers = fn;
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

  /** Bindet die Abfrage `deps.planEarly` nachträglich (sie kommt aus den Einstellungen). */
  setPlanEarly(fn: PlanEarly | undefined): void {
    this.planEarly = fn;
  }

  /** Bindet die Abfrage „Ticket der Abhängigkeit completed geschlossen“ nachträglich (sie kommt aus der Ticket-Annahme). Ohne Abfrage zählen nur `done` und ignoriert. */
  setDependencySatisfied(fn: DependencySatisfied | undefined): void {
    this.dependencySatisfied = fn;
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
    const pending: { task: Task; kind: JobKind; commit?: string }[] = [];
    for (const kind of JOB_KINDS) {
      if (!kinds.includes(kind)) continue;
      for (const task of await tx.tasks.list({ status: STATUS_FOR_KIND[kind] })) {
        if (kind !== "review") {
          pending.push({ task, kind });
          continue;
        }
        const source = this.reviewSource;
        if (!source) continue;
        const project = await tx.projects.get(task.projectId);
        if (!project || !source.enabled(project.id)) continue;
        const commit = await source.pendingCommit(task.id);
        if (commit !== undefined) pending.push({ task, kind, commit });
      }
    }
    pending.sort((a, b) => a.task.priority - b.task.priority || a.task.createdAt.localeCompare(b.task.createdAt));
    if (pending.length === 0) return undefined;

    const load = await this.loadByProject(tx);
    const projects = new Map<Id, Project | undefined>();
    for (const { task, kind, commit } of pending) {
      let project = projects.get(task.projectId);
      if (!projects.has(task.projectId)) {
        project = await tx.projects.get(task.projectId);
        projects.set(task.projectId, project);
      }
      if (!project) continue;
      if (this.isPaused?.(project.id)) continue;
      if (this.isTaskPaused?.(task.id)) continue;
      if (worker && this.allowedWorkers && !workerMayServe(this.allowedWorkers(project.id), worker.id)) continue;
      if ((load.get(project.id) ?? 0) >= project.maxParallelRuns) continue;
      const runs = await tx.runs.list({ taskId: task.id });
      if (runs.some((r) => IN_PROGRESS.has(r.status))) continue;
      if (kind === "review") return { task, project, kind, ...(commit === undefined ? {} : { commit }) };
      // Der Build wartet immer; die Planung nur, solange das Projekt nicht früh plant.
      if (kind === "plan" && this.planEarly?.(project.id)) return { task, project, kind };
      if (!(await this.dependenciesDone(tx, task))) continue;
      if (this.externalBlocker && (await this.externalBlocker(task.id, { task, project }))) continue;
      return { task, project, kind };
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
