import Link from "next/link";
import { RowCheck } from "@/components/archive-selection";
import { ariaSort, dateTimeText, originText, resultText, type SortDir } from "@/lib/archive";
import { ticketNumber } from "@/lib/board-card";
import { getT } from "@/i18n/server";
import { statusChip, statusLabel } from "@/lib/status";
import { shortTitle } from "@/lib/project-tasks";
import type { TFunction } from "@/i18n/translate";
import type { TaskView } from "@/lib/types";

export interface TableColumn {
  /** Spalte: `ticket`, `title`, `project`, `status`, `priority`, `pr` oder `updatedAt` (zugleich der Sortierschlüssel) */
  key: string;
  /** Übersetzungsschlüssel der Überschrift */
  label: string;
}

/** Zusätzliche Spalte „Archiviert“ (von Hand oder automatisch, mit Datum); nicht sortierbar */
export const ORIGIN_COLUMN: TableColumn = { key: "archive", label: "taskArchive.colOrigin" };

/** Spalten des Archivs */
export const ARCHIVE_COLUMNS: TableColumn[] = [
  { key: "ticket", label: "ga.archive.colTicket" },
  { key: "title", label: "ga.archive.colTitle" },
  { key: "project", label: "ga.archive.colProject" },
  { key: "status", label: "ga.archive.colResult" },
  { key: "pr", label: "ga.archive.colPr" },
  { key: "updatedAt", label: "ga.archive.colClosed" },
];

interface Props {
  tasks: TaskView[];
  /** Aktuelle Sortierung (für `aria-sort`) */
  sort: { sort: string; dir: SortDir };
  /** Adresse des Spaltenkopfs zum Sortierschlüssel */
  sortHref: (key: string) => string;
  columns?: TableColumn[];
  projectName?: Map<string, string>;
  /** Text im Status-Chip; Standard: Ergebnis des Archivs („Gemergt“, „Erledigt“ …) */
  statusText?: (task: TaskView, t: TFunction) => string;
  /** Titel einzeilig mit Ellipse (voller Titel als `title`) statt Umbruch */
  truncateTitle?: boolean;
  /** Auswahlspalte: ID des Formulars der Leiste (`ArchiveSelection`) */
  selectionFormId?: string;
  tableTestId?: string;
  rowTestId?: string;
}

const dash = <span className="text-muted-foreground">–</span>;

/** Tabelle von Aufgaben (Archiv und Projektseite); die Spaltenköpfe sind Links, die Sortierung steht in der URL (`aria-sort`). */
export async function ArchiveTable({ tasks, sort, sortHref, columns = ARCHIVE_COLUMNS, projectName = new Map(), statusText = resultText, truncateTitle = false, selectionFormId, tableTestId = "archive-table", rowTestId = "archive-row" }: Props) {
  const { t, locale, timeZone, isFallbackUtc } = await getT();
  const cell = (task: TaskView, key: string) => {
    switch (key) {
      case "ticket": {
        const ticket = ticketNumber(task);
        return ticket ? task.source.url ? <a href={task.source.url} className="underline" rel="noreferrer">{ticket}</a> : ticket : dash;
      }
      case "title":
        return (
          <Link href={`/tasks/${task.id}`} title={task.title} className={`font-medium underline-offset-2 hover:underline${truncateTitle ? " block max-w-[28rem] truncate" : ""}`}>
            {truncateTitle ? shortTitle(task.title) : task.title}
          </Link>
        );
      case "project":
        return projectName.get(task.projectId) ?? t("ga.archive.unknownProject");
      case "status":
        return (
          <span className="rounded-md px-1.5 py-0.5 text-xs font-medium" style={statusChip(task.status)} title={statusText(task, t)}>
            {statusText(task, t)}
          </span>
        );
      case "archive":
        return originText(task, t, locale) || dash;
      case "priority":
        return task.priority;
      case "pr":
        return task.pullRequest ? (
          <a href={task.pullRequest.url} className="underline" rel="noreferrer">
            {t("ga.archive.pr", { number: task.pullRequest.number })}
          </a>
        ) : (
          dash
        );
      default:
        return <time dateTime={task.updatedAt}>{dateTimeText(task.updatedAt, timeZone, locale, isFallbackUtc)}</time>;
    }
  };
  const cellClass = (key: string) => `px-3 py-2${key === "ticket" ? " font-mono" : ""}${key === "updatedAt" || key === "ticket" ? " whitespace-nowrap" : ""}`;
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-left text-sm" data-testid={tableTestId}>
        <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            {selectionFormId && <th scope="col" className="w-8 px-3 py-2" />}
            {columns.map((c) => (
              <th key={c.key} scope="col" aria-sort={ariaSort(sort, c.key)} className="px-3 py-2 font-semibold">
                {c.key === "archive" ? (
                  t(c.label)
                ) : (
                  <Link href={sortHref(c.key)} className="underline-offset-2 hover:underline">
                    {t(c.label)}
                  </Link>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => (
            <tr key={task.id} className="border-t" data-testid={rowTestId}>
              {selectionFormId && (
                <td className="px-3 py-2">
                  <RowCheck formId={selectionFormId} taskId={task.id} />
                </td>
              )}
              {columns.map((c) => (
                <td key={c.key} className={cellClass(c.key)}>
                  {cell(task, c.key)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Status-Chip der Projektseite: Bezeichnung des Zustands. */
export const taskStatusText = (task: Pick<TaskView, "status">, t: TFunction): string => statusLabel(task.status, t);

/** Spalten der Projekt-Tabelle */
export const PROJECT_COLUMNS: TableColumn[] = [
  { key: "ticket", label: "projects.table.colTicket" },
  { key: "title", label: "projects.table.colTitle" },
  { key: "status", label: "projects.table.colStatus" },
  { key: "priority", label: "projects.table.colPriority" },
  { key: "updatedAt", label: "projects.table.colUpdated" },
  { key: "pr", label: "projects.table.colPr" },
];
