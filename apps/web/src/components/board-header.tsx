import Link from "next/link";
import { FILTERS, filterHref, type BoardQuery } from "@/lib/board-filter";

/** Kopfzeile des Boards: Suche (Formular per GET, Enter sendet), Filterknöpfe, „Neue Aufgabe“. */
export function BoardHeader({ query }: { query: BoardQuery }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold">Board</h1>
      <div className="flex flex-wrap items-center gap-2">
        <form action="/" method="get" role="search" className="flex">
          {query.projectId && <input type="hidden" name="project" value={query.projectId} />}
          {query.filter !== "all" && <input type="hidden" name="filter" value={query.filter} />}
          <input
            type="search"
            name="q"
            defaultValue={query.q}
            aria-label="Aufgaben suchen"
            placeholder="Titel, #Ticket, PR #"
            className="h-9 w-56 rounded-md border bg-background px-3 text-sm"
          />
        </form>
        <div role="group" aria-label="Filter" className="inline-flex overflow-hidden rounded-md border text-sm">
          {FILTERS.map((f) => (
            <Link
              key={f.value}
              href={filterHref(query, f.value)}
              aria-pressed={query.filter === f.value}
              data-testid={`filter-${f.value}`}
              className={`px-3 py-1.5 ${query.filter === f.value ? "bg-zinc-900 text-white" : "bg-background hover:bg-zinc-100"}`}
            >
              {f.label}
            </Link>
          ))}
        </div>
        <Link href="/chat" className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700" data-testid="new-task">
          Neue Aufgabe
        </Link>
      </div>
    </div>
  );
}
