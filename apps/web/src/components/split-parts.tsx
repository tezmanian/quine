import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import type { TFunction } from "@/i18n/translate";
import { statusLabel } from "@/lib/status";
import { partDependencyLabel, partGroup, splitPercent, splitProgressText } from "@/lib/task-split";
import type { PendingSplit, SplitView } from "@/lib/types";

/** Nur http(s)-Adressen werden zu Links (die Adresse kommt aus dem Ticketsystem) */
const safeUrl = (url: string | undefined): string | undefined => (url !== undefined && /^https?:\/\//i.test(url) ? url : undefined);

/**
 * Zerlegung zur Freigabe: nummerierte Liste der Teile mit Titel, Umfang, Abhängigkeiten, Dateihinweisen; Ziel und Abnahme eingeklappt.
 * Alle Texte stammen vom Planer (Fremdtext) und werden nur als Text gerendert.
 */
export function SplitApproval({ split, t }: { split: PendingSplit; t: TFunction }) {
  return (
    <section className="space-y-3" data-testid="split-approval" aria-label={t("split.approval.title", { count: split.parts.length })}>
      <h3 className="text-sm font-semibold">{t("split.approval.title", { count: split.parts.length })}</h3>
      <div className="min-w-0">
        <h4 className="text-xs font-medium text-muted-foreground">{t("split.approval.reason")}</h4>
        <p className="whitespace-pre-wrap break-words text-sm" data-testid="split-reason">
          {split.reason}
        </p>
      </div>
      {split.sharedContext !== undefined && split.sharedContext !== "" && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">{t("split.approval.sharedContext")}</summary>
          <p className="mt-1 whitespace-pre-wrap break-words" data-testid="split-shared-context">
            {split.sharedContext}
          </p>
        </details>
      )}
      <ol className="space-y-2" aria-label={t("split.approval.parts")}>
        {split.parts.map((p) => {
          const deps = partDependencyLabel(t, p.dependsOn);
          return (
            <li key={p.index} className="space-y-1 rounded-md border p-3" data-testid="split-part" data-index={p.index}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-mono text-xs text-muted-foreground">{p.index}.</span>
                <span className="min-w-0 break-words text-sm font-medium" data-testid="split-part-title">
                  {p.title}
                </span>
                {p.kind !== undefined && p.kind !== "" && <Badge variant="outline">{t("split.approval.kind", { kind: p.kind })}</Badge>}
                <span className="text-xs text-muted-foreground" data-testid="split-part-deps">
                  {deps ?? t("split.approval.noDependencies")}
                </span>
              </div>
              {p.scope !== "" && (
                <div className="min-w-0">
                  <h4 className="text-xs font-medium text-muted-foreground">{t("split.approval.scope")}</h4>
                  <p className="line-clamp-6 whitespace-pre-wrap break-words text-sm" data-testid="split-part-scope">
                    {p.scope}
                  </p>
                </div>
              )}
              <details className="text-sm">
                <summary className="cursor-pointer text-xs text-muted-foreground">{t("split.approval.details")}</summary>
                <h4 className="mt-1 text-xs font-medium text-muted-foreground">{t("split.approval.goal")}</h4>
                <p className="whitespace-pre-wrap break-words" data-testid="split-part-goal">
                  {p.goal}
                </p>
                {p.acceptance !== "" && (
                  <>
                    <h4 className="mt-1 text-xs font-medium text-muted-foreground">{t("split.approval.acceptance")}</h4>
                    <p className="whitespace-pre-wrap break-words" data-testid="split-part-acceptance">
                      {p.acceptance}
                    </p>
                  </>
                )}
              </details>
              {p.files.length > 0 && (
                <ul className="flex flex-wrap gap-x-3 font-mono text-xs text-muted-foreground" aria-label={t("split.approval.files")}>
                  {p.files.map((f, i) => (
                    <li key={i} className="break-all">
                      {f}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ol>
      <p className="text-xs text-muted-foreground" data-testid="split-notice">
        {t("split.approval.notice")}
      </p>
    </section>
  );
}

/** Fortschritt der Teil-Tickets am Eltern-Ticket: Balken, Zähler und je Teil Status, Link auf Aufgabe bzw. Ticket, Hinweise bei Fehler und unvollständigem Anlegen */
export function SplitProgressPanel({ split, t }: { split: SplitView; t: TFunction }) {
  const { progress } = split;
  const percent = splitPercent(progress);
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4" data-testid="split-progress" aria-label={t("split.progress.aria")}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{t("split.progress.title")}</h2>
        <span className="text-sm" data-testid="split-counter">
          {t("split.progress.counter", { done: progress.done, total: progress.total })}
        </span>
      </header>
      <div className="h-2 w-full overflow-hidden rounded bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={t("split.progress.aria")}>
        <div className="h-full bg-emerald-600" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-xs text-muted-foreground" data-testid="split-summary">
        {splitProgressText(t, progress)}
      </p>
      {!split.complete && split.error === undefined && (
        <p className="text-sm text-amber-700" data-testid="split-incomplete">
          {t("split.progress.creating")}
        </p>
      )}
      {split.error !== undefined && (
        <p role="alert" className="text-sm text-red-700" data-testid="split-error">
          {t("split.progress.error", { error: split.error })}
        </p>
      )}
      <ol className="space-y-1.5">
        {split.parts.map((p) => {
          const group = partGroup(p.status);
          const href = safeUrl(p.url);
          const deps = partDependencyLabel(t, p.dependsOn);
          return (
            <li key={p.index} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" data-testid="split-progress-part" data-index={p.index} data-group={group}>
              <span className="font-mono text-xs text-muted-foreground">{p.index}.</span>
              <span className="min-w-0 break-words">{p.title}</span>
              {p.status !== undefined ? (
                <Badge status={p.status}>{statusLabel(p.status, t)}</Badge>
              ) : (
                <Badge variant="outline" data-testid="split-part-pending">
                  {p.externalId === undefined ? t("split.progress.notCreated") : t("split.progress.notAdopted")}
                </Badge>
              )}
              {group === "problem" && <span className="text-xs font-medium text-red-700">{t("split.progress.group.problem")}</span>}
              {deps !== undefined && <span className="text-xs text-muted-foreground">{deps}</span>}
              {p.taskId !== undefined ? (
                <Link href={`/tasks/${p.taskId}`} className="text-xs underline" data-testid="split-part-link">
                  {t("split.progress.openTask")}
                </Link>
              ) : (
                href !== undefined && (
                  <a href={href} target="_blank" rel="noreferrer noopener" className="text-xs underline" data-testid="split-part-link">
                    {t("split.progress.openTicket")}
                  </a>
                )
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
