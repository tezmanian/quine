"use client";

import { useMemo, useState } from "react";
import { ChangesActions } from "@/components/changes-actions";
import { DiffView, FindingNote } from "@/components/diff-view";
import { Badge } from "@/components/ui/badge";
import { useT } from "@/i18n/provider";
import { ciOverall, countFindings, orderFiles, summarize } from "@/lib/changes";
import type { ChangesRepo, ChangesView } from "@/lib/types";
import { cn } from "@/lib/utils";

const CI_MARK = { failed: "✗", running: "…", passed: "✓" } as const;
const STATUS_MARK: Record<string, string> = { added: "A", removed: "D", renamed: "R", copied: "C", modified: "M" };

/** Reiter „Änderungen“ der Aufgabenseite: Dateiliste links, Diff mit Befunden rechts, darunter die Aktionen. Bei PR-Gruppen ein Abschnitt je Repo. */
export function ChangesTab({ view, status }: { view: ChangesView; status: string }) {
  const t = useT();
  if (view.repos.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="changes-empty">
        {t("changes.noPr")}
      </p>
    );
  }
  return (
    <div className="space-y-6" data-testid="changes-tab">
      {view.repos.map((repo) => (
        <RepoChanges key={repo.repoId} repo={repo} showName={view.repos.length > 1} />
      ))}
      <ChangesActions taskId={view.taskId} status={status} repos={view.repos} />
    </div>
  );
}

function RepoChanges({ repo, showName }: { repo: ChangesRepo; showName: boolean }) {
  const t = useT();
  const files = useMemo(() => orderFiles(repo.files), [repo.files]);
  const [selected, setSelected] = useState(files[0]?.path);
  const file = files.find((f) => f.path === selected) ?? files[0];
  const sum = summarize(repo);
  const ci = ciOverall(repo.checks);

  return (
    <section className="space-y-3" aria-label={showName ? repo.repoId : t("changes.title")} data-testid="changes-repo">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {showName && <h2 className="font-semibold">{repo.repoId}</h2>}
        <span data-testid="changes-summary">{t("changes.summary", { count: sum.files, additions: sum.additions, deletions: sum.deletions })}</span>
        {sum.findings.important > 0 && <Badge variant="destructive">{t("changes.importantCount", { count: sum.findings.important })}</Badge>}
        {sum.findings.minor > 0 && <Badge variant="outline">{t("changes.minorCount", { count: sum.findings.minor })}</Badge>}
        {ci !== undefined && (
          <Badge variant={ci === "failed" ? "destructive" : "outline"} data-testid="changes-ci">
            {t(`changes.ci.${ci}`)}
          </Badge>
        )}
      </div>

      <Notices repo={repo} />

      {repo.checks.length > 0 && (
        <details className="rounded-md border p-2 text-sm" data-testid="changes-checks">
          <summary className="cursor-pointer">{t("changes.checks", { count: repo.checks.length })}</summary>
          <ul className="mt-2 space-y-0.5">
            {repo.checks.map((c) => (
              <li key={c.id}>
                {c.status === "completed" ? (c.conclusion === "success" || c.conclusion === "skipped" || c.conclusion === "neutral" ? "✓" : "✗") : "…"}{" "}
                {c.url !== undefined && /^https?:\/\//.test(c.url) ? (
                  <a href={c.url} target="_blank" rel="noreferrer" className="underline">
                    {c.name}
                  </a>
                ) : (
                  c.name
                )}
              </li>
            ))}
          </ul>
        </details>
      )}

      {repo.general.length > 0 && (
        <div className="space-y-1" data-testid="changes-general">
          <h3 className="text-sm font-semibold">{t("changes.general")}</h3>
          {repo.general.map((f, i) => (
            <div key={i} className="space-y-0.5">
              {f.file !== "" && (
                <code className="text-xs">
                  {f.file}
                  {f.line !== undefined ? `:${f.line}` : ""}
                </code>
              )}
              <FindingNote finding={f} />
            </div>
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className="grid gap-4 min-[900px]:grid-cols-[minmax(220px,300px)_minmax(0,1fr)]">
          <ul className="max-h-[70vh] space-y-0.5 overflow-y-auto rounded-md border p-1 text-sm" aria-label={t("changes.files")} data-testid="changes-files">
            {files.map((f) => {
              const c = countFindings(f.findings);
              return (
                <li key={f.path}>
                  <button
                    type="button"
                    onClick={() => setSelected(f.path)}
                    aria-current={f.path === file?.path ? "true" : undefined}
                    className={cn("flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted", f.path === file?.path && "bg-muted font-medium")}
                    data-testid="changes-file"
                  >
                    <span className="w-4 shrink-0 text-xs text-muted-foreground">{STATUS_MARK[f.status] ?? "?"}</span>
                    <span className="min-w-0 flex-1 break-all">{f.path}</span>
                    {f.ci !== undefined && (
                      <span className={f.ci === "failed" ? "text-destructive" : "text-muted-foreground"} title={t(`changes.ci.${f.ci}`)} data-testid="changes-file-ci">
                        {CI_MARK[f.ci]}
                      </span>
                    )}
                    {c.important > 0 && <Badge variant="destructive">{c.important}</Badge>}
                    {c.minor > 0 && <Badge variant="outline">{c.minor}</Badge>}
                    <span className="shrink-0 text-xs text-muted-foreground">
                      +{f.additions} −{f.deletions}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="min-w-0 space-y-2">
            {file !== undefined && (
              <>
                <h3 className="break-all text-sm font-semibold">{file.path}</h3>
                <DiffView key={file.path} file={file} />
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** Hinweise: woher der Diff kommt, was gekürzt ist, was fehlt. Immer mit Link zum PR. */
function Notices({ repo }: { repo: ChangesRepo }) {
  const t = useT();
  const link = (
    <a href={repo.pullRequest.url} target="_blank" rel="noreferrer" className="underline">
      {t("task.openPr", { number: repo.pullRequest.number })}
    </a>
  );
  return (
    <div className="space-y-1 text-sm text-muted-foreground" data-testid="changes-notices">
      {repo.source === "unavailable" && (
        <p data-testid="changes-unavailable">
          {t(repo.note === "scm-failed" ? "changes.unavailableFailed" : "changes.unavailable")} {link}
        </p>
      )}
      {repo.source === "run-patch" && (
        <p data-testid="changes-run-patch">
          {t("changes.runPatch")} {link}
        </p>
      )}
      {repo.source === "scm" && repo.truncated && (
        <p data-testid="changes-truncated">
          {t("changes.truncated", { count: repo.omittedFiles })} {link}
        </p>
      )}
      {repo.source === "run-patch" && repo.truncated && <p data-testid="changes-truncated">{t("changes.truncated", { count: repo.omittedFiles })}</p>}
      {repo.review?.stale === true && <p data-testid="changes-review-stale">{t("changes.reviewStale", { commit: repo.review.commit.slice(0, 12) })}</p>}
      {repo.review?.mode === "delta" && <p data-testid="changes-review-delta">{t("changes.reviewDelta")}</p>}
      {repo.review === null && repo.source !== "unavailable" && <p>{t("changes.noReview")}</p>}
    </div>
  );
}
