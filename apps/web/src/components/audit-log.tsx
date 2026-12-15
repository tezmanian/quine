import Link from "next/link";
import { Input, NativeSelect } from "@/components/ui/input";
import { getT } from "@/i18n/server";
import { actionLabel, actorKindLabel, actorText, auditExportHref, auditHref, projectText, resultLabel, targetText, AUDIT_RESULTS, type AuditParams } from "@/lib/audit";
import type { AuditEntryView, Project } from "@/lib/types";

/** Gruppen der Aktionen für den Filter (Präfix vor dem Punkt) */
export const AUDIT_ACTION_GROUPS = ["task", "plan", "chat", "project", "member", "settings", "worker", "agent", "skill", "plugin", "token", "user", "data", "patch", "pr", "audit"] as const;

/** Filterleiste: GET-Formular auf derselben Seite (Zeitraum, Person, Projekt, Aktion, Ergebnis); ein neuer Filter beginnt wieder auf der ersten Seite. */
async function Filters({ params, projects }: { params: AuditParams; projects: Pick<Project, "id" | "name">[] }) {
  const { t } = await getT();
  const groups: string[] = [...AUDIT_ACTION_GROUPS];
  if (params.action && !groups.includes(params.action)) groups.push(params.action);
  return (
    <form method="get" action="/admin/audit" className="flex flex-wrap items-end gap-3" role="search" aria-label={t("audit.filters.aria")} data-testid="audit-filters">
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("audit.filters.from")}
        <Input type="date" name="from" defaultValue={params.from ?? ""} className="w-40" data-testid="audit-from" />
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("audit.filters.to")}
        <Input type="date" name="to" defaultValue={params.to ?? ""} className="w-40" data-testid="audit-to" />
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("audit.filters.actor")}
        <Input type="search" name="actor" defaultValue={params.actor ?? ""} placeholder={t("audit.filters.actorPlaceholder")} className="w-48" data-testid="audit-actor" />
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("audit.filters.project")}
        <NativeSelect name="project" defaultValue={params.project ?? ""} className="w-44" data-testid="audit-project">
          <option value="">{t("audit.filters.allProjects")}</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("audit.filters.action")}
        <NativeSelect name="action" defaultValue={params.action ?? ""} className="w-44" data-testid="audit-action">
          <option value="">{t("audit.filters.allActions")}</option>
          {groups.map((g) => (
            <option key={g} value={g}>
              {t(`audit.groups.${g}`) === `audit.groups.${g}` ? g : t(`audit.groups.${g}`)}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="space-y-1 text-xs font-medium text-muted-foreground">
        {t("audit.filters.result")}
        <NativeSelect name="result" defaultValue={params.result ?? ""} className="w-36" data-testid="audit-result">
          <option value="">{t("audit.filters.allResults")}</option>
          {AUDIT_RESULTS.map((r) => (
            <option key={r} value={r}>
              {resultLabel(t, r)}
            </option>
          ))}
        </NativeSelect>
      </label>
      <button type="submit" className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground" data-testid="audit-filter-submit">
        {t("audit.filters.apply")}
      </button>
      <Link href="/admin/audit" className="flex h-10 items-center text-sm underline">
        {t("audit.filters.reset")}
      </Link>
    </form>
  );
}

/** Seite „Audit-Log“: Filterleiste, Tabelle (neueste zuerst), „Mehr laden“ (nächster Cursor) und CSV-Export mit den Filtern. */
export async function AuditLog({ params, entries, next, projects, failed }: { params: AuditParams; entries: AuditEntryView[]; next?: string; projects: Pick<Project, "id" | "name">[]; failed: boolean }) {
  const { t, format } = await getT();
  const names = new Map(projects.map((p) => [p.id, p.name]));
  return (
    <div className="space-y-4" data-testid="audit-log">
      <Filters params={params} projects={projects} />
      <div className="flex flex-wrap items-center gap-3">
        <a href={auditExportHref(params)} download className="inline-flex h-10 items-center rounded-md border border-input px-4 text-sm font-medium hover:bg-accent" data-testid="audit-export">
          {t("audit.export")}
        </a>
        <span className="text-xs text-muted-foreground">{t("audit.exportHint")}</span>
      </div>
      {failed && (
        <p role="alert" className="text-sm text-red-700" data-testid="audit-error">
          {t("audit.loadError")}
        </p>
      )}
      {!failed && entries.length === 0 && (
        <p className="text-muted-foreground" data-testid="audit-empty">
          {t("audit.empty")}
        </p>
      )}
      {entries.length > 0 && (
        <table className="w-full text-left text-sm" data-testid="audit-table">
          <thead>
            <tr className="border-b text-muted-foreground">
              <th className="py-2 pr-3 font-medium">{t("audit.col.time")}</th>
              <th className="py-2 pr-3 font-medium">{t("audit.col.actor")}</th>
              <th className="py-2 pr-3 font-medium">{t("audit.col.action")}</th>
              <th className="py-2 pr-3 font-medium">{t("audit.col.project")}</th>
              <th className="py-2 pr-3 font-medium">{t("audit.col.target")}</th>
              <th className="py-2 pr-3 font-medium">{t("audit.col.result")}</th>
              <th className="py-2 font-medium">{t("audit.col.detail")}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id} className="border-b align-top" data-testid="audit-row" data-action={e.action} data-result={e.result}>
                <td className="whitespace-nowrap py-2 pr-3">
                  <time dateTime={e.at}>{format.dateTime(e.at)}</time>
                </td>
                <td className="py-2 pr-3">
                  {actorText(e)} <span className="text-xs text-muted-foreground">({actorKindLabel(t, e.actor.kind)})</span>
                </td>
                <td className="py-2 pr-3" title={e.action}>
                  {actionLabel(t, e.action)}
                </td>
                <td className="py-2 pr-3">{projectText(names, e.projectId)}</td>
                <td className="break-all py-2 pr-3">{targetText(t, e)}</td>
                <td className="py-2 pr-3">
                  <span className={e.result === "ok" ? "text-emerald-700" : e.result === "denied" ? "text-amber-700" : "text-red-700"}>{resultLabel(t, e.result)}</span>
                  {e.status !== undefined && e.result !== "ok" && <span className="text-xs text-muted-foreground"> ({e.status})</span>}
                </td>
                <td className="py-2 text-xs text-muted-foreground">{e.detail ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next && (
        <Link href={auditHref(params, next)} className="inline-flex h-10 items-center rounded-md border border-input px-4 text-sm font-medium hover:bg-accent" data-testid="audit-more">
          {t("audit.more")}
        </Link>
      )}
      {params.cursor && (
        <Link href={auditHref(params)} className="ml-3 text-sm underline" data-testid="audit-first">
          {t("audit.first")}
        </Link>
      )}
    </div>
  );
}
