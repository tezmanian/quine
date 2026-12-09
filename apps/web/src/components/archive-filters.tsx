import Link from "next/link";
import { Input, NativeSelect } from "@/components/ui/input";
import { FINISHED_STATUSES, RESULT_LABELS, archiveHref, type ArchiveParams } from "@/lib/archive";
import type { Project } from "@/lib/types";

/** Filterleiste als GET-Formular: alles landet in der URL, `page` fällt dabei weg (zurück auf Seite 1). Sortierung bleibt. */
export function ArchiveFilters({ params, projects }: { params: ArchiveParams; projects: Pick<Project, "id" | "name">[] }) {
  const sorted = params.sort !== "updatedAt" || params.dir !== "desc";
  return (
    <form method="get" action="/tasks" className="flex flex-wrap items-end gap-3" data-testid="archive-filters" role="search" aria-label="Archiv durchsuchen">
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        Suche
        <Input type="search" name="q" defaultValue={params.q ?? ""} placeholder="Titel, #123, PR #45" className="w-56" data-testid="archive-q" />
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        Projekt
        <NativeSelect name="project" defaultValue={params.project ?? ""} className="w-44">
          <option value="">Alle Projekte</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        Ergebnis
        <NativeSelect name="status" defaultValue={params.status ?? ""} className="w-44">
          <option value="">Alle</option>
          {FINISHED_STATUSES.map((s) => (
            <option key={s} value={s}>
              {RESULT_LABELS[s]}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        Von
        <Input type="date" name="from" defaultValue={params.from ?? ""} className="w-40" />
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        Bis
        <Input type="date" name="to" defaultValue={params.to ?? ""} className="w-40" />
      </label>
      <label className="flex h-10 items-center gap-2 text-sm">
        <input type="checkbox" name="archived" value="true" defaultChecked={params.archived} />
        nur archivierte
      </label>
      {sorted && <input type="hidden" name="sort" value={params.sort} />}
      {sorted && <input type="hidden" name="dir" value={params.dir} />}
      <button type="submit" className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground">
        Filtern
      </button>
      <Link href={archiveHref({})} className="flex h-10 items-center text-sm underline">
        Zurücksetzen
      </Link>
    </form>
  );
}
