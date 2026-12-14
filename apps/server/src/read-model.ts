import type { Id, Project, StorageProvider, Task, TaskStatus } from "@quine/plugin-sdk";
import { archiveOrigin } from "./archive.js";
import { modelNames, summarize, type RunUsageEntry } from "./run-usage.js";
import { notFound } from "./errors.js";
import type { Quine } from "./quine.js";
import { isDependencySatisfied } from "./dependencies.js";
import { isOutsideHours, nextOpen } from "./schedule.js";
import { compareOrder } from "./scheduler.js";
import { REGISTRY, effectiveWorkerCapacity, type BoolSettingDef, type IntSettingDef } from "./settings.js";
import { isWaitingStatus, waitReasonOf, type AheadTask, type OpenDependency, type WaitReason, type WaitReasonInput, type WorkerSlots } from "./wait-reason.js";
import { groupView } from "./pr-groups.js";
import { headKey } from "./ci-repair.js";
import { taskView as baseTaskView, taskViews as baseTaskViews } from "./views.js";
import { ticketNumberOf, type SplitTaskLookup } from "./task-split.js";

/** Antwort von `GET /api/queue` */
export interface QueueView {
  workers: { workerId: string; reachable: boolean; capacity: number; busy: number; jobs: { taskId: Id; runId: Id; kind: string; startedAt: string }[] }[];
  running: QueueEntry[];
  waiting: QueueEntry[];
}
export interface QueueEntry {
  taskId: Id;
  projectId: Id;
  title: string;
  status: Task["status"];
  priority: number;
  createdAt: string;
  /** Nacharbeit an einem offenen PR (anstehender Fix): Vorrang vor Planung und neuem Build; fehlt sonst */
  prWork?: true;
  waitReason?: WaitReason;
}

/**
 * Die lesenden Ansichten, die REST-Routen (`app.ts`) und MCP-Werkzeuge (`mcp/`) gemeinsam benutzen: Aufgaben mit Läufen,
 * Archiv, Pause und Auto-Merge, Projekt mit Hinweisen und Einstellungen. Eine Quelle, damit beide Wege dasselbe zeigen.
 */
