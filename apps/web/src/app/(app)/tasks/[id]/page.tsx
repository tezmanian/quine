import Link from "next/link";
import { notFound } from "next/navigation";
import { JobRuntime } from "@/components/job-runtime";
import { LastRun } from "@/components/last-run";
import { LiveRefresh } from "@/components/live-refresh";
import { OlderPlan, PlanCard } from "@/components/plan-card";
import { RunPatch } from "@/components/run-patch";
import { RunReview } from "@/components/run-review";
import { TaskControls } from "@/components/task-controls";
import { TaskSteps } from "@/components/task-steps";
import { TaskTimeline } from "@/components/task-timeline";
import { getProject, getRunReview, getSettings, getTask, getUserNames, listPlans, listRuns, listTasks } from "@/lib/api";
import { externalBlockerText } from "@/lib/board";
import { showsPatch } from "@/lib/patch";
import { ServerError } from "@/lib/server-client";
import { AUTOMATION_LABELS, GROUP_CHIP, statusChip, statusLabel } from "@/lib/status";
import { blockedTasks } from "@/lib/task-blocking";
import { buildSteps, taskRef } from "@/lib/task-steps";
import { buildTimeline, planTimes } from "@/lib/task-timeline";
import { jobsByTask, workerInfos } from "@/lib/worker-jobs";
import { displayUser } from "@/lib/user-names";

export const dynamic = "force-dynamic";

const chipClass = "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium";
const dateTime = (at: string): string => new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short" }).format(new Date(at));

