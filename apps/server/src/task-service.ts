import type { AutomationLevel, Id, Logger, Plan, Project, StorageProvider, Task } from "@quine/plugin-sdk";
import { SYNCABLE, canIgnore } from "./dependencies.js";
import type { DependencyIgnoreLog } from "./dependency-ignore-log.js";
import { cleanOverride, overrideFieldsSchema, type RawOverride, type RunOverrideStore } from "./run-override.js";
import { ApiError, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";
import type { TrackerRegistry } from "./intake.js";
import { latestPullRequest, type ScmRegistry } from "./pull-requests.js";
import type { ReviewStats } from "./review-stats.js";
import type { LearningEvents } from "./learning-events.js";
import type { ReviewAgent } from "./review-agent.js";
import type { PlanReviews } from "./plan-review.js";
import type { TaskSplits } from "./task-split.js";
import { manualArchiveHolds } from "./archive.js";
import type { ArchiveEntry, TaskArchiveStore } from "./task-archive.js";
import type { PauseEntry, TaskPauseStore } from "./task-pause.js";
import { withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";
import type { EventQueue, TaskWorkflow } from "./workflow.js";
import type { WorkerService } from "./worker-service.js";

export interface NewProject {
  name: string;
  repoUrl: string;
  scmPlugin: string;
  trackerPlugin?: string | undefined;
  automation: AutomationLevel;
  intakeLabel: string;
  maxParallelRuns: number;
}

export interface NewTask {
  projectId: Id;
  title: string;
  body: string;
  priority: number;
  dependsOn: Id[];
  /** Wer die Aufgabe anlegt: Benutzer-ID, `system` oder `github:<login>` */
  createdBy?: string | undefined;
}

export interface Decision {
  by: string;
  comment?: string | undefined;
}

/**
 * Schreibende Aktionen der REST-API (Projekte, Aufgaben, Planentscheidungen).
 * Jede Aktion ist eine Transaktion; Statusänderungen laufen über `TaskWorkflow`.
 */
export class TaskService {
  private reviewAgent: Pick<ReviewAgent, "resetGate"> | undefined;

  constructor(
    private readonly deps: {
      uow: UnitOfWork;
      workflow: TaskWorkflow;
      worker: WorkerService;
      scm: ScmRegistry;
      trackers: TrackerRegistry;
      log: Logger;
      now: () => Date;
      /** Verlauf des Ignorierens von Abhängigkeiten (Entscheidung 0028) */
      ignoreLog?: Pick<DependencyIgnoreLog, "record">;
      /** Rohdaten für den Lernlauf (Entscheidung 0033): Änderungswünsche von Menschen */
      learning?: Pick<LearningEvents, "record">;
      /** Trefferquote der Reviews (Entscheidung 0033): Änderungswunsch eines Menschen nach „keine Befunde“ */
      stats?: Pick<ReviewStats, "noteHumanChanges">;
      /** Aufräumen nach erfolgreichem Archivieren (z. B. Plan-Flags der Scorecard); Fehler werden nur gewarnt */
      onArchived?: (taskId: Id) => Promise<void>;
      /** Pause einzelner Aufgaben (`<dataDir>/task-pause.json`) */
      pauses?: TaskPauseStore;
      /** Handarchivierung (`<dataDir>/task-archive.json`) */
      archive?: TaskArchiveStore;
      /** Varianten der Planer (Entscheidung 0036, Baustein C): für die Freigabe einer anderen Variante */
      planReviews?: Pick<PlanReviews, "variantsOf" | "chose">;
      /** Zerlegungen (Entscheidung 0040): nach der Freigabe eines Plans mit Zerlegung die Teil-Tickets anlegen; ohne: nichts */
      splits?: Pick<TaskSplits, "approved">;
      /** Abweichung nur für den nächsten Lauf (`<dataDir>/run-override.json`); ohne: `override` wird nicht angenommen */
      runOverrides?: Pick<RunOverrideStore, "set">;
      /** Rolle des aktiven Agenten des Projekts mit dieser Kennung; `undefined`, wenn es keinen aktiven gibt */
      overrideAgentRole?: (projectId: Id, agentId: string) => string | undefined;
      /** Phase 1 hat keinen Triage-Agenten: neue Aufgaben gehen direkt weiter nach `planning`. */
      autoTriage: boolean;
    },
  ) {}

  private projectDefaults: { updateProjectValues(projectId: Id, changes: Record<string, string>): Promise<void> } | undefined;

  /** Der Review-Agent entsteht vor dem Dienst, braucht ihn aber selbst (Änderungswunsch bei `gate`): wird nachgereicht. */
  setReviewAgent(reviewAgent: Pick<ReviewAgent, "resetGate"> | undefined): void {
    this.reviewAgent = reviewAgent;
  }

  /** Einstellungen für das Seeding neuer Projekte (`review.changes = auto`); per Setter, weil sie nach dem Dienst entstehen können. */
  setProjectDefaults(settings: { updateProjectValues(projectId: Id, changes: Record<string, string>): Promise<void> } | undefined): void {
    this.projectDefaults = settings;
  }

  async createProject(input: NewProject): Promise<Project> {
    // Nur Repos auf den Hosts des SCM-Plugins (Entscheidung 0011, Punkt 4); sonst 400, bevor etwas gespeichert wird.
    await this.deps.scm.checkRepo(input.scmPlugin, input.repoUrl);
    if (input.trackerPlugin !== undefined) this.deps.trackers.check(input.trackerPlugin);
    const project: Project = {
      id: uuidv7(),
      name: input.name,
      repoUrl: input.repoUrl,
      scmPlugin: input.scmPlugin,
      automation: input.automation,
      intakeLabel: input.intakeLabel,
      maxParallelRuns: input.maxParallelRuns,
      ...(input.trackerPlugin === undefined ? {} : { trackerPlugin: input.trackerPlugin }),
    };
    const created = await this.deps.uow.run((tx) => tx.projects.insert(project));
    // Neue Projekte starten mit `review.changes = auto`; die Registry behält `replan`, damit bestehende Projekte unverändert bleiben. Fehler nur gewarnt.
    try {
      await this.projectDefaults?.updateProjectValues(created.id, { "review.changes": "auto" });
    } catch (error) {
      this.deps.log.warn("Standard review.changes = auto konnte für das neue Projekt nicht gesetzt werden", { projectId: created.id, message: error instanceof Error ? error.message : String(error) });
    }
    return created;
  }

  /** Prüfung vor dem Schreiben (Ticketsystem muss geladen sein); wirft 400, ändert nichts. */
  checkProjectPatch(patch: { trackerPlugin?: string | null }): void {
    if (typeof patch.trackerPlugin === "string") this.deps.trackers.check(patch.trackerPlugin);
  }

  async updateProject(
    id: Id,
    patch: { name?: string; automation?: AutomationLevel; maxParallelRuns?: number; intakeLabel?: string; trackerPlugin?: string | null },
  ): Promise<Project> {
    this.checkProjectPatch(patch);
    // `null` entfernt das Ticketsystem: Das Repo der Storage-Schicht ignoriert `undefined`, speichert `null` aber als leer.
    // Der Typ `Project.trackerPlugin` im SDK kennt `null` nicht (das SDK bleibt unverändert), daher der Cast.
    const change = patch as Partial<Project>;
    return this.deps.uow.run(async (tx) => {
      if (!(await tx.projects.get(id))) throw notFound("Projekt", id);
      return tx.projects.update(id, change);
    });
  }

  /** Legt eine Aufgabe an (Chat) und führt sie, wenn `autoTriage` gilt, über `triage` und `triaged` nach `planning`. */
  async createTask(input: NewTask, createdBy?: string): Promise<Task> {
    return this.deps.uow.run((tx, out) => this.createTaskFrom(tx, out, { ...input, ...(createdBy === undefined ? {} : { createdBy }) }, { kind: "chat" }));
  }

  /**
   * Gemeinsame Anlege-Logik für Chat und Ticket-Annahme: Insert, `task.created`, dann (bei `autoTriage`) `triage` und `triaged`.
   * Läuft in der Transaktion des Aufrufers.
   */
  async createTaskFrom(tx: StorageProvider, out: EventQueue, input: NewTask, source: Task["source"]): Promise<Task> {
    if (!(await tx.projects.get(input.projectId))) throw notFound("Projekt", input.projectId);
    for (const dependency of input.dependsOn) {
      if (!(await tx.tasks.get(dependency))) {
        throw new ApiError(400, "unknown_dependency", `Abhängigkeit ${dependency} existiert nicht`);
      }
    }
    const stamp = this.deps.now().toISOString();
    const task = await tx.tasks.insert({
      id: uuidv7(),
      projectId: input.projectId,
      title: input.title,
      body: input.body,
      source,
      status: "new",
      priority: input.priority,
      dependsOn: input.dependsOn,
      ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
      createdAt: stamp,
      updatedAt: stamp,
    });
    out.push({ type: "task.created", task });
    if (!this.deps.autoTriage) return task;
    await this.deps.workflow.apply(tx, task.id, "triage", out);
    return this.deps.workflow.apply(tx, task.id, "triaged", out);
  }

  /** `cancel`: Endzustand; laufende Läufe werden abgebrochen, ihre Jobs freigegeben. */
  async cancelTask(id: Id, reason?: string): Promise<Task> {
    let release: () => void = () => {};
    const task = await this.deps.uow.run(async (tx, out) => {
      const updated = await this.deps.workflow.apply(tx, id, "cancel", out, reason);
      release = await this.deps.worker.cancelRuns(tx, id);
      return updated;
    });
    release();
    return task;
  }

  /**
   * Änderungen am Ergebnis anfordern (`in-review` → `changes-requested`). Der Kommentar geht an den Planer bzw. Umsetzer der
   * nächsten Runde (er wird als Abschnitt an den Text der Aufgabe gehängt, den beide Prompts enthalten; der Plan wird in den Stufen
   * „Vorschlag“ und „Halbautomatisch“ neu erstellt, im Autopilot wird direkt neu umgesetzt) und, falls es einen offenen PR gibt, als
   * Kommentar dorthin (ein Fehler dabei wird nur geloggt).
   * `source: "review"` (Änderungswunsch aus dem PR-Review, Entscheidung 0022): Der Text ist schon entschärft, und der Kommentar im PR
   * bekommt eine Quine-Markierung, damit er nie als Feedback gelesen wird.
   * `source: "review-agent"` (Review-Agent mit `gate`, Baustein C): wie `review`, aber mit eigener Markierung `review-agent`. Nur die
   * `source: "fix"` (Nachbesserung über den Plan hinaus, Entscheidung 0027): Markierung `fix`, setzt den Zähler des Gates ebenfalls nie zurück.
   * Die anderen Quellen (Web-UI, PR-Review) sind menschlich und setzen den Zähler des Gates zurück; der Review-Agent nie.
   */
  async requestChanges(id: Id, comment: string, source?: "review" | "review-agent" | "fix", override?: RawOverride): Promise<{ task: Task; prCommented: boolean }> {
    const stamp = this.deps.now().toISOString();
    const target = await this.deps.uow.run(async (tx, out) => {
      const task = await tx.tasks.get(id);
      if (!task) throw notFound("Aufgabe", id);
      const project = await tx.projects.get(task.projectId);
      const pr = latestPullRequest(await tx.runs.list({ taskId: id }));
      // Zuerst der Übergang: In jedem anderen Zustand als `in-review` gibt es 409 und nichts wird geändert.
      await this.deps.workflow.apply(tx, id, "changes-requested", out, comment);
      this.checkOverride(task.projectId, override);
      const body = `${task.body.trimEnd()}${task.body.trim() === "" ? "" : "\n\n"}---\nÄnderungswunsch (${stamp}): ${comment}`;
      const updated = await tx.tasks.update(id, { body });
      return { task: updated, project, pr };
    });
    await this.saveOverride(id, override);
    if (source !== "review-agent" && source !== "fix") {
      // Änderungswunsch eines Menschen (Web-UI oder PR-Review): Rohdaten für den Lernlauf (Fehler dabei ändern nichts)
      const projectId = target.project?.id;
      if (projectId !== undefined) await this.deps.learning?.record(projectId, { source: "feedback", text: `Änderungswunsch: ${comment}`, ref: { taskId: id, ...(target.pr ? { pr: target.pr.number } : {}) } });
      await this.deps.stats?.noteHumanChanges(id, comment);
      // Ein Mensch hat Änderungen verlangt: Der Review-Agent darf wieder einmal Änderungen verlangen.
      await this.reviewAgent?.resetGate(id).catch((error: unknown) => this.deps.log.warn("review-agent.json: Zähler konnte nicht zurückgesetzt werden", { taskId: id, message: (error instanceof Error ? error.message : String(error)).split("\n")[0] }));
    }
    let prCommented = false;
    const entry = target.project ? this.deps.scm.get(target.project.scmPlugin) : undefined;
    if (target.project && entry && target.pr) {
      try {
        const text = `Änderungen angefordert: ${comment}`;
        await entry.scm.comment(target.project.repoUrl, target.pr.number, source === "review" ? withMarker(text, "review-feedback", id) : source === "review-agent" ? withMarker(text, "review-agent", id) : source === "fix" ? withMarker(text, "fix", id) : text);
        prCommented = true;
      } catch (error) {
        this.deps.log.warn("Kommentar am Pull Request fehlgeschlagen", { taskId: id, message: (error instanceof Error ? error.message : String(error)).split("\n")[0] });
      }
    }
    return { task: target.task, prCommented };
  }

  /**
   * `retry` aus `failed`: nach `queued`, wenn ein freigegebener Plan existiert, sonst nach `planning`. Aus `cancelled` immer nach
   * `planning` (neuer Plan, Entscheidung 0025). `note` (Hinweis beim Neustart aus dem Ticket, schon entschärft) wird als Abschnitt an den
   * Text der Aufgabe gehängt, aber nur, wenn der Übergang gelingt.
   */
  async retryTask(id: Id, note?: string, override?: RawOverride): Promise<Task> {
    const result = await this.deps.uow.run(async (tx, out) => {
      const task = await this.deps.workflow.apply(tx, id, "retry", out);
      this.checkOverride(task.projectId, override);
      if (note === undefined || note.trim() === "") return task;
      const body = `${task.body.trimEnd()}${task.body.trim() === "" ? "" : "\n\n"}---\nHinweis beim Neustart (${this.deps.now().toISOString()}): ${note}`;
      return tx.tasks.update(id, { body });
    });
    await this.saveOverride(id, override);
    return result;
  }

  /**
   * Prüft die Abweichung für den nächsten Lauf (400 `invalid_override`; wirft in der Transaktion, also bleibt der Übergang aus):
   * Modell nach `AGENT_MODEL_PATTERN`, Aufwand aus `EFFORTS`, `agentId` = aktiver Agent des Projekts der Rolle planner oder implementer.
   */
  private checkOverride(projectId: Id, override: RawOverride | undefined): void {
    if (override === undefined) return;
    const parsed = overrideFieldsSchema.safeParse(override);
    if (!parsed.success) throw new ApiError(400, "invalid_override", "Ungültige Abweichung: Modell oder Aufwand passen nicht");
    const agentId = parsed.data.agentId;
    if (agentId === undefined || agentId === "") return;
    const role = this.deps.overrideAgentRole?.(projectId, agentId);
    if (role !== "planner" && role !== "implementer") throw new ApiError(400, "invalid_override", "Ungültige Abweichung: kein aktiver Agent der Rolle Planner oder Developer mit dieser Kennung");
  }

  /** Merkt die Abweichung nach gelungenem Übergang (leer löscht eine alte); ein Fehler beim Speichern ändert den Übergang nicht. */
  private async saveOverride(taskId: Id, override: RawOverride | undefined): Promise<void> {
    if (!this.deps.runOverrides) return;
    try {
      await this.deps.runOverrides.set(taskId, cleanOverride(override ?? {}));
    } catch (error) {
      this.deps.log.warn("run-override.json: Abweichung konnte nicht gespeichert werden", { taskId, message: (error instanceof Error ? error.message : String(error)).split("\n")[0] });
    }
  }

  /**
   * Ignoriert die Abhängigkeit `dependencyId` der Aufgabe (Entscheidung 0028): Sie zählt danach als erfüllt. Nur bei Blockern im Endzustand
   * `cancelled`, `rejected` oder `failed` (sonst 409 `dependency_not_ignorable`) und solange die Aufgabe noch nicht gebaut wird
   * (`new` bis `queued`, sonst 409). Doppeltes Ignorieren ist wirkungslos. Ändert nichts am Ticket; der Verlauf vermerkt `by` und die Zeit.
   */
  async ignoreDependency(taskId: Id, dependencyId: Id, by: string): Promise<Task> {
    const stamp = this.deps.now().toISOString();
    const { task, added } = await this.deps.uow.run(async (tx) => {
      const current = await tx.tasks.get(taskId);
      if (!current) throw notFound("Aufgabe", taskId);
      if (!current.dependsOn.includes(dependencyId)) throw new ApiError(400, "unknown_dependency", `Aufgabe ${taskId} hängt nicht von ${dependencyId} ab`);
      const own = current.ignoredDependencies ?? [];
      if (own.includes(dependencyId)) return { task: current, added: false };
      if (!SYNCABLE.has(current.status)) throw new ApiError(409, "task_not_waiting", `Die Aufgabe ist im Status ${current.status}: Abhängigkeiten lassen sich nur vor dem Start ignorieren`);
      const dependency = await tx.tasks.get(dependencyId);
      if (!dependency) throw notFound("Aufgabe", dependencyId);
      if (!canIgnore(dependency.status)) throw new ApiError(409, "dependency_not_ignorable", `Die Abhängigkeit ist im Status ${dependency.status}: ignorieren geht nur bei cancelled, rejected oder failed`);
      return { task: await tx.tasks.update(taskId, { ignoredDependencies: [...own, dependencyId] }), added: true };
    });
    if (added) {
      try {
        await this.deps.ignoreLog?.record(taskId, { dependencyId, by, at: stamp });
      } catch (error) {
        this.deps.log.warn("Verlauf: Ignorieren der Abhängigkeit konnte nicht vermerkt werden", { taskId, message: (error instanceof Error ? error.message : String(error)).split("\n")[0] });
      }
    }
    return task;
  }


  /**
   * Pausiert die Aufgabe (Status bleibt, es gibt keinen neuen Job; ein laufender Job endet normal). Idempotent: Ist sie schon
   * pausiert, bleibt der erste Eintrag. Endzustände (`done`, `cancelled`) lassen sich nicht pausieren, `failed` schon.
   */
  async pauseTask(id: Id, by: string, via: "web" | "label" = "web"): Promise<PauseEntry> {
    const task = await this.deps.uow.read.tasks.get(id);
    if (!task) throw notFound("Aufgabe", id);
    if (task.status === "done" || task.status === "cancelled") throw new ApiError(409, "invalid_state", `Die Aufgabe ist im Status ${task.status}: pausieren geht nicht mehr`);
    return this.requirePauses().pause(id, by, via);
  }

  /** Setzt die Aufgabe fort; sie macht dort weiter, wo sie stand. Idempotent. */
  async resumeTask(id: Id): Promise<boolean> {
    const task = await this.deps.uow.read.tasks.get(id);
    if (!task) throw notFound("Aufgabe", id);
    return this.requirePauses().resume(id);
  }

  /**
   * Archiviert die Aufgabe von Hand (Status bleibt, nichts wird abgebrochen). Nur wenn sie nichts vom Menschen braucht und nichts
   * aktiv ist: nicht `queued`/`running`/`awaiting-approval`/`in-review` (offener PR), kein Lauf `queued`/`running`. Pausierte Aufgaben
   * ohne Lauf gehen. Idempotent. Hinweis: Die Datei liegt nicht in der Transaktion; ein Job kann direkt danach starten.
   */
  async archiveTask(id: Id, by: string): Promise<ArchiveEntry> {
    const store = this.requireArchive();
    const task = await this.deps.uow.read.tasks.get(id);
    if (!task) throw notFound("Aufgabe", id);
    const current = store.get(id);
    if (current && manualArchiveHolds(task, current)) return current;
    const hint = "erst abbrechen oder pausieren";
    if (task.status === "queued" || task.status === "running") throw new ApiError(409, "task_active", `Die Aufgabe ist im Status ${task.status}: ${hint}`);
    if (task.status === "awaiting-approval") throw new ApiError(409, "task_needs_human", "Die Aufgabe wartet auf die Freigabe des Plans: erst entscheiden oder abbrechen");
    if (task.status === "in-review") throw new ApiError(409, "task_needs_human", "Die Aufgabe hat einen offenen Pull Request: erst abbrechen oder den PR abschließen");
    const runs = await this.deps.uow.read.runs.list({ taskId: id });
    if (runs.some((r) => r.status === "queued" || r.status === "running")) throw new ApiError(409, "task_active", `Die Aufgabe hat einen laufenden Lauf: ${hint}`);
    const entry = await store.archive(id, by, task.status);
    try {
      await this.deps.onArchived?.(id);
    } catch (error) {
      this.deps.log.warn("Aufräumen nach dem Archivieren fehlgeschlagen", { taskId: id, message: error instanceof Error ? error.message : String(error) });
    }
    return entry;
  }

  /** Holt die Aufgabe zurück (auch eine automatisch archivierte); die Frist `archiveAfterDays` läuft ab jetzt. Idempotent, ändert den Status nie. */
  async restoreTask(id: Id, by: string): Promise<ArchiveEntry> {
    const store = this.requireArchive();
    const task = await this.deps.uow.read.tasks.get(id);
    if (!task) throw notFound("Aufgabe", id);
    return store.restore(id, by);
  }

  private requireArchive(): TaskArchiveStore {
    if (!this.deps.archive) throw new ApiError(503, "archive_unavailable", "Handarchivierung ist nicht verfügbar");
    return this.deps.archive;
  }

  private requirePauses(): TaskPauseStore {
    if (!this.deps.pauses) throw new ApiError(503, "pause_unavailable", "Aufgabenpause ist nicht verfügbar");
    return this.deps.pauses;
  }

  /** Stufe `suggest`: Der Mensch startet den Build (`approved` → `queued`). */
  startTask(id: Id): Promise<Task> {
    return this.deps.uow.run((tx, out) => this.deps.workflow.apply(tx, id, "start-requested", out));
  }

  async approvePlan(planId: Id, decision: Decision): Promise<{ plan: Plan; task: Task }> {
    const result = await this.deps.uow.run(async (tx, out) => {
      const plan = await this.undecidedPlan(tx, planId);
      const task = await this.deps.workflow.apply(tx, plan.taskId, "plan-approved", out, decision.comment);
      const updated = await tx.plans.update(plan.id, { approval: this.approval(decision, "approved") });
      return { plan: updated, task };
    });
    // Ein Plan mit Zerlegung baut nicht: Nach dem Commit legt der Server die Teil-Tickets an (Fehler dort werden geloggt und sind wiederholbar).
    await this.deps.splits?.approved(result.plan, decision.by);
    return result;
  }

  /**
   * Gibt eine andere Variante der Planer frei (Entscheidung 0036 C): Der offene Plan (die beste Variante) wird als „andere Variante gewählt“
   * abgelehnt, ohne die Aufgabe zu bewegen; die gewählte Variante wird als Plan angelegt (ID = `variantId`) und wie ein Plan freigegeben.
   * Alles in einer Transaktion: Ist der Plan inzwischen entschieden (auch durch `system`), gilt 409. Nur für Aufgaben in `awaiting-approval`.
   * `variantId` = der offene Plan selbst: wie `approvePlan`.
   */
  async approveVariant(planId: Id, variantId: Id, decision: Decision): Promise<{ plan: Plan; task: Task }> {
    const result = await this.deps.uow.run(async (tx, out) => {
      const plan = await this.undecidedPlan(tx, planId);
      const current = await tx.tasks.get(plan.taskId);
      if (!current) throw notFound("Aufgabe", plan.taskId);
      if (current.status !== "awaiting-approval") throw new ApiError(409, "invalid_state", `Aufgabe ${current.id} wartet nicht auf die Freigabe (${current.status})`);
      const variants = await this.deps.planReviews?.variantsOf(plan.taskId);
      const chosen = variants?.find((v) => v.planId === variantId);
      if (!chosen) throw notFound("Variante", variantId);
      if (chosen.planId === plan.id) {
        const task = await this.deps.workflow.apply(tx, plan.taskId, "plan-approved", out, decision.comment);
        return { plan: await tx.plans.update(plan.id, { approval: this.approval(decision, "approved") }), task, switched: false };
      }
      await tx.plans.update(plan.id, { approval: this.approval({ by: decision.by, comment: "andere Variante gewählt" }, "rejected") });
      const created = await tx.plans.insert({ id: chosen.planId, taskId: plan.taskId, ...chosen.plan, author: { agent: chosen.agent } });
      const task = await this.deps.workflow.apply(tx, plan.taskId, "plan-approved", out, decision.comment);
      return { plan: await tx.plans.update(created.id, { approval: this.approval(decision, "approved") }), task, switched: true };
    });
    if (result.switched) await this.deps.planReviews?.chose(result.task.id, variantId).catch((error: unknown) => this.deps.log.warn("plan-review.json: gewählte Variante konnte nicht gemerkt werden", { message: error instanceof Error ? error.message : String(error) }));
    return { plan: result.plan, task: result.task };
  }

  /** Lehnt den Plan ab und schickt die Aufgabe zurück nach `planning` (`rejected` ist nur ein Zwischenzustand). */
  async rejectPlan(planId: Id, decision: Decision & { comment: string }): Promise<{ plan: Plan; task: Task }> {
    return this.deps.uow.run(async (tx, out) => {
      const plan = await this.undecidedPlan(tx, planId);
      await this.deps.workflow.apply(tx, plan.taskId, "plan-rejected", out, decision.comment);
      const task = await this.deps.workflow.apply(tx, plan.taskId, "replan", out, "neuer Plan nach Ablehnung");
      const updated = await tx.plans.update(plan.id, { approval: this.approval(decision, "rejected") });
      return { plan: updated, task };
    });
  }

  private async undecidedPlan(tx: StorageProvider, planId: Id): Promise<Plan> {
    const plan = await tx.plans.get(planId);
    if (!plan) throw notFound("Plan", planId);
    if (plan.approval) {
      throw new ApiError(409, "plan_already_decided", `Plan ${planId} wurde bereits ${plan.approval.decision === "approved" ? "freigegeben" : "abgelehnt"}`);
    }
    return plan;
  }

  private approval(decision: Decision, kind: "approved" | "rejected"): NonNullable<Plan["approval"]> {
    return {
      by: decision.by,
      at: this.deps.now().toISOString(),
      decision: kind,
      ...(decision.comment === undefined ? {} : { comment: decision.comment }),
    };
  }
}
