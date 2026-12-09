import Link from "next/link";
import { LiveRefresh } from "@/components/live-refresh";
import { getSettings, listProjects, listTasks } from "@/lib/api";
import { archiveLink, groupBoard, maxCardsOf } from "@/lib/board";
import { cardNote, priorityChip, statusChipText, ticketNumber } from "@/lib/board-card";
import { JobNote } from "@/components/job-runtime";
import { jobsByTask, workerInfos } from "@/lib/worker-jobs";
import { pausedOf } from "@/lib/pause";
import { GROUP_CHIP, statusChip, statusColor } from "@/lib/status";

export const dynamic = "force-dynamic";

/**
 * Board: Spalten nach Zustand (mindestens 272 px breit, das Board scrollt waagerecht), kompakte Karten ohne Fließtext.
 * Archivierte Aufgaben fehlen (`archived`, Regel im Server); Endzustände zeigen höchstens `board.maxCards` Karten.
 * Blockierte Aufgaben sind markiert (`blockedBy`, Entscheidung 0005, Punkt 7).
 */
export default async function BoardPage() {
  const [tasks, projects, settings] = await Promise.all([listTasks(), listProjects(), getSettings().catch(() => undefined)]);
  const projectName = new Map(projects.map((p) => [p.id, p.name]));
  const columns = groupBoard(tasks, { keep: ["planning", "awaiting-approval", "running", "in-review", "done"], maxCards: maxCardsOf(settings), paused: pausedOf(settings) });
  const now = new Date();
  const jobs = jobsByTask(settings ? workerInfos(settings.workers, tasks, projects) : []);

  return (
    <div className="space-y-4">
      <LiveRefresh />
      <div className="flex items-baseline justify-between">
        <h1 className="text-2xl font-semibold">Board</h1>
        <Link href="/chat" className="text-sm underline">
          Neue Aufgabe senden
        </Link>
      </div>
      {tasks.length === 0 && (
        <p className="text-muted-foreground" data-testid="board-empty">
          Noch keine Aufgaben. {projects.length === 0 ? <Link href="/projects" className="underline">Zuerst ein Projekt anlegen.</Link> : <Link href="/chat" className="underline">Eine Aufgabe senden.</Link>}
        </p>
      )}
      <div className="flex gap-3 overflow-x-auto pb-2" data-testid="board">
        {columns.map((column) => (
          <section key={column.status} className="min-w-[272px] flex-1 space-y-2" aria-label={column.label} data-testid={`column-${column.status}`}>
            <h2 className="flex items-center gap-2 text-xs font-semibold tracking-wide">
              <span aria-hidden className="inline-block size-2.5 rounded-[2px]" style={{ backgroundColor: statusColor(column.status) }} />
              <span className="uppercase">{column.label}</span>
              <span className="ml-auto font-normal text-muted-foreground" data-testid="column-count">
                {column.total > column.tasks.length ? `${column.tasks.length} von ${column.total}` : column.total}
              </span>
            </h2>
            {column.tasks.map((entry) => {
              const { task, blocked, blockedText } = entry;
              const ticket = ticketNumber(task);
              const prio = priorityChip(task.priority);
              const note = cardNote(entry, now);
              const job = jobs.get(task.id);
              return (
                <Link
                  key={task.id}
                  href={`/tasks/${task.id}`}
                  data-testid="task-card"
                  className="block space-y-1.5 rounded-lg border bg-card p-3 text-card-foreground shadow-sm hover:border-zinc-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
                >
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    {ticket && <span className="font-mono">{ticket}</span>}
                    <span className="truncate">{projectName.get(task.projectId) ?? "unbekanntes Projekt"}</span>
                    {prio && (
                      <span className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 font-medium" style={task.priority === 0 ? GROUP_CHIP.prio0 : GROUP_CHIP.plan}>
                        {prio}
                      </span>
                    )}
                  </div>
                  <p className="line-clamp-2 text-sm font-semibold">{task.title}</p>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="shrink-0 rounded-md px-1.5 py-0.5 font-medium" style={statusChip(task.status)}>
                      {statusChipText(task, blocked)}
                    </span>
                    {job ? (
                      <span className="truncate" data-testid="task-worker">
                        <JobNote kindText={job.job.kindText} shortName={job.worker.shortName} startedAt={job.job.startedAt} />
                      </span>
                    ) : (
                      note !== "" && (
                        <span className="truncate" data-testid={blocked ? "task-waiting" : undefined} title={blocked ? `Wartet auf: ${blockedText}` : undefined}>
                          {note}
                        </span>
                      )
                    )}
                  </div>
                </Link>
              );
            })}
            {archiveLink(column) && (
              <Link href={archiveLink(column) as string} className="block text-xs underline text-muted-foreground" data-testid="column-all">
                Alle anzeigen
              </Link>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
