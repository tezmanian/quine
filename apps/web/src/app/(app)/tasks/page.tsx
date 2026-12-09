import Link from "next/link";
import { ArchiveFilters } from "@/components/archive-filters";
import { ArchiveTable } from "@/components/archive-table";
import { listProjects, listTasksPage } from "@/lib/api";
import { getT } from "@/i18n/server";
import { apiParams, archiveHref, pageInfo, parseArchiveParams } from "@/lib/archive";

export const dynamic = "force-dynamic";

/**
 * Archiv: alle abgeschlossenen Aufgaben (Erledigt, Fehlgeschlagen, Abgebrochen, Abgelehnt) als Tabelle, 50 je Seite.
 * Filter, Sortierung und Seite stehen in der URL; Filtern und Seiten macht der Server (`GET /api/tasks`).
 */
export default async function ArchivePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { t } = await getT();
  const params = parseArchiveParams(await searchParams);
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
          <ArchiveTable tasks={result.items} params={params} projectName={projectName} />
          <nav aria-label={t("ga.archive.pagerAria")} className="flex items-center gap-4 text-sm" data-testid="archive-pager">
            {info.prev ? (
              <Link href={archiveHref({ ...params, page: info.prev })} rel="prev" className="underline">
                {t("ga.archive.prev")}
              </Link>
            ) : (
              <span className="text-muted-foreground">{t("ga.archive.prev")}</span>
            )}
            <span data-testid="archive-count">
              {t("ga.archive.count", { from: info.from, to: info.to, total: info.total, page: info.page, pages: info.pages })}
            </span>
            {info.next ? (
              <Link href={archiveHref({ ...params, page: info.next })} rel="next" className="underline">
                {t("ga.archive.next")}
              </Link>
            ) : (
              <span className="text-muted-foreground">{t("ga.archive.next")}</span>
            )}
          </nav>
        </>
      )}
    </div>
  );
}
