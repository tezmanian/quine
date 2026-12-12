import Link from "next/link";
import { getT } from "@/i18n/server";
import { FILTERS, filterHref, type BoardQuery } from "@/lib/board-filter";

/** Kopfzeile des Boards: Suche (Formular per GET, Enter sendet), Filterknöpfe, „Neue Aufgabe“. */
export async function BoardHeader({ query }: { query: BoardQuery }) {
  const { t } = await getT();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold">{t("board.title")}</h1>
      <div className="flex flex-wrap items-center gap-2">
        <form action="/board" method="get" role="search" className="flex">
          {query.projectId && <input type="hidden" name="project" value={query.projectId} />}
          {query.filter !== "all" && <input type="hidden" name="filter" value={query.filter} />}
          <input
            type="search"
            name="q"
            data-palette-search
            defaultValue={query.q}
            aria-label={t("board.searchLabel")}
            placeholder={t("board.searchPlaceholder")}
            className="h-9 w-56 rounded-md border bg-background px-3 text-sm"
          />
        </form>
        <div role="group" aria-label={t("board.filterLabel")} className="inline-flex overflow-hidden rounded-md border text-sm">
          {FILTERS.map((f) => (
            <Link
              key={f.value}
              href={filterHref(query, f.value)}
              aria-pressed={query.filter === f.value}
              data-testid={`filter-${f.value}`}
              className={`px-3 py-1.5 ${query.filter === f.value ? "bg-zinc-900 text-white" : "bg-background hover:bg-zinc-100"}`}
            >
              {t(`board.filter.${f.value}`)}
            </Link>
          ))}
        </div>
        <Link href="/chat" className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700" data-testid="new-task">
          {t("board.newTask")}
        </Link>
      </div>
    </div>
  );
}
