import { z } from "zod";
import type { AgentEvent, Id, Job, Logger, Plan, Project, Run, StorageProvider, Task } from "@quine/plugin-sdk";
import type { ServerConfig } from "./config.js";
import { ApiError, lockLost, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";
import { IN_PROGRESS, JOB_KINDS, STATUS_FOR_KIND, isJobKind, type JobKind, type Scheduler } from "./scheduler.js";
import type { UnitOfWork } from "./unit.js";
import type { EventQueue, TaskWorkflow } from "./workflow.js";

// ---------------------------------------------------------------------------
// Eingaben der Worker-API
// ---------------------------------------------------------------------------

export const agentEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), text: z.string() }),
  z.object({ type: z.literal("tool_call"), name: z.string(), input: z.unknown() }),
  z.object({ type: z.literal("approval_request"), action: z.string(), risk: z.enum(["low", "high"]) }),
  z.object({ type: z.literal("file_change"), path: z.string() }),
  z.object({
    type: z.literal("usage"),
    tokens: z.number().optional(),
    limitHit: z.boolean().optional(),
    resetsAt: z.string().optional(),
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
});

/** Nutzlast jedes Jobs: Der Lauf steht im Job, nicht im Arbeitsspeicher des Servers. */
const jobPayloadSchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  phase: z.enum(JOB_KINDS),
  runId: z.string(),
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
}

type ClaimStep = { kind: "none" } | { kind: "again" } | { kind: "claimed"; result: ClaimResult };

/** Obergrenze für verworfene Jobs in einem `claim`, damit eine kaputte Warteschlange nicht endlos dreht. */
const MAX_CLAIM_STEPS = 50;

const FINISHED: ReadonlySet<Run["status"]> = new Set(["succeeded", "failed", "cancelled"]);

export interface WorkerServiceDeps {
  uow: UnitOfWork;
  scheduler: Scheduler;
  workflow: TaskWorkflow;
  config: Pick<ServerConfig, "maxAttempts" | "lockMs" | "retryDelayMs" | "resumeDelayMs" | "limitFallbackMs">;
  now: () => Date;
  log: Logger;
}

/**
 * Logik hinter der Worker-API: Jobs vergeben, Ereignisse annehmen, Herzschlag,
 * Jobs abschließen oder fehlschlagen lassen, Limit-Pausen. Alles, was Status
 * ändert, läuft in einer Transaktion und über `TaskWorkflow`.
 *
 * Für die Korrektheit braucht der Server keinen Arbeitsspeicher: Token, Versuche
 * und Lauf kommen aus dem Job (`jobs.get`, Lauf-ID im `payload`). `jobByRun` merkt
 * nur, welcher Job zu einem Lauf gehört, damit `runs/:id/events` ohne Angabe der
 * Job-ID auskommt; nach einem Neustart gibt der Worker `?jobId=` an.
 */
export class WorkerService {
  private readonly jobByRun = new Map<Id, Id>();

  constructor(private readonly deps: WorkerServiceDeps) {}

  // ---- claim -------------------------------------------------------------

  /** Gibt den nächsten Job (inklusive `lockToken`) oder `undefined`. */
  async claim(input: { kinds?: readonly string[] | undefined; agent?: string | undefined } = {}): Promise<ClaimResult | undefined> {
    const kinds = this.parseKinds(input.kinds);
    const agent = input.agent ?? "worker";
    for (let i = 0; i < MAX_CLAIM_STEPS; i++) {
      const step = await this.deps.uow.run((tx, out) => this.claimStep(tx, out, kinds, agent));
      if (step.kind === "none") return undefined;
      if (step.kind === "again") continue;
      this.jobByRun.set(step.result.run.id, step.result.job.id);
      return step.result;
    }
    this.deps.log.warn("claim: zu viele verworfene Jobs in Folge, Abbruch");
    return undefined;
  }

  private parseKinds(kinds: readonly string[] | undefined): JobKind[] {
    if (kinds === undefined) return [...JOB_KINDS];
    const invalid = kinds.filter((k) => !isJobKind(k));
    if (invalid.length > 0 || kinds.length === 0) {
      throw new ApiError(400, "invalid_request", `kinds: erlaubt sind ${JOB_KINDS.join(", ")}`);
    }
    return kinds.filter(isJobKind);
  }

