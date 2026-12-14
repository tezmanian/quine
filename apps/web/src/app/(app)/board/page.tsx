import Link from "next/link";
import { redirect } from "next/navigation";
import { getT } from "@/i18n/server";
import { LiveRefresh } from "@/components/live-refresh";
import { getSettings, listProjects, listTasks, loadSavedViews } from "@/lib/api";
import { canonicalQuery, defaultViewRedirect } from "@/lib/saved-views";
import { archiveLink, groupBoard, maxCardsOf } from "@/lib/board";
import { BoardHeader } from "@/components/board-header";
import { NeedsYouBar } from "@/components/needs-you-bar";
import { diskNeedsYou } from "@/lib/worker-disk";
import { defaultDir, filterTasks, needsYou, parseBoardQuery, resetHref } from "@/lib/board-filter";
import { selectedProjectId } from "@/lib/project-select";
import { CARD_CHIP_ROW_CLASS, CARD_HEAD_CLASS, cardNote, cardPauseControl, priorityChip, splitChip, taskPausedChip, statusChipText, ticketNumber } from "@/lib/board-card";
import { waitReasonText } from "@/lib/wait-reason";
import { JobNote } from "@/components/job-runtime";
import { jobsByTask, workerInfos } from "@/lib/worker-jobs";
import { isPaused, pausedOf } from "@/lib/pause";
import { TaskPause } from "@/components/task-pause";
import { GROUP_CHIP, statusChip, statusColor } from "@/lib/status";

export const dynamic = "force-dynamic";

/**
 * Board: Spalten nach Zustand (mindestens 272 px breit, das Board scrollt waagerecht), kompakte Karten ohne Fließtext.
 * Archivierte Aufgaben fehlen (`archived`, Regel im Server); Endzustände zeigen höchstens `board.maxCards` Karten.
 * Blockierte Aufgaben sind markiert (`blockedBy`, Entscheidung 0005, Punkt 7).
 */
