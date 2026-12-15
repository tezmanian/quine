import Link from "next/link";
import { ProjectScope } from "@/components/current-user";
import { WorkerAssignmentHint } from "@/components/worker-assignment-hint";
import { notFound } from "next/navigation";
import { JobRuntime } from "@/components/job-runtime";
import { LastRun } from "@/components/last-run";
import { TaskViewNav } from "@/components/task-view-nav";
import { parseTaskView, sectionId, type TaskSection } from "@/lib/task-view-params";
import { ClarificationPanel } from "@/components/clarification-panel";
import { FollowUpCard } from "@/components/follow-up-card";
import { TaskOwners } from "@/components/task-owners";
import { LiveRefresh } from "@/components/live-refresh";
import { OlderPlan, PlanCard } from "@/components/plan-card";
import { PreviewDeleted, PreviewGallery } from "@/components/preview-gallery";
import { RunArtifacts } from "@/components/run-artifacts";
import { RunPatch } from "@/components/run-patch";
import { RunReview } from "@/components/run-review";
import { TaskControls } from "@/components/task-controls";
import { TaskShortcuts } from "@/components/task-shortcuts";
import { TaskArchive } from "@/components/task-archive";
import { TaskPause } from "@/components/task-pause";
import { canPauseTask } from "@/lib/pause";
import { TaskSteps } from "@/components/task-steps";
import { TaskStageGraph } from "@/components/task-stage-graph";
import { PrGroup } from "@/components/pr-group";
import { SplitProgressPanel } from "@/components/split-parts";
import { ChatOriginBadge } from "@/components/chat-origin";
import { getT } from "@/i18n/server";
import { TaskTimeline } from "@/components/task-timeline";
import { Tabs } from "@/components/tabs";
import { ChangesTab } from "@/components/changes-tab";
import { TaskDurations } from "@/components/task-durations";
import { buildStageTimeline, setupWindow } from "@/lib/task-durations";
import { getChanges, getChatOrigin, getClarification, getFollowUp, getPlanEvidence, getPlanReview, getProject, getProjectAgents, getRunHistory, getRunReview, getSettings, getTask, getUserNames, listPlans, listRuns, listTasks } from "@/lib/api";
import { AutoMergeHint, StaleHint } from "@/components/auto-merge-hint";
import { QualityScorecard } from "@/components/quality-scorecard";
import { WaitReasonHint } from "@/components/wait-reason-hint";
import { DependencyWarnings } from "@/components/dependency-warnings";
import { externalBlockerText } from "@/lib/board";
import { dependencyWarnings } from "@/lib/dependency-warning";
import { ticketNumber } from "@/lib/board-card";
import { showsPatch } from "@/lib/patch";
import { ServerError } from "@/lib/server-client";
import { GROUP_CHIP, automationLabel, statusChip, statusLabel } from "@/lib/status";
import { blockedTasks } from "@/lib/task-blocking";
import { buildStageGraph } from "@/lib/task-stages";
import { buildSteps, taskRef } from "@/lib/task-steps";
import { previousPlan } from "@/lib/plan-diff";
import { buildTimeline, planTimes } from "@/lib/task-timeline";
import { jobsByTask, workerInfos } from "@/lib/worker-jobs";
import { taskUsageSummary } from "@/lib/usage";
import { displayUser } from "@/lib/user-names";

export const dynamic = "force-dynamic";

const chipClass = "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium";

/** Stati, in denen die Aufgabe auf einen Job wartet (nur dann zählt der Hinweis „Kein zugewiesener Worker erreichbar“) */
const WAITING_FOR_WORKER: ReadonlySet<string> = new Set(["planning", "queued", "in-review"]);

