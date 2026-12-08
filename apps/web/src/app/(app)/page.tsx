import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { LiveRefresh } from "@/components/live-refresh";
import { listProjects, listTasks } from "@/lib/api";
import { groupBoard } from "@/lib/board";

export const dynamic = "force-dynamic";

/** Board: Spalten nach Zustand, blockierte Aufgaben markiert (`blockedBy`, Entscheidung 0005, Punkt 7). */
export default async function BoardPage() {
  const [tasks, projects] = await Promise.all([listTasks(), listProjects()]);
  const projectName = new Map(projects.map((p) => [p.id, p.name]));
  const columns = groupBoard(tasks, { keep: ["planning", "awaiting-approval", "running", "in-review", "done"] });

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
          <section key={column.status} className="w-64 shrink-0 space-y-2" aria-label={column.label} data-testid={`column-${column.status}`}>
            <h2 className="text-sm font-semibold">
              {column.label} <span className="text-muted-foreground">({column.tasks.length})</span>
            </h2>
            {column.tasks.map(({ task, blocked, blockedText }) => (
              <Card key={task.id} data-testid={`task-card`}>
                <CardHeader className="p-3">
                  <CardTitle className="text-sm">
                    <Link href={`/tasks/${task.id}`} className="hover:underline">
                      {task.title}
                    </Link>
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-1 p-3 pt-0 text-xs text-muted-foreground">
                  <p>{projectName.get(task.projectId) ?? "unbekanntes Projekt"}</p>
                  {blockedText !== "" && (
                    <p data-testid="task-waiting">
                      {blocked && <Badge variant="warning">Blockiert</Badge>} Wartet auf: {blockedText}
                    </p>
                  )}
                  {task.pullRequest && (
                    <p>
                      <a href={task.pullRequest.url} className="underline" target="_blank" rel="noreferrer">
                        Pull Request #{task.pullRequest.number}
                      </a>
                    </p>
                  )}
                </CardContent>
              </Card>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
