"use client";

import { useActionState } from "react";
import { taskControlAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldHelp, LabelWithHelp, helpId } from "@/components/field-help";
import { useT } from "@/i18n/provider";
import { FINAL_STATUSES } from "@/lib/status";
import { FormFeedback } from "./form-feedback";

export interface OverrideAgent {
  id: string;
  name: string;
  role: string;
}

/**
 * „Nur für diesen Lauf“: anderer Agent (Planner oder Developer), anderes Modell oder anderer Aufwand für den nächsten Lauf; gilt nicht
 * dauerhaft. Leere Felder = keine Abweichung. Die Felder gehören zum umgebenden Formular der Aktionsleiste.
 */
function OverrideFields({ agents, prefix }: { agents: readonly OverrideAgent[]; prefix: string }) {
  const t = useT();
  return (
    <details className="rounded-md border p-2 text-sm" data-testid={`override-${prefix}`}>
      <summary className="cursor-pointer">{t("ga.controls.overrideTitle")}</summary>
      <div className="mt-2 grid gap-2 sm:grid-cols-3">
        {agents.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor={`${prefix}-agent`}>{t("ga.controls.overrideAgent")}</Label>
            <select id={`${prefix}-agent`} name="overrideAgent" defaultValue="" className="h-9 w-full rounded-md border bg-background px-2 text-sm">
              <option value="">{t("ga.controls.overrideAgentDefault")}</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.role})
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor={`${prefix}-model`}>{t("ga.controls.overrideModel")}</Label>
          <Input id={`${prefix}-model`} name="overrideModel" maxLength={128} pattern="[A-Za-z0-9][A-Za-z0-9._:\[\]\-]*" placeholder={t("ga.controls.overrideModelPlaceholder")} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${prefix}-effort`}>{t("ga.controls.overrideEffort")}</Label>
          <select id={`${prefix}-effort`} name="overrideEffort" defaultValue="" className="h-9 w-full rounded-md border bg-background px-2 text-sm">
            <option value="">{t("ga.controls.overrideEffortDefault")}</option>
            {["low", "medium", "high"].map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
        </div>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{t("ga.controls.overrideHint")}</p>
    </details>
  );
}

/** Aktionsleiste der Aufgabe (Freigabe und Ablehnung des Plans stehen in der Plan-Karte). Was angeboten wird, hängt vom Zustand ab; verbotene Übergänge lehnt der Server ohnehin mit 409 ab. */
export function TaskControls({ taskId, status, agents = [] }: { taskId: string; status: string; agents?: readonly OverrideAgent[] }) {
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
          <LabelWithHelp help={<FieldHelp id={helpId("comment")}>{t("ga.help.requestChanges")}</FieldHelp>}>
            <Label htmlFor="comment">{t("ga.controls.requestChanges")}</Label>
          </LabelWithHelp>
          <Textarea id="comment" name="comment" rows={3} data-palette-action="request-changes" placeholder={t("ga.controls.requestPlaceholder")} aria-describedby={helpId("comment")} />
          <OverrideFields agents={agents} prefix="changes" />
          <Button type="submit" name="action" value="request-changes" variant="outline" disabled={pending} data-testid="request-changes">
            {t("ga.controls.requestChanges")}
          </Button>
        </div>
      )}

      {mayRetry && (status === "failed" || status === "cancelled") && <OverrideFields agents={agents} prefix="retry" />}

      <div className="flex flex-wrap gap-2">
        {mayStart && status === "approved" && (
          <Button type="submit" name="action" value="start" disabled={pending} data-testid="start-task" data-palette-action="start-task">
            {t("ga.controls.start")}
          </Button>
        )}
        {mayRetry && (status === "failed" || status === "cancelled") && (
          <Button type="submit" name="action" value="retry" variant="secondary" disabled={pending} data-testid="retry-task" data-palette-action="retry-task">
            {status === "cancelled" ? t("ga.controls.reopen") : t("ga.controls.retry")}
          </Button>
        )}
        {mayCancel && !final && (
          <Button type="submit" name="action" value="cancel" variant="destructive" size="sm" disabled={pending} data-testid="cancel-task" data-palette-action="cancel-task">
            {t("ga.controls.cancel")}
          </Button>
        )}
      </div>
      <FormFeedback state={state} />
    </form>
  );
}
