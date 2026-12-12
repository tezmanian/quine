import type { ReactNode } from "react";
import Link from "next/link";
import { Input, NativeSelect } from "@/components/ui/input";
import { getT } from "@/i18n/server";
import { FINISHED_STATUSES, resultLabel, archiveHref, type ArchiveParams } from "@/lib/archive";
import { PRIORITIES, STATUS_GROUP_KEYS, projectTasksHref, type ProjectTaskParams } from "@/lib/project-tasks";
import type { Project } from "@/lib/types";

/** Rahmen der Filterleiste: GET-Formular, Felder als Kinder; Sortierung bleibt über versteckte Felder, `page` fällt weg (zurück auf Seite 1). */
async function FilterBar({ action, testId, ariaLabel, sort, resetHref, hidden, children }: { action: string; testId: string; ariaLabel: string; sort?: { sort: string; dir: string }; resetHref: string; hidden?: Record<string, string> | undefined; children: ReactNode }) {
  const { t } = await getT();
  return (
    <form method="get" action={action} className="flex flex-wrap items-end gap-3" data-testid={testId} role="search" aria-label={ariaLabel}>
      {children}
      {hidden && Object.entries(hidden).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      {sort && <input type="hidden" name="sort" value={sort.sort} />}
      {sort && <input type="hidden" name="dir" value={sort.dir} />}
      <button type="submit" className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground">
        {t("ga.archive.filter")}
      </button>
      <Link href={resetHref} className="flex h-10 items-center text-sm underline">
        {t("ga.archive.reset")}
      </Link>
    </form>
  );
}

/** Filterleiste des Archivs. */
export async function ArchiveFilters({ params, projects }: { params: ArchiveParams; projects: Pick<Project, "id" | "name">[] }) {
  const { t } = await getT();
  const sorted = params.sort !== "updatedAt" || params.dir !== "desc";
  return (
    <FilterBar action="/tasks" testId="archive-filters" ariaLabel={t("ga.archive.filtersAria")} {...(sorted ? { sort: params } : {})} resetHref={archiveHref({ noDefault: true })} hidden={params.noDefault ? { view: "none" } : undefined}>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("ga.archive.search")}
        <Input type="search" name="q" defaultValue={params.q ?? ""} placeholder={t("ga.archive.searchPlaceholder")} className="w-56" data-testid="archive-q" data-palette-search />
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
    </FilterBar>
  );
}

/** Filterleiste der Aufgabenkarte auf der Projektseite: Status (Gruppe), Suche im Titel, Priorität. */
export async function ProjectTaskFilters({ projectId, params }: { projectId: string; params: ProjectTaskParams }) {
  const { t } = await getT();
  const sorted = params.sort !== "updatedAt" || params.dir !== "desc";
  return (
    <FilterBar action={`/projects/${encodeURIComponent(projectId)}#aufgaben`} testId="project-task-filters" ariaLabel={t("projects.table.filtersAria")} {...(sorted ? { sort: params } : {})} resetHref={projectTasksHref(projectId, {})}>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("projects.table.search")}
        <Input type="search" name="q" defaultValue={params.q ?? ""} placeholder={t("projects.table.searchPlaceholder")} className="w-56" data-testid="project-task-q" />
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("projects.table.status")}
        <NativeSelect name="status" defaultValue={params.status ?? ""} className="w-48" data-testid="project-task-status">
          <option value="">{t("projects.table.allActive")}</option>
          {STATUS_GROUP_KEYS.map((g) => (
            <option key={g} value={g}>
              {t(`projects.table.group.${g}`)}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("projects.table.priority")}
        <NativeSelect name="priority" defaultValue={params.priority === undefined ? "" : String(params.priority)} className="w-36" data-testid="project-task-priority">
          <option value="">{t("projects.table.allPriorities")}</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </NativeSelect>
      </label>
    </FilterBar>
  );
}
