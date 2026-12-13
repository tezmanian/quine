import type { Id, Project, Run, Task } from "@quine/plugin-sdk";
import { effectiveReserve, workerMayServe } from "./scheduler.js";
import type { SchedulePhase } from "./schedule.js";

/**
 * Warum startet eine wartende Aufgabe (`queued`/`planning`) noch nicht? Eine reine Funktion ohne Zugriff auf Datenbank und Uhr:
 * Der Aufrufer (`read-model.ts`) trägt die Daten einmal je Anfrage zusammen. Die Prüfreihenfolge entspricht `Scheduler.pickNext`
 * (Projekt pausiert, Aufgabe pausiert, Worker-Zuordnung, `maxParallelRuns`, Lauf in Arbeit, Abhängigkeiten, externe Blocker),
 * danach kommt als Letztes die Auslastung der Worker, damit Anzeige und Vergabe nicht auseinanderlaufen. Der Server liefert nur
 * Code und Parameter; die Texte stehen in der Web-UI (`messages/<sprache>/queue.json`).
 * Die Betriebszeit (`schedule.*`) kommt nach der Aufgabenpause (`outside-hours`). Eine globale Pause gibt es im Repo nicht; dafür gibt es keinen Code
 * (siehe `inbox/2026-12-11-warteschlange-offene-punkte.md`).
 */

/** Ein Job, den ein Worker laut seiner Meldung gerade ausführt */
export interface BusyJob {
  taskId: Id;
  runId: Id;
  kind: string;
  /** Nacharbeit an einem offenen PR (Review, Fix) statt Planung oder neuem Build; fehlt, wenn unbekannt */
  prWork?: boolean | undefined;
}

/** Eine wartende Aufgabe, die laut Vergabereihenfolge (Nacharbeit, Priorität, Alter) vor der betrachteten liegt */
export interface AheadTask {
  taskId: Id;
  title: string;
  priority: number;
  prWork: boolean;
}

/** Ein Worker mit Kapazität und laufenden Jobs (aus der Meldung; nur eine frische Meldung zählt für die Reserve, siehe `RESERVE_REPORT_FRESH_MS`) */
export interface WorkerSlots {
  workerId: string;
  reachable: boolean;
  /** Gleichzeitige Jobs (wirksamer Wert `worker.concurrency` laut Meldung) */
  capacity: number;
  jobs: BusyJob[];
}

export interface OpenDependency {
  id: Id;
  title: string;
  status: Task["status"];
}

export interface WaitReasonInput {
  task: Task;
  project: Project;
  /** Läufe der Aufgabe */
  runs: readonly Pick<Run, "status">[];
  /** Läufe `queued`/`running` im ganzen Projekt (belegen Plätze in `maxParallelRuns`) */
  projectLoad: number;
  /** Globale Pause (`SystemPauseStore`); fehlt: nicht pausiert */
  systemPaused?: boolean;
  projectPaused: boolean;
  taskPaused: boolean;
  /** Außerhalb der Betriebszeit (`schedule.*`) für die Phase der Aufgabe (`planning` = Planung, `queued` = Bau)? Mit Beginn des nächsten Fensters, falls bekannt */
  outsideHours?: { next?: string | undefined } | undefined;
  /** Erlaubte Worker des Projekts (`workers.allowed`), leer = jeder */
  allowedWorkers: readonly string[];
  workers: readonly WorkerSlots[];
  /** Noch nicht erfüllte Abhängigkeiten */
  openDependencies: readonly OpenDependency[];
  /** Offene Blocker aus dem Ticket ohne Quine-Aufgabe */
  externalBlockers: readonly string[];
  /** Plant das Projekt vor den Abhängigkeiten (`deps.planEarly`)? */
  planEarly: boolean;
  /** Frühester Neustart des pausierten Laufs (Job `runAfter`), falls bekannt */
  limitUntil?: string | undefined;
  /** Ist die Aufgabe Nacharbeit an einem offenen PR (Vorrang vor Planung und neuem Build)? */
  prWork?: boolean | undefined;
  /** `scheduler.reserveForPrWork` (Projektwert vor globalem Wert); 0 = aus */
  reserveForPrWork?: number | undefined;
  /** Startbare wartende Aufgaben vor dieser in der Vergabereihenfolge */
  ahead?: readonly AheadTask[] | undefined;
  /** Mehrere Planer als Varianten (Entscheidung 0036 C): welcher Planer als Nächster dran ist bzw. ob die Varianten bewertet werden */
  variants?: { planner?: { number: number; of: number } | undefined; reviewing?: boolean | undefined } | undefined;
}

export interface BusyWorker {
  workerId: string;
  capacity: number;
  busyWith: BusyJob[];
}