export default async function TaskPage({ params }: { params: Promise<{ id: string }> }) {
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
  const [project, plans, runs, names, allTasks, settings] = await Promise.all([
    getProject(task.projectId),
    listPlans(id),
    listRuns(id),
    getUserNames().catch(() => []),
    listTasks().catch(() => []),
    getSettings().catch(() => undefined),
  ]);
  // Ergebnisse des Review-Agenten (Läufe der Phase review); ein Fehler hier darf die Seite nicht verhindern.
  const reviews = (await Promise.all(runs.filter((r) => r.phase === "review" && r.status === "succeeded").map((r) => getRunReview(r.id).catch(() => undefined)))).filter((r): r is NonNullable<typeof r> => r !== undefined);

  const ref = taskRef(task);
  const steps = buildSteps({ status: task.status, sourceKind: task.source.kind, runs, plans });
  const timeline = buildTimeline(task, runs, plans, reviews, names);
  const times = planTimes(plans, runs);
  const blocking = blockedTasks(id, allTasks);
  const current = plans.at(-1);
  const older = plans.slice(0, -1);
  const external = task.externalBlockers ?? [];
  const waiting = task.blockedBy.length > 0 || external.length > 0;
  const creator = task.createdBy !== undefined && task.createdBy !== "" ? (task.createdByName ?? displayUser(task.createdBy, names)) : undefined;
  const logRuns = runs.map((r) => ({ id: r.id, phase: r.phase, status: r.status }));
  const chip = statusChip(task.status);
  // Läuft ein Job der Aufgabe, steht er in den Details (Meldung des Workers, höchstens 60 s alt).
  const running = jobsByTask(settings ? workerInfos(settings.workers, [task], [project]) : []).get(id);

  return (
    <div className="space-y-6">
      <LiveRefresh taskId={id} />

      <header className="space-y-3">
        <p className="text-sm text-muted-foreground">
          <Link href="/" className="underline">
            Board
          </Link>{" "}
          / {project.name} / {ref.text}
        </p>
        <h1 className="text-[26px] font-semibold leading-tight" data-testid="task-title">
          {task.title}
        </h1>
        <div className="flex flex-wrap items-center gap-3">
          <span className={chipClass} style={chip} data-testid="task-status">
            {statusLabel(task.status)}
          </span>
          {task.priority <= 1 && (
            <span className={chipClass} style={GROUP_CHIP.prio0} data-testid="task-priority">
              Prio {task.priority}
            </span>
          )}
          {task.source.url && (
            <a href={task.source.url} target="_blank" rel="noreferrer" className="text-sm underline" data-testid="ticket-link">
              {ref.ticket ? `Ticket ${ref.text} auf GitHub` : "Ticket auf GitHub"}
            </a>
          )}
          {creator !== undefined && (
            <span className="text-xs text-muted-foreground" data-testid="task-created-by">
              Angelegt von {creator} · {dateTime(task.createdAt)}
            </span>
          )}
          <div className="ml-auto">
            <TaskControls taskId={id} status={task.status} />
          </div>
        </div>
        <TaskSteps steps={steps} />
        {task.body.trim() !== "" && <p className="whitespace-pre-wrap text-sm">{task.body}</p>}
      </header>

      <div className="grid gap-6 min-[1100px]:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-6">
          {current ? <PlanCard taskId={id} plan={current} number={plans.length} createdAt={times.get(current.id)} status={task.status} sourceKind={task.source.kind} /> : <p className="text-sm text-muted-foreground">Noch kein Plan.</p>}
          {older.length > 0 && (
            <section className="space-y-2" aria-label="Ältere Pläne">
              <h2 className="text-sm font-semibold">Ältere Pläne</h2>
              {older.map((plan, i) => (
                <OlderPlan key={plan.id} plan={plan} number={i + 1} createdAt={times.get(plan.id)} names={names} />
              ))}
            </section>
          )}

          <section className="space-y-3" aria-label="Verlauf">
            <h2 className="text-lg font-semibold">Verlauf</h2>
            <TaskTimeline entries={timeline} />
          </section>

          {(runs.some(showsPatch) || reviews.length > 0 || runs.some((r) => r.summary)) && (
            <section className="space-y-3" aria-label="Ergebnisse">
              {runs.filter(showsPatch).map((r) => (
                <RunPatch key={r.id} taskId={id} run={r} />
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
          <section className="space-y-2 rounded-lg border p-4" aria-label="Details">
            <h2 className="text-sm font-semibold">Details</h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-sm">
              <dt className="text-muted-foreground">Projekt</dt>
              <dd>{project.name}</dd>
              <dt className="text-muted-foreground">Stufe</dt>
              <dd>{AUTOMATION_LABELS[project.automation] ?? project.automation}</dd>
              {running && (
                <>
                  <dt className="text-muted-foreground">Worker</dt>
                  <dd data-testid="task-running-on">
                    Läuft auf {running.worker.shortName} (<JobRuntime startedAt={running.job.startedAt} />)
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">Pull Request</dt>
              <dd>
                {task.pullRequest ? (
                  <a href={task.pullRequest.url} target="_blank" rel="noreferrer" className="underline" data-testid="pr-link">
                    Pull Request #{task.pullRequest.number} auf dem Repo-Hoster öffnen (dort steht der Diff)
                  </a>
                ) : (
                  "–"
                )}
              </dd>
              <dt className="text-muted-foreground">Wartet auf</dt>
              <dd data-testid={waiting ? "task-blocked" : undefined}>
                {!waiting && "–"}
                <ul className="space-y-0.5">
                  {task.blockedBy.map((b) => (
                    <li key={b.id}>
                      <Link href={`/tasks/${b.id}`} className="underline">
                        {b.id.slice(0, 8)}
                      </Link>{" "}
                      ({statusLabel(b.status)})
                    </li>
                  ))}
                  {external.map((e) => (
                    <li key={e}>{externalBlockerText([e])}</li>
                  ))}
                </ul>
              </dd>
              <dt className="text-muted-foreground">Blockiert</dt>
              <dd data-testid="task-blocking">
                {blocking.length === 0 && "–"}
                <ul className="space-y-0.5">
                  {blocking.map((t) => (
                    <li key={t.id}>
                      <Link href={`/tasks/${t.id}`} className="underline">
                        {t.title}
                      </Link>{" "}
                      ({statusLabel(t.status)})
                    </li>
                  ))}
                </ul>
              </dd>
            </dl>
          </section>

          <section className="space-y-2" aria-label="Letzter Lauf">
            <h2 className="text-sm font-semibold">Letzter Lauf</h2>
            <LastRun runs={logRuns} />
          </section>
        </aside>
      </div>
    </div>
  );
}