  private async claimStep(tx: StorageProvider, out: EventQueue, kinds: JobKind[], agent: string): Promise<ClaimStep> {
    const { lockMs } = this.deps.config;
    let job = await tx.jobs.claim(kinds, lockMs);
    if (!job) {
      // Keine fälligen Jobs: die beste Aufgabe wird jetzt zum Job.
      const candidate = await this.deps.scheduler.pickNext(tx, kinds);
      if (!candidate) return { kind: "none" };
      const run = await tx.runs.insert({
        id: uuidv7(),
        taskId: candidate.task.id,
        phase: candidate.kind,
        agent,
        status: "queued",
      });
      const payload: JobPayload = {
        taskId: candidate.task.id,
        projectId: candidate.project.id,
        phase: candidate.kind,
        runId: run.id,
      };
      await tx.jobs.enqueue(candidate.kind, payload);
      job = await tx.jobs.claim(kinds, lockMs);
      if (!job) return { kind: "none" };
    }
    return this.handleClaimed(tx, out, job, agent);
  }

  private async handleClaimed(tx: StorageProvider, out: EventQueue, job: Job, agent: string): Promise<ClaimStep> {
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
      await this.finalFailure(tx, out, { jobId: job.id, token, run, taskId: task.id, error: "Versuche aufgebraucht" });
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

    const running = await tx.runs.update(run.id, { status: "running", agent, startedAt: run.startedAt ?? nowIso });
    let current = task;
    if (p.phase === "build" && task.status === "queued") {
      current = await this.deps.workflow.apply(tx, task.id, "run-started", out);
    }
    const plans = await tx.plans.list({ taskId: task.id });
    return { kind: "claimed", result: { job, run: running, task: current, project, plans } };
  }

  // ---- Ereignisse und Herzschlag -----------------------------------------

  /**
   * Nimmt `AgentEvent`s eines Laufs an und verteilt sie als `run.event`
   * (`approval_request` zusätzlich als `approval.requested`). Jeder Aufruf ist
   * zugleich ein Herzschlag: Die Sperre des zugehörigen Jobs wird verlängert.
   * `usage` mit `limitHit` pausiert den Lauf. `cancel: true` sagt dem Worker, dass der Lauf abgebrochen wurde.
   *
   * Den Job kennt der Server aus `jobId` (Abfrageparameter) oder, solange er läuft, aus seinem Zwischenspeicher.
   * Ist der Job bekannt, aber nicht mehr gesperrt (Sperre verloren, Job geschlossen), ist die Antwort 409.
   */
  async acceptEvents(
    runId: Id,
    events: AgentEvent[],
    hint: { jobId?: Id | undefined } = {},
  ): Promise<{ accepted: number; cancel: boolean }> {
    const jobId = hint.jobId ?? this.jobByRun.get(runId);
    const result = await this.deps.uow.run(async (tx, out) => {
      const run = await tx.runs.get(runId);
      if (!run) throw notFound("Lauf", runId);
      if (run.status === "cancelled") return { accepted: 0, cancel: true };
      if (FINISHED.has(run.status)) return { accepted: 0, cancel: false };

      const job = jobId === undefined ? undefined : await this.lockedJobOfRun(tx, jobId, runId);
      if (job) await tx.jobs.extend(job.id, job.lockToken as string, this.deps.config.lockMs);

      for (const event of events) {
        out.push({ type: "run.event", runId, event });
        if (event.type === "approval_request") {
          out.push({ type: "approval.requested", runId, action: event.action, risk: event.risk });
        }
      }
      const limit = events.find((e) => e.type === "usage" && e.limitHit === true);
      if (limit && limit.type === "usage") await this.pauseForLimit(tx, out, run, limit.resetsAt, job);
      return { accepted: events.length, cancel: false };
    });
    if (result.cancel || events.some((e) => e.type === "usage" && e.limitHit === true)) this.jobByRun.delete(runId);
    return result;
  }

