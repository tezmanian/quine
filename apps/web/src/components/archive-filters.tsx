import Link from "next/link";
import { Input, NativeSelect } from "@/components/ui/input";
import { getT } from "@/i18n/server";
import { FINISHED_STATUSES, resultLabel, archiveHref, type ArchiveParams } from "@/lib/archive";
import type { Project } from "@/lib/types";

/** Filterleiste als GET-Formular: alles landet in der URL, `page` fällt dabei weg (zurück auf Seite 1). Sortierung bleibt. */
export async function ArchiveFilters({ params, projects }: { params: ArchiveParams; projects: Pick<Project, "id" | "name">[] }) {
  const { t } = await getT();
  const sorted = params.sort !== "updatedAt" || params.dir !== "desc";
  return (
    <form method="get" action="/tasks" className="flex flex-wrap items-end gap-3" data-testid="archive-filters" role="search" aria-label={t("ga.archive.filtersAria")}>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("ga.archive.search")}
        <Input type="search" name="q" defaultValue={params.q ?? ""} placeholder={t("ga.archive.searchPlaceholder")} className="w-56" data-testid="archive-q" />
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("ga.archive.project")}
        <NativeSelect name="project" defaultValue={params.project ?? ""} className="w-44">
          <option value="">{t("ga.archive.allProjects")}</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("ga.archive.result")}
        <NativeSelect name="status" defaultValue={params.status ?? ""} className="w-44">
          <option value="">{t("ga.archive.all")}</option>
          {FINISHED_STATUSES.map((s) => (
            <option key={s} value={s}>
              {resultLabel(s, t)}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("ga.archive.from")}
        <Input type="date" name="from" defaultValue={params.from ?? ""} className="w-40" />
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("ga.archive.to")}
        <Input type="date" name="to" defaultValue={params.to ?? ""} className="w-40" />
      </label>
      <label className="flex h-10 items-center gap-2 text-sm">
        <input type="checkbox" name="archived" value="true" defaultChecked={params.archived} />
        {t("ga.archive.onlyArchived")}
      </label>
      {sorted && <input type="hidden" name="sort" value={params.sort} />}
      {sorted && <input type="hidden" name="dir" value={params.dir} />}
      <button type="submit" className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground">
        {t("ga.archive.filter")}
      </button>
      <Link href={archiveHref({})} className="flex h-10 items-center text-sm underline">
        {t("ga.archive.reset")}
      </Link>
    </form>
  );
}
