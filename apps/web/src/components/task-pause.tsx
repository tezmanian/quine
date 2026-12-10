"use client";

import { useActionState } from "react";
import { setTaskPausedAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";

/** Wer wann pausiert hat; `at` ist schon als Datum formatiert (der Server rendert es mit der Sprache des Benutzers). */
export interface PausedInfo {
  at: string;
  by: string;
}

/**
 * Aufgabenseite: Knopf „Aufgabe pausieren“/„Aufgabe fortsetzen“ und, solange sie pausiert ist, der Hinweis „pausiert seit … von …“.
 * Das Recht ist dasselbe wie für Starten und Abbrechen (`pauseTask`); ohne Recht gibt es nur den Hinweis.
 * Mit `compact` (Board-Karte) gibt es nur den kleinen Knopf.
 */
export function TaskPause({ taskId, paused, canPause = true, compact = false }: { taskId: string; paused: PausedInfo | undefined; canPause?: boolean; compact?: boolean }) {
  const [state, action, pending] = useActionState(setTaskPausedAction, undefined);
  const allowed = useCan("pauseTask");
  const t = useT();
  const isPaused = paused !== undefined;
  const showButton = allowed && canPause;
  const label = isPaused ? t("pause.taskResumeButton") : t("pause.taskPauseButton");
  return (
    <div className={compact ? undefined : "space-y-2"} data-testid="task-pause">
      {!compact && paused && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status" data-testid="task-paused-hint">
          {t("pause.taskHint", { at: paused.at, by: paused.by })}
        </p>
      )}
      {showButton && (
        <form action={action} className={compact ? "flex" : "flex items-center gap-3"}>
          <input type="hidden" name="taskId" value={taskId} />
          <input type="hidden" name="paused" value={isPaused ? "false" : "true"} />
          {compact ? (
            <Button
              type="submit"
              variant={isPaused ? "default" : "outline"}
              size="icon"
              disabled={pending}
              aria-label={label}
              title={label}
              data-testid="task-pause-button"
              className={isPaused ? undefined : "opacity-0 focus-visible:opacity-100 group-focus-within/card:opacity-100 group-hover/card:opacity-100 [@media(hover:none)]:opacity-100"}
            >
              <span aria-hidden>{isPaused ? "▶" : "⏸"}</span>
            </Button>
          ) : (
            <Button type="submit" variant={isPaused ? "default" : "outline"} disabled={pending} data-testid="task-pause-button">
              {label}
            </Button>
          )}
          {!compact && <FormFeedback state={state} />}
        </form>
      )}
    </div>
  );
}