/** Aufgabenseite. Lauf und Abschnitt (`?run=`, `?section=log|plan|review`) stehen in der URL; ein fremder Lauf wird verworfen. */
export default async function TaskPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getT();
  const { t, format, locale } = ctx;
  const { id } = await params;
  let task;
  try {
    task = await getTask(id);
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) notFound();
    throw error;
  }
  // Namen zu Benutzer-IDs: nur mit auth-Plugin gefüllt; ein Fehler hier darf die Seite nicht verhindern.
  // Dasselbe gilt für die Aufgabenliste (für „Blockiert“).
  const needsAgents = task.status === "failed" || task.status === "cancelled" || task.status === "in-review";
  const [project, plans, runs, names, allTasks, settings, projectAgents] = await Promise.all([
    getProject(task.projectId),
    listPlans(id),
    listRuns(id),
    getUserNames().catch(() => []),
    listTasks().catch(() => []),
    getSettings().catch(() => undefined),
    // Agenten für „Nur für diesen Lauf“ (Wiederholen, Nachbessern); ein Fehler hier (älterer Server) darf die Seite nicht verhindern
    needsAgents ? getProjectAgents(task.projectId).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const overrideAgents = (projectAgents?.agents ?? []).filter((a) => a.enabled && (a.role === "planner" || a.role === "implementer")).map((a) => ({ id: a.id, name: a.name, role: a.role }));
  // Ergebnisse des Review-Agenten (Läufe der Phase review); ein Fehler hier darf die Seite nicht verhindern.
  const reviews = (await Promise.all(runs.filter((r) => r.phase === "review" && r.status === "succeeded").map((r) => getRunReview(r.id).catch(() => undefined)))).filter((r): r is NonNullable<typeof r> => r !== undefined);

  // Bewertungen der Prüfer zum aktuellen Plan (Entscheidung 0029 C); ein Fehler hier darf die Seite nicht verhindern.
  // Rückfragen und Verlauf der Klärung (Entscheidung 0034); ein Fehler hier (älterer Server) darf die Seite nicht verhindern.
  const clarification = await getClarification(id).catch(() => undefined);
  const followUp = await getFollowUp(id).catch(() => undefined);
  const chatOrigin = await getChatOrigin(id).catch(() => undefined); // auch Chat-Aufgaben mit Ticket im Tracker
  const lastPlan = plans.at(-1);
  const planReview = lastPlan ? await getPlanReview(lastPlan.id).catch(() => undefined) : undefined;

  // Zitierte Nachweise (Entscheidung 0043 B) aller Pläne; ein Fehler hier darf die Seite nicht verhindern
  const evidence = await getPlanEvidence(task.projectId, plans.flatMap((p) => p.evidenceIds ?? [])).catch(() => ({}));

  const ref = taskRef(task);
  const steps = buildSteps({ status: task.status, sourceKind: task.source.kind, runs, plans }, t);
  const stages = buildStageGraph({ taskId: id, status: task.status, sourceKind: task.source.kind, runs, plans, planReview, clarification, pullRequest: task.pullRequest, prGroup: task.prGroup }, t);
  const byId = new Map(allTasks.map((x) => [x.id, x]));
  // Eltern-Ticket eines Teil-Tickets (Zerlegung): Aufgabe im selben Projekt mit der Ticket-ID des Eltern-Tickets
  const parentTask = task.splitChild ? allTasks.find((x) => x.projectId === task.projectId && x.source.externalId === task.splitChild?.parent) : undefined;
  const warnings = dependencyWarnings(t, task, byId);
  const timeline = buildTimeline(t, task, runs, plans, reviews, names, (depId) => {
    const dep = byId.get(depId);
    return (dep && ticketNumber(dep)) ?? depId.slice(0, 8);
  });
  const times = planTimes(plans, runs);
  // Setup-Abschnitt aus dem Lauf-Verlauf (nur die letzten Läufe der Phasen plan/build); Fehler, gelöschter oder gekürzter Verlauf ⇒ kein Setup-Segment.
  const setups = (
    await Promise.all(
      runs
        .filter((r) => r.startedAt !== undefined && (r.phase === "plan" || r.phase === "build"))
        .slice(-10)
        .map(async (r) => {
          const history = await getRunHistory(r.id).catch(() => undefined);
          const w = history && !history.deleted ? setupWindow(history.events) : undefined;
          return w ? { runId: r.id, ...w } : undefined;
        }),
    )
  ).filter((s): s is NonNullable<typeof s> => s !== undefined);
  const durations = buildStageTimeline({ task, runs, plans, setups, now: new Date().toISOString() });
  const blocking = blockedTasks(id, allTasks);
  const current = plans.at(-1);
  const older = plans.slice(0, -1);
  const external = task.externalBlockers ?? [];
  const waiting = task.blockedBy.length > 0 || external.length > 0;
  const creator = task.createdBy !== undefined && task.createdBy !== "" ? (task.createdByName ?? displayUser(task.createdBy, names)) : undefined;
  const query = (await searchParams) ?? {};
  const view = parseTaskView(query, runs.map((r) => r.id));
  // Reiter „Änderungen“ (`?tab=changes`): nur bei Aufgaben mit PR; ein Fehler des Servers darf die Seite nicht verhindern
  const hasChanges = task.pullRequest !== undefined || (task.prGroup?.length ?? 0) > 0;
  const tab = hasChanges && query["tab"] === "changes" ? "changes" : "overview";
  const changes = tab === "changes" ? await getChanges(id).catch(() => undefined) : undefined;
  const sections: TaskSection[] = [...(runs.length > 0 ? (["log"] as const) : []), ...(plans.length > 0 ? (["plan"] as const) : []), ...(reviews.length > 0 ? (["review"] as const) : [])];
  const logRuns = runs.map((r) => ({ id: r.id, phase: r.phase, status: r.status, patch: r.patch, model: r.model, models: r.models, agentId: r.agentId, effort: r.effort }));
  const chip = statusChip(task.status);
  // Läuft ein Job der Aufgabe, steht er in den Details (Meldung des Workers, höchstens 60 s alt).
  const usage = taskUsageSummary(task.usage, locale);
  const running = jobsByTask(settings ? workerInfos(ctx, settings.workers, [task], [project]) : []).get(id);

  return (
    <ProjectScope projectId={task.projectId}>
    <div className="space-y-6">
      <LiveRefresh taskId={id} />
      <TaskShortcuts status={task.status} planOpen={task.status === "awaiting-approval" && current !== undefined && current.approval === undefined} runs={runs.map((r) => ({ id: r.id, phase: r.phase }))} />

      <DependencyWarnings taskId={id} warnings={warnings} />

      <header className="space-y-3">
        <p className="text-sm text-muted-foreground">
          <Link href="/board" className="underline">
            {t("task.board")}
          </Link>{" "}
          / {project.name} / {ref.text}
        </p>
        <h1 className="text-[26px] font-semibold leading-tight" data-testid="task-title">
          {task.title}
        </h1>
        <div className="flex flex-wrap items-center gap-3">
          <span className={chipClass} style={chip} data-testid="task-status">
            {statusLabel(task.status, t)}
          </span>
          {task.kind && (
            <span className={`${chipClass} border bg-muted text-foreground`} data-testid="task-kind" title={t("board.kindTitle", { kind: task.kind })}>
              {task.kind}
            </span>
          )}
          {task.priority <= 1 && (
            <span className={chipClass} style={GROUP_CHIP.prio0} data-testid="task-priority">
              {t("task.priority", { priority: task.priority })}
            </span>
          )}
          {task.source.url && (
            <a href={task.source.url} target="_blank" rel="noreferrer" className="text-sm underline" data-testid="ticket-link">
              {ref.ticket ? t("task.ticketOnGithub", { ref: ref.text }) : t("task.ticketOnGithubShort")}
            </a>
          )}
          <ChatOriginBadge origin={chatOrigin} />
          {creator !== undefined && (
            <span className="text-xs text-muted-foreground" data-testid="task-created-by">
              {t("task.createdBy", { name: creator, at: format.dateTime(task.createdAt) })}
            </span>
          )}
          <div className="ml-auto">
            <TaskControls taskId={id} status={task.status} agents={overrideAgents} />
          </div>
        </div>
        <TaskPause taskId={id} paused={task.paused ? { at: format.dateTime(task.paused.at), by: task.paused.by } : undefined} canPause={canPauseTask(task)} />
        <TaskArchive
          taskId={id}
          archived={task.archived === true}
          hint={task.archive ? (task.archive.mode === "manual" ? t("taskArchive.hintManual", { by: task.archive.by ?? "?", at: format.dateTime(task.archive.at) }) : t("taskArchive.hintAuto", { at: format.dateTime(task.archive.at) })) : undefined}
        />
        {WAITING_FOR_WORKER.has(task.status) && <WorkerAssignmentHint assignment={task.workerAssignment} scope="task" />}
        <WaitReasonHint reason={task.waitReason} titleOf={(taskId) => byId.get(taskId)?.title} />
        {usage && (
          <p className="text-sm text-muted-foreground" data-testid="task-usage">
            {t("usage.total")}: {t("usage.apiPrice")} ≈ {usage.cost}
            {usage.incomplete ? ` (${t("usage.incomplete")})` : ""} · {usage.tokens} {t("usage.tokens")} · {t("usage.runsCount", { count: usage.runs })}
            <span className="block text-xs" data-testid="task-usage-hint">
              {t("usage.subscriptionHint")}
            </span>
          </p>
        )}
        <TaskSteps steps={steps} />
        <TaskStageGraph stages={stages} />
        <PrGroup group={task.prGroup} status={task.prGroupStatus} reason={task.prGroupReason} />
        <StaleHint stale={task.stale} />
        {task.status === "in-review" && <AutoMergeHint blocker={task.autoMerge} />}
        <QualityScorecard quality={task.quality} />
        {task.body.trim() !== "" && <p className="whitespace-pre-wrap text-sm">{task.body}</p>}
      </header>

      {hasChanges && (
        <Tabs
          items={[
            { id: "overview", label: t("changes.tabOverview"), href: `/tasks/${id}` },
            { id: "changes", label: t("changes.tabChanges"), href: `/tasks/${id}?tab=changes` },
          ]}
          current={tab}
          label={t("changes.tabsLabel")}
          testId="task-tabs"
        />
      )}

      {tab === "changes" ? (
        changes ? <ChangesTab view={changes} status={task.status} /> : <p className="text-sm text-muted-foreground">{t("changes.noPr")}</p>
      ) : (
      <div className="grid gap-6 min-[1100px]:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-6">
          {sections.length > 0 && <TaskViewNav taskId={id} runs={runs.map((r) => ({ id: r.id, phase: r.phase, status: r.status }))} view={view} sections={sections} />}
          {clarification && <ClarificationPanel taskId={id} view={clarification} status={task.status} />}
          {followUp && <FollowUpCard taskId={id} view={followUp} />}
          <div id={sectionId("plan")} className="scroll-mt-4 space-y-6">
          {task.splitChild && (
            <p className="text-sm text-muted-foreground" data-testid="split-child-notice">
              {t("split.child.notice", { index: task.splitChild.index, parent: task.splitChild.parent })}
              {parentTask && (
                <>
                  {" "}
                  <Link href={`/tasks/${parentTask.id}`} className="underline" data-testid="split-parent-link">
                    {t("split.child.open")}
                  </Link>
                </>
              )}
            </p>
          )}
          {task.split && <SplitProgressPanel split={task.split} t={t} />}
          {current ? <PlanCard taskId={id} plan={current} previous={previousPlan(plans, plans.length - 1)} review={planReview} number={plans.length} createdAt={times.get(current.id)} status={task.status} sourceKind={task.source.kind} pendingSplit={task.pendingSplit} evidence={evidence} /> : <p className="text-sm text-muted-foreground">{t("task.noPlan")}</p>}
          <TaskOwners areas={task.owners} />
          {older.length > 0 && (
            <section className="space-y-2" aria-label={t("task.olderPlans")}>
              <h2 className="text-sm font-semibold">{t("task.olderPlans")}</h2>
              {older.map((plan, i) => (
                <OlderPlan key={plan.id} plan={plan} number={i + 1} createdAt={times.get(plan.id)} names={names} previous={previousPlan(plans, i)} evidence={evidence} />
              ))}
            </section>
          )}

          </div>

          <div id={sectionId("log")} className="scroll-mt-4">
            <section id="letzter-lauf" tabIndex={-1} className="space-y-2" aria-label={t("task.lastRun")}>
              <h2 className="text-sm font-semibold">{t("task.lastRun")}</h2>
              <LastRun taskId={id} runs={logRuns} {...(view.run ? { runId: view.run } : {})} />
            </section>
          </div>

          {(runs.some(showsPatch) || runs.some((r) => r.artifacts || r.artifactsDeleted) || reviews.length > 0 || runs.some((r) => r.summary)) && (
            <section id={sectionId("review")} className="scroll-mt-4 space-y-3" aria-label={t("task.results")}>
              {runs.filter(showsPatch).map((r) => (
                <RunPatch key={r.id} taskId={id} run={r} />
              ))}
              {runs.filter((r) => r.artifacts || r.artifactsDeleted).map((r) => (
                <div key={r.id} className="space-y-2">
                  <PreviewGallery run={r} />
                  <PreviewDeleted run={r} />
                  <RunArtifacts taskId={id} run={r} />
                </div>
              ))}
              {reviews.map((review) => (
                <RunReview key={review.runId} review={review} />
              ))}
              {runs.some((r) => r.summary) && (
                <ul className="space-y-1 text-sm text-muted-foreground">
                  {runs
                    .filter((r) => r.summary)
                    .map((r) => (
                      <li key={r.id}>
                        {r.phase}: {r.summary}
                      </li>
                    ))}
                </ul>
              )}
            </section>
          )}
        </div>

        <aside className="min-w-0 space-y-6">
          <section className="space-y-2 rounded-lg border p-4" aria-label={t("task.details")}>
            <h2 className="text-sm font-semibold">{t("task.details")}</h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-sm">
              <dt className="text-muted-foreground">{t("task.project")}</dt>
              <dd>{project.name}</dd>
              <dt className="text-muted-foreground">{t("task.level")}</dt>
              <dd>{automationLabel(project.automation, t)}</dd>
              {running && (
                <>
                  <dt className="text-muted-foreground">{t("task.worker")}</dt>
                  <dd data-testid="task-running-on">
                    {t("worker.runningOn", { worker: running.worker.shortName })} (<JobRuntime startedAt={running.job.startedAt} />)
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">{t("task.pullRequest")}</dt>
              <dd>
                {task.pullRequest ? (
                  <a href={task.pullRequest.url} target="_blank" rel="noreferrer" className="underline" data-testid="pr-link">
                    {t("task.openPr", { number: task.pullRequest.number })}
                  </a>
                ) : (
                  "–"
                )}
              </dd>
              <dt className="text-muted-foreground">{t("task.waitingFor")}</dt>
              <dd data-testid={waiting ? "task-blocked" : undefined}>
                {!waiting && "–"}
                <ul className="space-y-0.5">
                  {task.blockedBy.map((b) => (
                    <li key={b.id}>
                      <Link href={`/tasks/${b.id}`} className="underline">
                        {b.id.slice(0, 8)}
                      </Link>{" "}
                      ({statusLabel(b.status, t)})
                    </li>
                  ))}
                  {external.map((e) => (
                    <li key={e}>{externalBlockerText(t, [e])}</li>
                  ))}
                </ul>
              </dd>
              <dt className="text-muted-foreground">{t("task.blocking")}</dt>
              <dd data-testid="task-blocking">
                {blocking.length === 0 && "–"}
                <ul className="space-y-0.5">
                  {blocking.map((x) => (
                    <li key={x.id}>
                      <Link href={`/tasks/${x.id}`} className="underline">
                        {x.title}
                      </Link>{" "}
                      ({statusLabel(x.status, t)})
                    </li>
                  ))}
                </ul>
              </dd>
            </dl>
          </section>

          <TaskDurations timeline={durations} />

          <section className="space-y-3" aria-label={t("task.history")}>
            <h2 className="text-lg font-semibold">{t("task.history")}</h2>
            <TaskTimeline taskId={id} runs={runs} entries={timeline} />
          </section>
        </aside>
      </div>
      )}
    </div>
    </ProjectScope>
  );
}
