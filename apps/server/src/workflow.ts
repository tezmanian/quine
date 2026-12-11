import type { AutomationLevel, FactoryEvent, Id, StorageProvider, Task, WorkflowEvent } from "@quine/plugin-sdk";
import { next, tryNext, type WorkflowContext } from "@quine/core";
import { notFound } from "./errors.js";

/** Ereignisse, die nach dem Commit einer Transaktion an den Event-Bus gehen. */
export type EventQueue = FactoryEvent[];

/**
 * Einziger Weg, den Status einer Aufgabe zu ändern: `next()` aus `@quine/core`
 * entscheidet, der Status wird gespeichert und ein `task.status`-Ereignis mit
 * `via` (und `reason`) vorgemerkt. Verbotene Übergänge werfen `InvalidTransitionError` (HTTP 409).
 */
export class TaskWorkflow {
  private onLeaveInReview: ((tx: StorageProvider, taskId: Id) => Promise<void>) | undefined;

  private resumeFromOf: ((taskId: Id) => Promise<"triage" | "planning" | undefined>) | undefined;

  constructor(private readonly now: () => Date) {}

  /**
   * Hook: Woher kam die Aufgabe nach `waiting-for-info` (Entscheidung 0034)? Ohne Hook oder ohne Antwort geht `info-received`
   * zurück nach `triage` (alter, sicherer Weg).
   */
  setResumeFromOf(fn: ((taskId: Id) => Promise<"triage" | "planning" | undefined>) | undefined): void {
    this.resumeFromOf = fn;
  }

  /**
   * Hook: Die Aufgabe verlässt `in-review` (Änderungswunsch, `checks-failed`, `fix-requested`, Merge, PR geschlossen, Abbruch). Läuft in der
   * Transaktion der Statusänderung; der Worker-Dienst bricht damit offene Läufe der Phase `review` ab (Entscheidung 0022, Baustein C).
   */
  setOnLeaveInReview(fn: ((tx: StorageProvider, taskId: Id) => Promise<void>) | undefined): void {
    this.onLeaveInReview = fn;
  }

  /** Wendet `event` auf die Aufgabe an. Läuft in der Transaktion `tx`; Ereignisse landen in `out`. */
  async apply(tx: StorageProvider, taskId: Id, event: WorkflowEvent, out: EventQueue, reason?: string): Promise<Task> {
    const task = await this.load(tx, taskId);
    const target = next(task, event, await this.automation(tx, task), await this.context(tx, task, event));
    return this.store(tx, task, target, event, out, reason);
  }

  /**
   * Wie `apply`, aber `undefined` (und keine Änderung), wenn der Übergang verboten ist. `automation` überschreibt die Stufe für diesen
   * Übergang: Die Planprüfung (Entscheidung 0029 C) schickt `plan-ready` mit `semi-auto`, damit der Autopilot den Plan nicht an der
   * automatischen Freigabe (`planning.autoApprove.*`) vorbei nach `queued` bringt; freigegeben wird danach ausdrücklich durch `system`.
   */
  async tryApply(
    tx: StorageProvider,
    taskId: Id,
    event: WorkflowEvent,
    out: EventQueue,
    reason?: string,
    automation?: AutomationLevel,
  ): Promise<Task | undefined> {
    const task = await this.load(tx, taskId);
    const target = tryNext(task, event, automation ?? (await this.automation(tx, task)), await this.context(tx, task, event));
    return target === undefined ? undefined : this.store(tx, task, target, event, out, reason);
  }

  private async load(tx: StorageProvider, taskId: Id): Promise<Task> {
    const task = await tx.tasks.get(taskId);
    if (!task) throw notFound("Aufgabe", taskId);
    return task;
  }

  private async automation(tx: StorageProvider, task: Task): Promise<AutomationLevel> {
    const project = await tx.projects.get(task.projectId);
    if (!project) throw notFound("Projekt", task.projectId);
    // Issue-Texte sind fremde Eingaben: Aufgaben aus einem Ticketsystem brauchen immer die Freigabe des Plans (wie semi-auto).
    return task.source.kind === "tracker" && project.automation === "autopilot" ? "semi-auto" : project.automation;
  }

  /** `retry` braucht die Angabe, ob ein freigegebener Plan existiert. */
  private async context(tx: StorageProvider, task: Task, event: WorkflowEvent): Promise<WorkflowContext> {
    if (event === "info-received") {
      const resumeFrom = await this.resumeFromOf?.(task.id).catch(() => undefined);
      return resumeFrom === undefined ? {} : { resumeFrom };
    }
    if (event !== "retry") return {};
    const plans = await tx.plans.list({ taskId: task.id });
    return { hasApprovedPlan: plans.some((p) => p.approval?.decision === "approved") };
  }

  private async store(
    tx: StorageProvider,
    task: Task,
    status: Task["status"],
    via: WorkflowEvent,
    out: EventQueue,
    reason: string | undefined,
  ): Promise<Task> {
    const updated = await tx.tasks.update(task.id, { status, updatedAt: this.now().toISOString() });
    if (task.status === "in-review" && status !== "in-review") await this.onLeaveInReview?.(tx, task.id);
    out.push({ type: "task.status", taskId: task.id, status, via, ...(reason === undefined ? {} : { reason }) });
    return updated;
  }
}
