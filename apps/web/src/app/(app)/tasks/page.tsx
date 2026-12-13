import Link from "next/link";
import { redirect } from "next/navigation";
import { SavedViews } from "@/components/saved-views";
import { ArchiveFilters } from "@/components/archive-filters";
import { TaskPager } from "@/components/task-pager";
import { ArchiveSelection } from "@/components/archive-selection";
import { ARCHIVE_COLUMNS, ORIGIN_COLUMN, ArchiveTable } from "@/components/archive-table";
import { listProjects, listTasksPage, loadSavedViews } from "@/lib/api";
import { canonicalQuery, defaultViewRedirect } from "@/lib/saved-views";
import { getT } from "@/i18n/server";
import { apiParams, archiveHref, pageInfo, parseArchiveParams, sortHref, type SortKey } from "@/lib/archive";

export const dynamic = "force-dynamic";

/**
 * Archiv: alle abgeschlossenen Aufgaben (Erledigt, Fehlgeschlagen, Abgebrochen, Abgelehnt) als Tabelle, 50 je Seite.
 * Filter, Sortierung und Seite stehen in der URL; Filtern und Seiten macht der Server (`GET /api/tasks`).
 */
export default async function ArchivePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { t } = await getT();
  const raw = await searchParams;
  const params = parseArchiveParams(raw);
  // Standardansicht: nur ohne Filter in der URL und ohne `view=none`; Fehler beim Laden der Ansichten blockieren die Seite nie.
  const saved = await loadSavedViews("archive");
  if (saved.kind === "ok") {
    const target = defaultViewRedirect("archive", raw, saved.views);
    if (target) redirect(target);
  }
  const projects = await listProjects().catch(() => []);
  let result: Awaited<ReturnType<typeof listTasksPage>> | undefined;
  let failed = false;
  try {
    result = await listTasksPage(apiParams(params));
  } catch {
    failed = true;
  }
  const info = result ? pageInfo(params.page, result.total) : undefined;
  const projectName = new Map(projects.map((p) => [p.id, p.name]));

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">{t("ga.archive.title")}</h1>
      <ArchiveFilters params={params} projects={projects} />
      <SavedViews scope="archive" views={saved.kind === "ok" ? saved.views : undefined} status={saved.kind} current={canonicalQuery("archive", raw)} />
      {failed && (
        <p role="alert" className="text-sm text-red-700" data-testid="archive-error">
          {t("ga.archive.loadError")}
        </p>
      )}
      {result && info && result.items.length === 0 && (
        <p className="text-muted-foreground" data-testid="archive-empty">
          {result.total > 0 ? (
            <>
              {t("ga.archive.pageEmpty")}<Link href={archiveHref({ ...params, page: info.pages })} className="underline">{t("ga.archive.toLast")}</Link>
            </>
          ) : (
            t("ga.archive.none")
          )}
        </p>
      )}
      {result && info && result.items.length > 0 && (
        <>
          <ArchiveSelection formId="archive-bulk" modes={["unarchive", "archive"]}>
            <ArchiveTable tasks={result.items} sort={params} sortHref={(key) => sortHref(params, key as SortKey)} projectName={projectName} columns={[...ARCHIVE_COLUMNS, ORIGIN_COLUMN]} selectionFormId="archive-bulk" />
          </ArchiveSelection>
          <TaskPager info={info} href={(page) => archiveHref({ ...params, page })} />
        </>
      )}
    </div>
  );
}