  /** Der Job muss existieren, zu diesem Lauf gehören und gesperrt sein. */
  private async lockedJobOfRun(tx: StorageProvider, jobId: Id, runId: Id): Promise<Job & { lockToken: string }> {
    const job = await tx.jobs.get(jobId);
    if (!job) throw notFound("Job", jobId);
    const payload = jobPayloadSchema.safeParse(job.payload);
    if (!payload.success || payload.data.runId !== runId) {
      throw new ApiError(400, "job_run_mismatch", `Job ${jobId} gehört nicht zu Lauf ${runId}`);
    }
    if (job.status !== "locked" || job.lockToken === undefined) throw lockLost(jobId);
    return job as Job & { lockToken: string };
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
    });
  }

  private async pauseForLimit(
    tx: StorageProvider,
    out: EventQueue,
    run: Run,
    resetsAt: string | undefined,
    job: (Job & { lockToken: string }) | undefined,
  ): Promise<void> {
    if (run.status === "limit-paused") return;
    const runAfter = this.resolveResetsAt(resetsAt);
    await tx.runs.update(run.id, { status: "limit-paused" });
    if (run.phase === "build") await this.deps.workflow.tryApply(tx, run.taskId, "run-paused", out, "Abo-Limit erreicht");

    if (!job) {
      this.deps.log.warn("Limit-Pause ohne bekannten Job (jobId fehlt): Der Job läuft mit seiner Sperre aus", { runId: run.id });
      return;
    }
    // Alten Job schließen, neuen mit runAfter einreihen: Limit-Pausen verbrauchen keine Versuche.
    await tx.jobs.complete(job.id, job.lockToken);
    await tx.jobs.enqueue(job.kind, job.payload, { runAfter });
  }

  private resolveResetsAt(resetsAt: string | undefined): string {
    const now = this.deps.now().getTime();
    const parsed = resetsAt === undefined ? Number.NaN : Date.parse(resetsAt);
    return new Date(Number.isNaN(parsed) ? now + this.deps.config.limitFallbackMs : Math.max(parsed, now)).toISOString();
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
    input: { lockToken: string; result?: { plan?: unknown; summary?: string | undefined } | undefined },
  ): Promise<{ planId?: Id }> {
    const result = await this.deps.uow.run(async (tx, out) => {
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
      });

      if (payload.data.phase === "plan") {
        const parsed = this.parsePlan(input.result?.plan);
        const created = await tx.plans.insert({
          id: uuidv7(),
          taskId: run.taskId,
          ...parsed,
          author: { agent: run.agent },
        });
        out.push({ type: "plan.ready", plan: created });
        const task = await this.deps.workflow.apply(tx, run.taskId, "plan-ready", out);
        if (task.status === "queued") {
          // Autopilot: Es gibt keine menschliche Freigabe. Der Plan gilt trotzdem als freigegeben,
          // damit `retry` später direkt nach `queued` führt statt neu zu planen.
          await tx.plans.update(created.id, {
            approval: { by: "autopilot", at: this.deps.now().toISOString(), decision: "approved", comment: "automatisch (Autopilot)" },
          });
        }
        return { planId: created.id };
      }
      await this.deps.workflow.apply(tx, run.taskId, "run-succeeded", out, summary);
      return {};
    });
    this.forgetJob(jobId);
    return result;
  }

  private parsePlan(plan: unknown): z.infer<typeof planResultSchema> {
    const parsed = planResultSchema.safeParse(plan);
    if (!parsed.success) {
      throw new ApiError(
        400,
        "invalid_request",
        "result.plan fehlt oder ist ungültig (bei plan-Jobs erforderlich)",
        parsed.error.issues.map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`),
      );
    }
    return parsed.data;
  }

  /**
   * Meldet einen fehlgeschlagenen Versuch. Solange `attempts < maxAttempts`: Job mit `retryAfter` neu einreihen.
   * Danach endgültig (`fail()` ohne `retryAfter`) und `run-failed` bzw. `step-failed` an der Aufgabe.
   * Die Versuche zählt der Job selbst (`attempts`), auch nach einem Neustart des Servers.
   */
  async fail(
    jobId: Id,
    input: { lockToken: string; error: string },
  ): Promise<{ retry: boolean; attempts: number; retryAfter?: string }> {
    const { maxAttempts, retryDelayMs } = this.deps.config;
    const result = await this.deps.uow.run(async (tx, out) => {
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
      if (attempts < maxAttempts) {
        const retryAfter = new Date(this.deps.now().getTime() + retryDelayMs).toISOString();
        await tx.jobs.fail(jobId, input.lockToken, input.error, retryAfter);
        if (!FINISHED.has(run.status)) await tx.runs.update(run.id, { status: "queued", summary: input.error });
        return { retry: true, attempts, retryAfter };
      }
      await this.finalFailure(tx, out, { jobId, token: input.lockToken, run, taskId: run.taskId, error: input.error });
      return { retry: false, attempts };
    });
    this.forgetJob(jobId);
    return result;
  }

  private async finalFailure(
    tx: StorageProvider,
    out: EventQueue,
    f: { jobId: Id; token: string; run: Run; taskId: Id; error: string },
  ): Promise<void> {
    await tx.jobs.fail(f.jobId, f.token, f.error);
    if (!FINISHED.has(f.run.status)) {
      await tx.runs.update(f.run.id, { status: "failed", finishedAt: this.deps.now().toISOString(), summary: f.error });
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
    };
  }

  private forgetJob(jobId: Id): void {
    for (const [runId, id] of this.jobByRun) if (id === jobId) this.jobByRun.delete(runId);
  }
}
