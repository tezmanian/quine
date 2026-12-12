"use client";

import { useActionState } from "react";
import { setProjectPausedAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import { pauseButtonLabel } from "@/lib/pause";

/**
 * Kopf der Projektseite: Knopf „Pausieren“/„Fortsetzen“ (setzt `project.paused`) und, solange das Projekt pausiert ist, der Hinweis.
 * Das Recht ist dasselbe wie für die Projekteinstellungen (`manageProjects`); ohne Recht gibt es nur den Hinweis.
 */
export function ProjectPause({ projectId, paused }: { projectId: string; paused: boolean }) {
  const [state, action, pending] = useActionState(setProjectPausedAction, undefined);
  const allowed = useCan("manageProjects", projectId);
  const t = useT();
  return (
    <div className="space-y-2" data-testid="project-pause">
      {paused && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status" data-testid="project-paused-hint">
          {t("pause.hint")}
        </p>
      )}
      {allowed && (
        <form action={action} className="flex items-center gap-3">
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="paused" value={paused ? "false" : "true"} />
          <Button type="submit" variant={paused ? "default" : "outline"} disabled={pending} data-testid="project-pause-button">
            {pauseButtonLabel(paused, t)}
          </Button>
          <FormFeedback state={state} />
        </form>
      )}
    </div>
  );
}
