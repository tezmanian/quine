"use client";

import { useActionState, useState } from "react";
import { mergeTaskAction, taskControlAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/input";
import { useT } from "@/i18n/provider";
import { headsOf } from "@/lib/changes";
import type { ChangesRepo } from "@/lib/types";

/**
 * Aktionen im Reiter „Änderungen“: Links zu den PRs, „Änderungen anfordern“ mit Kommentar (Recht `requestChanges`) und „Mergen“
 * mit Bestätigung (Recht `pr.merge`, Maintainer). Nur Komfort: Der Server prüft Rechte und Voraussetzungen selbst.
 */
export function ChangesActions({ taskId, status, repos }: { taskId: string; status: string; repos: readonly ChangesRepo[] }) {
  const t = useT();
  const mayRequest = useCan("requestChanges");
  const mayMerge = useCan("mergePullRequest");
  const [changes, requestChanges, requesting] = useActionState(taskControlAction, undefined);
  const [merged, merge, merging] = useActionState(mergeTaskAction, undefined);
  const [confirm, setConfirm] = useState(false);
  const inReview = status === "in-review";

  return (
    <section className="space-y-4 rounded-lg border p-4" aria-label={t("changes.actions")} data-testid="changes-actions">
      <ul className="space-y-1 text-sm">
        {repos.map((r) => (
          <li key={r.repoId}>
            <a href={r.pullRequest.url} target="_blank" rel="noreferrer" className="underline" data-testid="changes-pr-link">
              {repos.length > 1 ? `${r.repoId}: ` : ""}
              {t("task.openPr", { number: r.pullRequest.number })}
            </a>
          </li>
        ))}
      </ul>

      {mayRequest && inReview && (
        <form action={requestChanges} className="space-y-2" data-testid="changes-request-form">
          <input type="hidden" name="taskId" value={taskId} />
          <Label htmlFor="changes-comment">{t("changes.requestLabel")}</Label>
          <Textarea id="changes-comment" name="comment" rows={3} placeholder={t("ga.controls.requestPlaceholder")} />
          <Button type="submit" name="action" value="request-changes" variant="outline" disabled={requesting} data-testid="changes-request">
            {t("ga.controls.requestChanges")}
          </Button>
          <FormFeedback state={changes} />
        </form>
      )}

      {mayMerge && inReview && (
        <form action={merge} className="space-y-2" data-testid="changes-merge-form">
          <input type="hidden" name="taskId" value={taskId} />
          <input type="hidden" name="heads" value={JSON.stringify(headsOf(repos))} />
          <p className="text-xs text-muted-foreground">{t("changes.mergeHint")}</p>
          {!confirm ? (
            <Button type="button" onClick={() => setConfirm(true)} data-testid="changes-merge">
              {t("changes.merge")}
            </Button>
          ) : (
            <div className="flex flex-wrap items-center gap-2" role="alertdialog" aria-label={t("changes.mergeConfirm", { count: repos.length })}>
              <span className="text-sm">{t("changes.mergeConfirm", { count: repos.length })}</span>
              <Button type="submit" disabled={merging} data-testid="changes-merge-confirm">
                {t("changes.mergeYes")}
              </Button>
              <Button type="button" variant="outline" onClick={() => setConfirm(false)} disabled={merging}>
                {t("changes.mergeNo")}
              </Button>
            </div>
          )}
          <FormFeedback state={merged} />
        </form>
      )}
    </section>
  );
}