export type WaitReason =
  | { code: "paused-system"; params: Record<string, never> }
  | { code: "paused-project"; params: Record<string, never> }
  | { code: "paused-task"; params: Record<string, never> }
  | { code: "outside-hours"; params: { next?: string; scope: SchedulePhase } }
  | { code: "worker-not-assigned"; params: { allowed: string[] } }
  | { code: "project-limit"; params: { max: number; running: number } }
  | { code: "agent-limit"; params: { until?: string } }
  | { code: "dependency-open"; params: { dependencies: OpenDependency[] } }
  | { code: "external-blocker"; params: { blockers: string[] } }
  | { code: "planner-variants"; params: { number: number; of: number } }
  | { code: "variants-review"; params: Record<string, never> }
  | { code: "no-worker"; params: Record<string, never> }
  | { code: "behind-priority"; params: { count: number; ahead: AheadTask[] } }
  | { code: "slots-busy"; params: { workers: BusyWorker[]; reserved?: number } };

export type WaitReasonCode = WaitReason["code"];

/** Status, in denen es einen Grund geben kann */
export function isWaitingStatus(status: Task["status"]): boolean {
  return status === "queued" || status === "planning";
}

/** `undefined`, wenn die Aufgabe startbar ist, schon läuft oder nicht wartet. */
export function waitReasonOf(input: WaitReasonInput): WaitReason | undefined {
  const { task, project } = input;
  if (!isWaitingStatus(task.status)) return undefined;
  // Ein laufender Lauf wartet nicht (z. B. der Planer in `planning`)
  if (input.runs.some((r) => r.status === "running")) return undefined;
  if (input.systemPaused) return { code: "paused-system", params: {} };
  if (input.projectPaused) return { code: "paused-project", params: {} };
  if (input.taskPaused) return { code: "paused-task", params: {} };
  if (input.outsideHours) {
    const next = input.outsideHours.next;
    return { code: "outside-hours", params: { scope: task.status === "planning" ? "plan" : "build", ...(next === undefined ? {} : { next }) } };
  }

  const reported = input.workers.filter((w) => w.reachable);
  const eligible = reported.filter((w) => workerMayServe(input.allowedWorkers, w.workerId));
  if (input.allowedWorkers.length > 0 && eligible.length === 0) return { code: "worker-not-assigned", params: { allowed: [...input.allowedWorkers] } };

  if (input.projectLoad >= project.maxParallelRuns) return { code: "project-limit", params: { max: project.maxParallelRuns, running: input.projectLoad } };

  const limited = input.runs.some((r) => r.status === "limit-paused");
  if (limited) return { code: "agent-limit", params: input.limitUntil === undefined ? {} : { until: input.limitUntil } };

  // Ein Job ist schon vergeben (Lauf `queued`): Abhängigkeiten sind geprüft, es fehlt nur ein Worker.
  const jobGiven = input.runs.some((r) => r.status === "queued");
  if (!jobGiven) {
    // Der Build wartet immer auf die Abhängigkeiten; die Planung nur, solange das Projekt nicht früh plant.
    const skipDeps = task.status === "planning" && input.planEarly;
    if (!skipDeps && input.openDependencies.length > 0) return { code: "dependency-open", params: { dependencies: [...input.openDependencies] } };
    if (!skipDeps && input.externalBlockers.length > 0) return { code: "external-blocker", params: { blockers: [...input.externalBlockers] } };
  }

  if (eligible.length === 0) return { code: "no-worker", params: {} };
  // Alle Plätze belegt, oder nur der reservierte Platz ist frei und die Aufgabe ist keine Nacharbeit (wie `Scheduler.pickNext`)
  const full = eligible.every((w) => w.jobs.length >= w.capacity);
  const reservedFor = (w: WorkerSlots): number => effectiveReserve(input.reserveForPrWork ?? 0, w.capacity);
  const reserved = !full && !input.prWork && eligible.every((w) => w.capacity - w.jobs.length <= reservedFor(w));
  if (full || reserved) {
    // Liegt eine startbare Aufgabe davor, ist die Reihenfolge der Grund; sonst die Belegung
    if (input.ahead && input.ahead.length > 0) return { code: "behind-priority", params: { count: input.ahead.length, ahead: input.ahead.slice(0, 3).map((a) => ({ ...a })) } };
    const reserve = Math.max(...eligible.map(reservedFor));
    return { code: "slots-busy", params: { workers: eligible.map((w) => ({ workerId: w.workerId, capacity: w.capacity, busyWith: w.jobs })), ...(reserved ? { reserved: reserve } : {}) } };
  }
  // Varianten (Entscheidung 0036 C): Zwischen den Läufen der Planer bzw. der Prüfer ist die Aufgabe in der Runde, nicht „startbar ohne Grund“
  if (task.status === "planning" && input.variants?.reviewing) return { code: "variants-review", params: {} };
  if (task.status === "planning" && input.variants?.planner) return { code: "planner-variants", params: { number: input.variants.planner.number, of: input.variants.planner.of } };
  return undefined;
}
