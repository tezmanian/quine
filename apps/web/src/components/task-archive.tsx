"use client";

import { useActionState } from "react";
import { setTaskArchivedAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";

/**
 * Aufgabenseite: Knopf „Aufgabe archivieren“/„Aufgabe zurückholen“ und, solange sie archiviert ist, der Hinweis mit Herkunft.
 * `hint` ist schon übersetzt (der Server rendert Datum und Sprache). Ohne Recht `archiveTask` gibt es nur den Hinweis.
 * Wenn der Server das Archivieren ablehnt (Lauf, Freigabe, offener PR), steht seine Meldung neben dem Knopf.
 */
export function TaskArchive({ taskId, archived, hint }: { taskId: string; archived: boolean; hint?: string | undefined }) {
  const [state, action, pending] = useActionState(setTaskArchivedAction, undefined);
  const allowed = useCan("archiveTask");
  const t = useT();
  return (
    <div className="space-y-2" data-testid="task-archive">
      {archived && hint && (
        <p className="rounded-md border px-3 py-2 text-sm" role="status" data-testid="task-archived-hint">
          {hint}
        </p>
      )}
      {allowed && (
        <form action={action} className="flex items-center gap-3">
          <input type="hidden" name="taskId" value={taskId} />
          <input type="hidden" name="archived" value={archived ? "false" : "true"} />
          <Button type="submit" variant="outline" disabled={pending} data-testid="task-archive-button">
            {archived ? t("taskArchive.restoreButton") : t("taskArchive.archiveButton")}
          </Button>
          <FormFeedback state={state} />
        </form>
      )}
    </div>
  );
}
