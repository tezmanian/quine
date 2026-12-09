"use client";

import { useActionState } from "react";
import { taskControlAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { FINAL_STATUSES } from "@/lib/status";
import { FormFeedback } from "./form-feedback";

/** Aktionsleiste der Aufgabe (Freigabe und Ablehnung des Plans stehen in der Plan-Karte). Was angeboten wird, hängt vom Zustand ab; verbotene Übergänge lehnt der Server ohnehin mit 409 ab. */
export function TaskControls({ taskId, status }: { taskId: string; status: string }) {
  const t = useT();
  const [state, action, pending] = useActionState(taskControlAction, undefined);
  const final = FINAL_STATUSES.includes(status);
  // Nur Komfort: Der Server prüft jede Aktion selbst (viewer darf nichts davon, 403 wird als Meldung angezeigt).
  const mayRequestChanges = useCan("requestChanges");
  const mayStart = useCan("startTask");
  const mayRetry = useCan("retryTask");
  const mayCancel = useCan("cancelTask");

  return (
    <form action={action} className="space-y-3" data-testid="task-controls">
      <input type="hidden" name="taskId" value={taskId} />

      {mayRequestChanges && status === "in-review" && (
        <div className="space-y-2">
          <Label htmlFor="comment">{t("ga.controls.requestChanges")}</Label>
          <Textarea id="comment" name="comment" rows={3} placeholder={t("ga.controls.requestPlaceholder")} />
          <Button type="submit" name="action" value="request-changes" variant="outline" disabled={pending} data-testid="request-changes">
            {t("ga.controls.requestChanges")}
          </Button>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {mayStart && status === "approved" && (
          <Button type="submit" name="action" value="start" disabled={pending} data-testid="start-task">
            {t("ga.controls.start")}
          </Button>
        )}
        {mayRetry && (status === "failed" || status === "cancelled") && (
          <Button type="submit" name="action" value="retry" variant="secondary" disabled={pending} data-testid="retry-task">
            {status === "cancelled" ? t("ga.controls.reopen") : t("ga.controls.retry")}
          </Button>
        )}
        {mayCancel && !final && (
          <Button type="submit" name="action" value="cancel" variant="destructive" size="sm" disabled={pending} data-testid="cancel-task">
            {t("ga.controls.cancel")}
          </Button>
        )}
      </div>
      <FormFeedback state={state} />
    </form>
  );
}
