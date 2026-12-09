import Link from "next/link";
import { ArchiveFilters } from "@/components/archive-filters";
import { ArchiveTable } from "@/components/archive-table";
import { listProjects, listTasksPage } from "@/lib/api";
import { apiParams, archiveHref, pageInfo, parseArchiveParams } from "@/lib/archive";

export const dynamic = "force-dynamic";

/**
 * Archiv: alle abgeschlossenen Aufgaben (Erledigt, Fehlgeschlagen, Abgebrochen, Abgelehnt) als Tabelle, 50 je Seite.
 * Filter, Sortierung und Seite stehen in der URL; Filtern und Seiten macht der Server (`GET /api/tasks`).
 */
export default async function ArchivePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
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
      <h1 className="text-2xl font-semibold">Archiv</h1>
      <ArchiveFilters params={params} projects={projects} />
      {failed && (
        <p role="alert" className="text-sm text-red-700" data-testid="archive-error">
          Die Aufgaben konnten nicht geladen werden. Bitte die Seite neu laden.
        </p>
      )}
      {result && info && result.items.length === 0 && (
        <p className="text-muted-foreground" data-testid="archive-empty">
          {result.total > 0 ? (
            <>
              Diese Seite ist leer. <Link href={archiveHref({ ...params, page: info.pages })} className="underline">Zur letzten Seite</Link>
            </>
          ) : (
            "Keine abgeschlossenen Aufgaben für diese Filter."
          )}
        </p>
      )}
      {result && info && result.items.length > 0 && (
        <>
          <ArchiveTable tasks={result.items} params={params} projectName={projectName} />
          <nav aria-label="Seiten" className="flex items-center gap-4 text-sm" data-testid="archive-pager">
            {info.prev ? (
              <Link href={archiveHref({ ...params, page: info.prev })} rel="prev" className="underline">
                Zurück
              </Link>
            ) : (
              <span className="text-muted-foreground">Zurück</span>
            )}
            <span data-testid="archive-count">
              {info.from}–{info.to} von {info.total} · Seite {info.page} von {info.pages}
            </span>
            {info.next ? (
              <Link href={archiveHref({ ...params, page: info.next })} rel="next" className="underline">
                Weiter
              </Link>
            ) : (
              <span className="text-muted-foreground">Weiter</span>
            )}
          </nav>
        </>
      )}
    </div>
  );
}