export function createReadModel(quine: Quine): {
  taskView: (s: StorageProvider, task: Task) => ReturnType<typeof baseTaskView>;
  taskViews: (s: StorageProvider, list: Task[]) => ReturnType<typeof baseTaskViews>;
  /** Läufe mit `usage` (letzte Meldung des Agenten) oder `null` */
  withRunUsage: <R extends { id: Id }>(runs: R[]) => Promise<Array<R & { usage: RunUsageEntry | null }>>;
  project: (id: Id) => Promise<Record<string, unknown>>;
  projectSettings: (id: Id) => Promise<Record<string, unknown>>;
  queue: () => Promise<QueueView>;
} {
  const { storage } = quine;
  // Die Ansicht einer Aufgabe enthält auch die externen Blocker aus dem Zustand der Ticket-Annahme.
  const externalBlockers = (id: string): Promise<string[]> => quine.intake.externalBlockersOf(id);
  // Verlauf des Ignorierens und Ticket-Zustand „completed“ (Entscheidung 0028)
  const noticesOf = (id: string): ReturnType<typeof quine.intake.noticesOf> => quine.intake.noticesOf(id);
  const ignoredLog = (id: string): ReturnType<typeof quine.ignoreLog.list> => quine.ignoreLog.list(id);
  const ticketCompleted = (taskId: string, depId: string): boolean => quine.intake.isDependencyClosedCompleted(taskId, depId);
  const pausedOf = (id: string): { at: string; by: string } | undefined => {
    const entry = quine.taskPauses.get(id);
    return entry ? { at: entry.at, by: entry.by } : undefined;
  };
  const pausedDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "project.paused" && e.type === "bool");
  const planEarlyDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "deps.planEarly" && e.type === "bool");
  /**
   * Grund des Wartens für alle wartenden Aufgaben (queued/planning) in `tasks`. Die Daten (Worker, Projekte, Auslastung) werden
   * einmal je Anfrage geladen, nicht je Aufgabe. Nur lesend.
   */
  const waitReasons = async (tasks: readonly Task[], externalOf: (id: string) => string[]): Promise<Map<Id, WaitReason>> => {
    const out = new Map<Id, WaitReason>();
    const waiting = tasks.filter((t) => isWaitingStatus(t.status));
    if (waiting.length === 0) return out;
    const reserveDef = REGISTRY.find((e): e is IntSettingDef => e.key === "scheduler.reserveForPrWork" && e.type === "int");
    // Nacharbeit: Review oder Build mit anstehendem Fix (wie `Scheduler.pickNext`)
    const prWorkOf = new Map<Id, boolean>();
    for (const w of quine.settings.workerReports()) for (const j of w.jobs) if (j.kind === "build" && !prWorkOf.has(j.taskId)) prWorkOf.set(j.taskId, (await quine.ci.pendingFor(j.taskId)) !== undefined);
    const workers: WorkerSlots[] = quine.settings.workerReports().map((w) => ({
      workerId: w.workerId,
      reachable: w.reachable,
      capacity: effectiveWorkerCapacity(w),
      jobs: w.jobs.map((j) => ({ taskId: j.taskId, runId: j.runId, kind: j.kind, prWork: j.kind === "review" || (j.kind === "build" && prWorkOf.get(j.taskId) === true) })),
    }));
    const projects = new Map<Id, Project | undefined>();
    const load = new Map<Id, number>();
    const known = new Map<Id, Task | undefined>();
    const inputOf = async (task: Task): Promise<WaitReasonInput | undefined> => {
      if (!projects.has(task.projectId)) {
        projects.set(task.projectId, await storage.projects.get(task.projectId));
        load.set(task.projectId, await quine.scheduler.occupied(storage, task.projectId));
      }
      const project = projects.get(task.projectId);
      if (!project) return undefined;
      const openDependencies: OpenDependency[] = [];
      for (const id of task.dependsOn) {
        if (!known.has(id)) known.set(id, await storage.tasks.get(id));
        const dep = known.get(id);
        if (!dep) {
          openDependencies.push({ id, title: "", status: "failed" });
          continue;
        }
        if (!isDependencySatisfied(task, dep, new Set(ticketCompleted(task.id, id) ? [id] : []))) openDependencies.push({ id, title: dep.title, status: dep.status });
      }
      const runs = await storage.runs.list({ taskId: task.id });
      // Der eigene queued-Lauf (Job vergeben) belegt einen Platz, hält die Aufgabe aber nicht auf: wie in worker-service nicht mitzählen
      const own = runs.find((r) => r.status === "queued");
      const schedule = quine.settings.scheduleOf(project.id);
      const nowDate = quine.now();
      // Aufgabe in `planning` wartet auf die Planung, in `queued` auf den Bau (wie die Job-Arten in `Scheduler.pickNext`)
      const closed = isOutsideHours(schedule, task.status === "planning" ? "plan" : "build", nowDate);
      const nextWindow = closed ? nextOpen(schedule.windows, schedule.timezone, nowDate) : undefined;
      // Mehrere Planer als Varianten: Planer `current` von `of` ist dran bzw. die Prüfer bewerten die Varianten
      const collecting = task.status === "planning" ? await quine.planVariants.view(task.id) : undefined;
      const reviewView = task.status === "planning" ? await quine.planReviews.viewOf(task.id) : undefined;
      const variants = {
        planner: collecting?.status === "collecting" && collecting.current !== undefined ? { number: collecting.current, of: collecting.of } : undefined,
        reviewing: reviewView?.variants !== undefined && reviewView.status === "reviewing",
      };
      return {
        task,
        project,
        runs,
        projectLoad: own ? await quine.scheduler.occupied(storage, task.projectId, own.id) : (load.get(task.projectId) ?? 0),
        systemPaused: quine.systemPause.isPaused(),
        projectPaused: pausedDef ? quine.settings.resolve(pausedDef, project.id).value : false,
        taskPaused: quine.taskPauses.isPaused(task.id),
        outsideHours: closed ? { next: nextWindow?.toISOString() } : undefined,
        allowedWorkers: quine.settings.allowedWorkers(project.id),
        workers,
        openDependencies,
        externalBlockers: externalOf(task.id),
        planEarly: planEarlyDef ? quine.settings.resolve(planEarlyDef, project.id).value : false,
        limitUntil: quine.worker.limitUntilOf(task.id),
        variants,
        // Nacharbeit: anstehender Fix (Build) bzw. offener Review-Commit hat Vorrang vor Planung und neuem Build
        prWork: task.status === "queued" && (await quine.ci.pendingFor(task.id)) !== undefined,
        reserveForPrWork: reserveDef ? quine.settings.resolve(reserveDef, project.id).value : 0,
      };
    };
    const firstPass = new Map<Id, WaitReasonInput>();
    const needsOrder: Task[] = [];
    for (const task of waiting) {
      const input = await inputOf(task);
      if (!input) continue;
      firstPass.set(task.id, input);
      const reason = waitReasonOf(input);
      // Alles andere (Pause, Limit, Abhängigkeit, …) ist schon der Grund; nur wer an den Plätzen hängt, braucht die Reihenfolge
      if (reason?.code === "slots-busy") needsOrder.push(task);
      else if (reason) out.set(task.id, reason);
    }
    if (needsOrder.length > 0) {
      // Startbare Aufgaben (ohne anderen Grund als die Plätze) in der Vergabereihenfolge; davor liegende erklären das Warten
      const startable: (AheadTask & { tier: number; createdAt: string })[] = [];
      for (const task of await storage.tasks.list()) {
        if (!isWaitingStatus(task.status)) continue;
        const input = firstPass.get(task.id) ?? (await inputOf(task));
        if (!input) continue;
        // Wer schon einen Lauf in Arbeit hat, konkurriert nicht mehr um einen Platz
        if (input.runs.some((r) => r.status === "queued" || r.status === "running" || r.status === "limit-paused")) continue;
        const reason = waitReasonOf(input);
        if (reason === undefined || reason.code === "slots-busy") startable.push({ taskId: task.id, title: task.title, priority: task.priority, prWork: input.prWork ?? false, tier: input.prWork ? 0 : 1, createdAt: task.createdAt });
      }
      startable.sort(compareOrder);
      for (const task of needsOrder) {
        const input = firstPass.get(task.id);
        if (!input) continue;
        const index = startable.findIndex((a) => a.taskId === task.id);
        const ahead = (index < 0 ? [] : startable.slice(0, index)).map(({ taskId, title, priority, prWork }) => ({ taskId, title, priority, prWork }));
        const reason = waitReasonOf({ ...input, ahead });
        if (reason) out.set(task.id, reason);
      }
    }
    return out;
  };
  // Auto-Merge (Entscheidung 0030): warum ein PR in `in-review` (noch) nicht automatisch gemergt wird
  const withMerge = async (views: Awaited<ReturnType<typeof baseTaskViews>>, detail = false): ReturnType<typeof baseTaskViews> => {
    const external = new Map(views.map((v) => [v.id, v.externalBlockers] as const));
    const reasons = await waitReasons(views, (id) => external.get(id) ?? []);
    // Teil-Tickets → Aufgaben (Projekt + Ticketnummer), einmal je Anfrage und nur, wenn es eine Zerlegung gibt
    let byTicket: Map<string, { id: Id; status: TaskStatus }> | undefined;
    const lookup: SplitTaskLookup = (externalId, projectId) => {
      const n = ticketNumberOf(externalId);
      return n === undefined ? undefined : byTicket?.get(`${projectId}#${n}`);
    };
    for (const view of views) {
      // „zerlegt“ (Entscheidung 0040): Die Aufgabe wartet nicht auf einen Build, sie wird nie gebaut
      if (byTicket === undefined && (await quine.taskSplits.hasApproved(view.id))) {
        byTicket = new Map();
        for (const t of await storage.tasks.list()) {
          const n = t.source.externalId === undefined ? undefined : ticketNumberOf(t.source.externalId);
          if (n !== undefined) byTicket.set(`${t.projectId}#${n}`, { id: t.id, status: t.status });
        }
      }
      const split = await quine.taskSplits.viewOf(view.id, lookup);
      if (split) view.split = split;
      if (detail && view.status === "awaiting-approval") {
        const plan = (await storage.plans.list({ taskId: view.id })).at(-1);
        const pending = plan !== undefined && plan.approval === undefined ? await quine.taskSplits.pendingOf(plan.id) : undefined;
        if (pending) view.pendingSplit = pending;
      }
      const splitChild = await quine.taskSplits.childOf(view.id);
      if (splitChild) view.splitChild = splitChild;
      const reason = split ? undefined : reasons.get(view.id);
      if (reason) view.waitReason = reason;
      const assignment = quine.settings.assignmentOf(view.projectId);
      if (assignment.allowed.length > 0) view.workerAssignment = assignment;
      // Nachziehen (`merge.updateBranch`) läuft in `queued`/`running` weiter; der Hinweis bleibt bis zur grünen CI
      const kind = await quine.ticketKinds.kindOf(view.id);
      if (kind !== undefined) view.kind = kind;
      const stale = await quine.staleBranch.stateOf(view.id, view.status);
      if (stale) view.stale = stale;
      // PR-Gruppe (Entscheidung 0039, Baustein C): Mitglieder aus `pr-groups.json`; CI und Review (nur gespeicherte Stände, keine SCM-Aufrufe) nur in der Einzelansicht
      const entry = await quine.prGroups.get(view);
      if (entry !== undefined && entry.members.length > 0) {
        const ciState = detail ? await quine.ci.taskState(view.id) : undefined;
        const reviews = new Map<string, "done" | "pending" | undefined>();
        if (detail) for (const m of entry.members) reviews.set(m.repoId, await quine.reviewAgent.reviewStateOf(view, m.headSha));
        const group = groupView(entry, {
          ci: (m) => (ciState === undefined || m.headSha === undefined ? undefined : ciState.pendingFix?.kind === "ci" && ciState.pendingFix.repoId === m.repoId ? "failed" : ciState.redHeads[headKey(m.headSha, m.repoId)] !== undefined && !["repaired", "cleared"].includes(ciState.handledCommits[headKey(m.headSha, m.repoId)]?.state ?? "") ? "failed" : undefined),
          review: (m) => reviews.get(m.repoId),
        });
        if (group) {
          view.prGroup = group.members;
          view.prGroupStatus = group.status;
          if (group.reason !== undefined) view.prGroupReason = group.reason;
        }
      }
      if (view.status !== "in-review") continue;
      const b = await quine.autoMerge.blockerOf(view.id);
      if (b) view.autoMerge = { code: b.code, text: b.text };
    }
    // Qualitäts-Scorecard (Standard aus): nur Aufgaben mit Ergebnis; aus = nichts gelesen
    for (const view of views) {
      const q = await quine.quality.viewOf(view.id, view.projectId);
      if (q) view.quality = q;
    }
    return views;
  };
  // `archived`: die Regel aus archive.ts mit den Einstellungen (Projektwert vor globalem), Zeitpunkt einmal je Anfrage
  const taskView = async (s: StorageProvider, task: Task): ReturnType<typeof baseTaskView> => {
    await quine.settings.load();
    const now = new Date();
    const [view] = await withMerge([await baseTaskView(s, task, externalBlockers, (t) => archiveOrigin(t, quine.settings, now, quine.taskArchive.get(t.id)), ignoredLog, ticketCompleted, pausedOf, noticesOf)], true);
    const done = view as Awaited<ReturnType<typeof baseTaskView>>;
    // Summe der Kosten (Entscheidung 0035); ohne Meldungen fehlt das Feld
    const entries = await quine.runUsage.list({ taskIds: [task.id] });
    if (entries.length > 0) done.usage = summarize(entries);
    return done;
  };
  const taskViews = async (s: StorageProvider, list: Task[]): ReturnType<typeof baseTaskViews> => {
    await quine.settings.load();
    const now = new Date();
    return withMerge(await baseTaskViews(s, list, externalBlockers, (t) => archiveOrigin(t, quine.settings, now, quine.taskArchive.get(t.id)), ignoredLog, ticketCompleted, pausedOf, noticesOf));
  };
  const withRunUsage = async <R extends { id: Id }>(runs: R[]): Promise<Array<R & { usage: RunUsageEntry | null; models?: string[] }>> =>
    Promise.all(
      runs.map(async (run) => {
        const usage = (await quine.runUsage.get(run.id)) ?? null;
        const models = usage === null ? [] : modelNames(usage);
        return { ...run, usage, ...(models.length > 0 ? { models } : {}) };
      }),
    );
  const project = async (id: Id): Promise<Record<string, unknown>> => {
    const found = await storage.projects.get(id);
    if (!found) throw notFound("Projekt", id);
    // Meldung „main rot nach Auto-Merge“ (Entscheidung 0030), solange das Projekt pausiert ist
    await quine.settings.load();
    const autoMergeAlert = await quine.autoMerge.alertOf(found.id);
    const assignment = quine.settings.assignmentOf(found.id);
    return { ...found, ...(autoMergeAlert ? { autoMergeAlert } : {}), ...(assignment.allowed.length > 0 ? { workerAssignment: assignment } : {}) };
  };
  // Einstellungen eines Projekts (Entscheidung 0021 A): Registerwerte (settings.json) und Projektfelder (Datenbank) an einem Ort.
  const projectSettings = async (id: Id): Promise<Record<string, unknown>> => {
    const found = await storage.projects.get(id);
    if (!found) throw notFound("Projekt", id);
    const { name, automation, intakeLabel, trackerPlugin, maxParallelRuns } = found;
    return { projectId: id, project: { name, automation, intakeLabel, trackerPlugin: trackerPlugin ?? null, maxParallelRuns }, settings: await quine.settings.projectEntries(id) };
  };
  // Die Seite „Warteschlange“: Worker, laufende und wartende Aufgaben in Reihenfolge des Schedulers (Priorität, dann Alter)
  const queue = async (): Promise<QueueView> => {
    await quine.settings.load();
    const all = await storage.tasks.list();
    const views = await taskViews(storage, all.filter((t) => t.status === "running" || isWaitingStatus(t.status) || t.status === "queued"));
    // Nacharbeit (anstehender Fix) geht vor Planung und neuem Build; `prWork` steht nur bei Nacharbeit
    const prWork = new Set<string>();
    for (const v of views) if (v.status === "queued" && (await quine.ci.pendingFor(v.id)) !== undefined) prWork.add(v.id);
    const entry = (v: (typeof views)[number]): QueueEntry => ({ taskId: v.id, projectId: v.projectId, title: v.title, status: v.status, priority: v.priority, createdAt: v.createdAt, ...(prWork.has(v.id) ? { prWork: true } : {}), ...(v.waitReason ? { waitReason: v.waitReason } : {}) });
    const order = (a: QueueEntry, b: QueueEntry): number => compareOrder({ tier: a.prWork ? 0 : 1, ...a }, { tier: b.prWork ? 0 : 1, ...b });
    return {
      workers: quine.settings.workerReports().map((w) => ({ workerId: w.workerId, reachable: w.reachable, capacity: effectiveWorkerCapacity(w), busy: w.jobs.length, jobs: w.jobs.map((j) => ({ taskId: j.taskId, runId: j.runId, kind: j.kind, startedAt: j.startedAt })) })),
      running: views.filter((v) => v.status === "running").map(entry).sort(order),
      waiting: views.filter((v) => isWaitingStatus(v.status) && v.split === undefined).map(entry).sort(order),
    };
  };
  return { taskView, taskViews, withRunUsage, project, projectSettings, queue };
}
