"use client";

import { useActionState } from "react";
import { taskControlAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FINAL_STATUSES } from "@/lib/status";
import type { Plan } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

/** Alle Knöpfe der Aufgabe. Was angeboten wird, hängt vom Zustand ab; verbotene Übergänge lehnt der Server ohnehin mit 409 ab. */
export function TaskControls({ taskId, status, pendingPlan }: { taskId: string; status: string; pendingPlan: Plan | undefined }) {
  const [state, action, pending] = useActionState(taskControlAction, undefined);
  const final = FINAL_STATUSES.includes(status);
  // Nur Komfort: Der Server prüft jede Aktion selbst (viewer darf nichts davon, 403 wird als Meldung angezeigt).
  const mayDecide = useCan("decidePlan");
  const mayRequestChanges = useCan("requestChanges");
  const mayStart = useCan("startTask");
  const mayRetry = useCan("retryTask");
  const mayCancel = useCan("cancelTask");

  return (
    <form action={action} className="space-y-3" data-testid="task-controls">
      <input type="hidden" name="taskId" value={taskId} />
      {pendingPlan && <input type="hidden" name="planId" value={pendingPlan.id} />}

      {mayDecide && status === "awaiting-approval" && pendingPlan && (
        <div className="space-y-2">
          <Label htmlFor="comment">Kommentar (beim Ablehnen Pflicht)</Label>
          <Textarea id="comment" name="comment" rows={3} placeholder="Warum wird der Plan abgelehnt, oder was soll bei der Umsetzung beachtet werden?" />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" name="action" value="approve" disabled={pending} data-testid="approve-plan">
              Plan freigeben
            </Button>
            <Button type="submit" name="action" value="reject" variant="outline" disabled={pending} data-testid="reject-plan">
              Plan ablehnen
            </Button>
          </div>
        </div>
      )}

      {mayRequestChanges && status === "in-review" && (
        <div className="space-y-2">
          <Label htmlFor="comment">Änderungen anfordern</Label>
          <Textarea id="comment" name="comment" rows={3} placeholder="Was soll anders werden? Der Kommentar geht an den nächsten Plan und an den Pull Request." />
          <Button type="submit" name="action" value="request-changes" variant="outline" disabled={pending} data-testid="request-changes">
            Änderungen anfordern
          </Button>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {mayStart && status === "approved" && (
          <Button type="submit" name="action" value="start" disabled={pending} data-testid="start-task">
            Umsetzung starten
          </Button>
        )}
        {mayRetry && (status === "failed" || status === "cancelled") && (
          <Button type="submit" name="action" value="retry" variant="secondary" disabled={pending} data-testid="retry-task">
            {status === "cancelled" ? "Wieder öffnen" : "Erneut versuchen"}
          </Button>
        )}
        {mayCancel && !final && (
          <Button type="submit" name="action" value="cancel" variant="destructive" size="sm" disabled={pending} data-testid="cancel-task">
            Aufgabe abbrechen
          </Button>
        )}
      </div>
      <FormFeedback state={state} />
    </form>
  );
}
