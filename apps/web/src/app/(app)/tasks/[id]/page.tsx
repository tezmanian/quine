import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { LiveLog } from "@/components/live-log";
import { LiveRefresh } from "@/components/live-refresh";
import { RunPatch } from "@/components/run-patch";
import { RunReview } from "@/components/run-review";
import { TaskControls } from "@/components/task-controls";
import { getProject, getRunReview, getTask, getUserNames, listPlans, listRuns } from "@/lib/api";
import { displayUser } from "@/lib/user-names";
import { ServerError } from "@/lib/server-client";
import { showsPatch } from "@/lib/patch";
import { externalBlockerText } from "@/lib/board";
import { statusLabel } from "@/lib/status";
import type { Plan } from "@/lib/types";

export const dynamic = "force-dynamic";

const planState = (plan: Plan): { label: string; variant: "success" | "destructive" | "warning" } =>
  plan.approval?.decision === "approved"
    ? { label: "freigegeben", variant: "success" }
    : plan.approval?.decision === "rejected"
      ? { label: "abgelehnt", variant: "destructive" }
      : { label: "wartet auf Entscheidung", variant: "warning" };

function Items({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <p className="text-xs font-medium text-muted-foreground">{title}</p>
      <ul className="list-disc pl-5 text-sm">
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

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
  const [project, plans, runs, names] = await Promise.all([getProject(task.projectId), listPlans(id), listRuns(id), getUserNames().catch(() => [])]);
  // Ergebnisse des Review-Agenten (Läufe der Phase review); ein Fehler hier darf die Seite nicht verhindern.
  const reviews = (await Promise.all(runs.filter((r) => r.phase === "review" && r.status === "succeeded").map((r) => getRunReview(r.id).catch(() => undefined)))).filter((r): r is NonNullable<typeof r> => r !== undefined);
  const pendingPlan = [...plans].reverse().find((p) => p.approval === undefined);

  return (
    <div className="space-y-6">
      <LiveRefresh taskId={id} />
      <div>
        <p className="text-sm text-muted-foreground">
          <Link href="/" className="underline">
            Board
          </Link>{" "}
          · {project.name}
        </p>
        <h1 className="text-2xl font-semibold" data-testid="task-title">
          {task.title}
        </h1>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <Badge variant="secondary" data-testid="task-status">
            {statusLabel(task.status)}
          </Badge>
          {(task.blockedBy.length > 0 || (task.externalBlockers ?? []).length > 0) && (
            <Badge variant="warning" data-testid="task-blocked">
              Blockiert: wartet auf{" "}
              {[...task.blockedBy.map((b) => `${b.id.slice(0, 8)} (${statusLabel(b.status)})`), ...((task.externalBlockers ?? []).length > 0 ? [externalBlockerText(task.externalBlockers ?? [])] : [])].join(", ")}
            </Badge>
          )}
          {task.pullRequest && (
            <a href={task.pullRequest.url} target="_blank" rel="noreferrer" className="text-sm underline" data-testid="pr-link">
              Pull Request #{task.pullRequest.number} auf dem Repo-Hoster öffnen (dort steht der Diff)
            </a>
          )}
        </div>
        {task.createdBy !== undefined && task.createdBy !== "" && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="task-created-by">
            Angelegt von {task.createdByName ?? displayUser(task.createdBy, names)}
          </p>
        )}
        {task.body.trim() !== "" && <p className="mt-3 whitespace-pre-wrap text-sm">{task.body}</p>}
      </div>

      <TaskControls taskId={id} status={task.status} pendingPlan={pendingPlan} />

      <section className="space-y-3" aria-label="Pläne">
        <h2 className="text-lg font-semibold">Pläne</h2>
        {plans.length === 0 && <p className="text-sm text-muted-foreground">Noch kein Plan.</p>}
        {plans.map((plan) => {
          const state = planState(plan);
          return (
            <Card key={plan.id} data-testid="plan">
              <CardHeader>
                <CardTitle>{plan.summary}</CardTitle>
                <CardDescription>
                  <Badge variant={state.variant}>{state.label}</Badge>
                  {plan.approval ? <span className="ml-2">von {displayUser(plan.approval.by, names)}</span> : null}
                  {plan.approval?.comment ? <span className="ml-2">Kommentar: {plan.approval.comment}</span> : null}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                <Items title="Schritte" items={plan.steps} />
                <Items title="Betroffene Dateien" items={plan.files} />
                <Items title="Tests" items={plan.tests} />
                <Items title="Risiken" items={plan.risks} />
              </CardContent>
            </Card>
          );
        })}
      </section>

      <section className="space-y-3" aria-label="Läufe und Live-Log">
        <h2 className="text-lg font-semibold">Läufe</h2>
        <LiveLog runs={runs.map((r) => ({ id: r.id, phase: r.phase, status: r.status }))} />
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
    </div>
  );
}
