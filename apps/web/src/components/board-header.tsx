import Link from "next/link";
import { SavedViews } from "@/components/saved-views";
import { getT } from "@/i18n/server";
import { BOARD_SORTS, FILTERS, defaultDir, filterHref, type BoardQuery } from "@/lib/board-filter";
import type { SavedViewsState } from "@/lib/api";

/**
 * Kopfzeile des Boards: Suche und Sortierung (Formular per GET, Enter sendet), Filterknöpfe, „Neue Aufgabe“ und darunter die
 * gespeicherten Ansichten. `saved` fehlt in Tests; `current` sind die kanonischen URL-Parameter (für „Ansicht speichern“).
 */
export async function BoardHeader({ query, saved, current = {} }: { query: BoardQuery; saved?: SavedViewsState; current?: Record<string, string> }) {
  const { t } = await getT();
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{t("board.title")}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <form action="/board" method="get" role="search" className="flex gap-2">
            {query.projectId && <input type="hidden" name="project" value={query.projectId} />}
            {query.filter !== "all" && <input type="hidden" name="filter" value={query.filter} />}
            {query.status && <input type="hidden" name="status" value={query.status} />}
            {query.noDefault && <input type="hidden" name="view" value="none" />}
            <input
              type="search"
              name="q"
              data-palette-search
              defaultValue={query.q}
              aria-label={t("board.searchLabel")}
              placeholder={t("board.searchPlaceholder")}
              className="h-9 w-56 rounded-md border bg-background px-3 text-sm"
            />
            <select name="sort" defaultValue={query.sort ?? ""} aria-label={t("board.sortLabel")} className="h-9 rounded-md border bg-background px-2 text-sm" data-testid="board-sort">
              <option value="">{t("board.sort.default")}</option>
              {BOARD_SORTS.map((s) => (
                <option key={s} value={s}>
                  {t(`board.sort.${s}`)}
                </option>
              ))}
            </select>
            <select name="dir" defaultValue={query.sort ? (query.dir ?? defaultDir(query.sort)) : "asc"} aria-label={t("board.dirLabel")} className="h-9 rounded-md border bg-background px-2 text-sm" data-testid="board-dir">
              <option value="asc">{t("board.dir.asc")}</option>
              <option value="desc">{t("board.dir.desc")}</option>
            </select>
            <button type="submit" className="h-9 rounded-md border px-3 text-sm hover:bg-zinc-100" data-testid="board-apply">
              {t("board.apply")}
            </button>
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
      {saved && <SavedViews scope="board" views={saved.kind === "ok" ? saved.views : undefined} status={saved.kind} current={current} />}
    </div>
  );
}