export default async function BoardPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getT();
  const { t } = ctx;
  const raw = await searchParams;
  const param = { get: (name: string): string | null => (Array.isArray(raw[name]) ? ((raw[name] as string[])[0] ?? null) : ((raw[name] as string | undefined) ?? null)) };
  // Standardansicht: nur ohne Filter in der URL und ohne `view=none`; Fehler beim Laden der Ansichten blockieren die Seite nie.
  const saved = await loadSavedViews("board");
  if (saved.kind === "ok") {
    const target = defaultViewRedirect("board", param, saved.views);
    if (target) redirect(target);
  }
  const [tasks, projects, settings] = await Promise.all([listTasks(), listProjects(), getSettings().catch(() => undefined)]);
  const projectName = new Map(projects.map((p) => [p.id, p.name]));
  const query = parseBoardQuery(param, selectedProjectId(param, projects));
  const shown = filterTasks(tasks, query);
  const hits = shown.filter((t) => t.archived !== true).length;
  const columns = groupBoard(tasks, { include: new Set(shown.map((t) => t.id)), t, keep: ["planning", "awaiting-approval", "running", "in-review", "done"], maxCards: maxCardsOf(settings), paused: pausedOf(settings), ...(query.sort ? { sort: { key: query.sort, dir: query.dir ?? defaultDir(query.sort) } } : {}) });
  const pausedProjects = projects.filter((p) => isPaused(settings, p.id) && (query.projectId === undefined || p.id === query.projectId));
  const now = new Date();
  const jobs = jobsByTask(settings ? workerInfos(ctx, settings.workers, tasks, projects) : []);

  return (
    <div className="space-y-4">
      <LiveRefresh />
      <BoardHeader query={query} saved={saved} current={canonicalQuery("board", param)} />
      <NeedsYouBar entries={[...needsYou(t, tasks, query.projectId), ...diskNeedsYou(t, settings?.workers ?? [])]} />
      {pausedProjects.length > 0 && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status" data-testid="board-project-paused">
          {t("pause.note")}:{" "}
          {pausedProjects.map((p, i) => (
            <span key={p.id}>
              {i > 0 && ", "}
              <Link href={`/projects/${p.id}`} className="underline">
                {p.name}
              </Link>
            </span>
          ))}
        </p>
      )}
      {tasks.length === 0 && (
        <p className="text-muted-foreground" data-testid="board-empty">
          {t("board.empty")}{" "}
          {projects.length === 0 ? (
            <Link href="/projects" className="underline">
              {t("board.emptyCreateProject")}
            </Link>
          ) : (
            <Link href="/chat" className="underline">
              {t("board.emptySendTask")}
            </Link>
          )}
        </p>
      )}
      {tasks.length > 0 && hits === 0 && (
        <p className="text-muted-foreground" data-testid="board-no-match">
          {t("board.noMatch")}{" "}
          <Link href={resetHref(query)} className="underline">
            {t("board.resetFilter")}
          </Link>
        </p>
      )}
      <div className="flex gap-3 overflow-x-auto pb-2" data-testid="board">
        {columns.map((column) => (
          <section key={column.status} className="min-w-[272px] flex-1 space-y-2" aria-label={column.label} data-testid={`column-${column.status}`}>
            <h2 className="flex items-center gap-2 text-xs font-semibold tracking-wide">
              <span aria-hidden className="inline-block size-2.5 rounded-[2px]" style={{ backgroundColor: statusColor(column.status) }} />
              <span className="uppercase">{column.label}</span>
              <span className="ml-auto font-normal text-muted-foreground" data-testid="column-count">
                {column.total > column.tasks.length ? t("board.countOf", { shown: column.tasks.length, total: column.total }) : column.total}
              </span>
            </h2>
            {column.tasks.map((entry) => {
              const { task, blocked, blockedText } = entry;
              const ticket = ticketNumber(task);
              const prio = priorityChip(t, task.priority);
              const note = cardNote(t, entry, now);
              const job = jobs.get(task.id);
              const control = cardPauseControl(task, entry.paused === true);
              const pausedChip = taskPausedChip(t, entry);
              const partsChip = splitChip(t, task);
              return (
                <div key={task.id} className="group/card relative space-y-1.5 rounded-lg border bg-card p-3 text-card-foreground shadow-sm hover:border-zinc-400 focus-within:border-zinc-400" data-testid="task-card-wrap">
                  <div className={CARD_HEAD_CLASS}>
                    {ticket && <span className="font-mono">{ticket}</span>}
                    <span className="min-w-0 truncate">{projectName.get(task.projectId) ?? t("common.unknownProject")}</span>
                    {prio && (
                      <span className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 font-medium" style={task.priority === 0 ? GROUP_CHIP.prio0 : GROUP_CHIP.plan}>
                        {prio}
                      </span>
                    )}
                    {control && (
                      <div className={`relative z-10 shrink-0 ${prio ? "" : "ml-auto"}`} data-testid="card-pause">
                        <TaskPause taskId={task.id} paused={task.paused ? { at: task.paused.at, by: task.paused.by } : undefined} compact />
                      </div>
                    )}
                  </div>
                  <Link
                    href={`/tasks/${task.id}`}
                    data-testid="task-card"
                    className="line-clamp-2 text-sm font-semibold after:absolute after:inset-0 after:rounded-lg after:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
                  >
                    {task.title}
                  </Link>
                  {entry.warnings.map((w) => (
                    <p key={w.id} className="truncate text-xs font-medium text-amber-700" data-testid="task-dependency-warning" title={w.text}>
                      ⚠ {w.text}
                    </p>
                  ))}
                  {task.waitReason && (
                    <p className="truncate text-xs text-amber-700" data-testid="task-wait-reason" data-code={task.waitReason.code} title={waitReasonText(ctx, task.waitReason)}>
                      {waitReasonText(ctx, task.waitReason)}
                    </p>
                  )}
                  <div className={CARD_CHIP_ROW_CLASS} data-testid="card-chip-row">
                    <span className="max-w-full shrink-0 truncate rounded-md px-1.5 py-0.5 font-medium" style={statusChip(task.status)} title={statusChipText(t, task, blocked)} data-testid="task-status-chip">
                      {statusChipText(t, task, blocked)}
                    </span>
                    {partsChip && (
                      <span className="shrink-0 rounded-md border bg-muted px-1.5 py-0.5 font-medium text-foreground" title={partsChip.title} data-testid="task-split-chip">
                        {partsChip.text}
                      </span>
                    )}
                    {task.stale && (
                      <span className="shrink-0 rounded-md border border-sky-300 bg-sky-100 px-1.5 py-0.5 font-medium text-sky-900" data-testid="task-stale-chip" data-state={task.stale.state}>
                        {t(`board.stale.${task.stale.state}`)}
                      </span>
                    )}
                    {task.kind && (
                      <span className="shrink-0 rounded-md border bg-muted px-1.5 py-0.5 font-medium text-foreground" data-testid="task-kind-chip" title={t("board.kindTitle", { kind: task.kind })}>
                        {task.kind}
                      </span>
                    )}
                    {pausedChip && (
                      <span className="shrink-0 rounded-md border border-amber-300 bg-amber-100 px-1.5 py-0.5 font-medium text-amber-900" data-testid="task-paused-chip">
                        {pausedChip}
                      </span>
                    )}
                    {job ? (
                      <span className="min-w-0 truncate" data-testid="task-worker">
                        <JobNote kindText={job.job.kindText} shortName={job.worker.shortName} startedAt={job.job.startedAt} />
                      </span>
                    ) : (
                      note !== "" && (
                        <span className="min-w-0 truncate" data-testid={blocked ? "task-waiting" : undefined} title={blocked ? t("card.waitingFor", { text: blockedText }) : note}>
                          {note}
                        </span>
                      )
                    )}
                  </div>
                </div>
              );
            })}
            {archiveLink(column) && (
              <Link href={archiveLink(column) as string} className="block text-xs underline text-muted-foreground" data-testid="column-all">
                {t("board.showAll")}
              </Link>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
