import Link from "next/link";
import { ariaSort, dayText, resultText, sortHref, type ArchiveParams, type SortKey } from "@/lib/archive";
import { ticketNumber } from "@/lib/board-card";
import { getT } from "@/i18n/server";
import { statusChip } from "@/lib/status";
import type { TaskView } from "@/lib/types";

const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "ticket", label: "ga.archive.colTicket" },
  { key: "title", label: "ga.archive.colTitle" },
  { key: "project", label: "ga.archive.colProject" },
  { key: "status", label: "ga.archive.colResult" },
  { key: "pr", label: "ga.archive.colPr" },
  { key: "updatedAt", label: "ga.archive.colClosed" },
];

/** Tabelle der abgeschlossenen Aufgaben; die Spaltenköpfe sind Links, die Sortierung steht in der URL (`aria-sort`). */
export async function ArchiveTable({ tasks, params, projectName }: { tasks: TaskView[]; params: ArchiveParams; projectName: Map<string, string> }) {
  const { t, locale } = await getT();
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-left text-sm" data-testid="archive-table">
        <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            {COLUMNS.map((c) => (
              <th key={c.key} scope="col" aria-sort={ariaSort(params, c.key)} className="px-3 py-2 font-semibold">
                <Link href={sortHref(params, c.key)} className="underline-offset-2 hover:underline">
                  {t(c.label)}
                </Link>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => {
            const ticket = ticketNumber(task);
            return (
              <tr key={task.id} className="border-t" data-testid="archive-row">
                <td className="px-3 py-2 font-mono">
                  {ticket ? task.source.url ? <a href={task.source.url} className="underline" rel="noreferrer">{ticket}</a> : ticket : <span className="text-muted-foreground">–</span>}
                </td>
                <td className="px-3 py-2">
                  <Link href={`/tasks/${task.id}`} className="font-medium underline-offset-2 hover:underline">
                    {task.title}
                  </Link>
                </td>
                <td className="px-3 py-2">{projectName.get(task.projectId) ?? t("ga.archive.unknownProject")}</td>
                <td className="px-3 py-2">
                  <span className="rounded-md px-1.5 py-0.5 text-xs font-medium" style={statusChip(task.status)}>
                    {resultText(task, t)}
                  </span>
                </td>
                <td className="px-3 py-2">
                  {task.pullRequest ? (
                    <a href={task.pullRequest.url} className="underline" rel="noreferrer">
                      {t("ga.archive.pr", { number: task.pullRequest.number })}
                    </a>
                  ) : (
                    <span className="text-muted-foreground">–</span>
                  )}
                </td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <time dateTime={task.updatedAt}>{dayText(task.updatedAt, locale)}</time>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
