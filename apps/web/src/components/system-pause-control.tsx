"use client";

import { useActionState } from "react";
import { pauseSystemAction, resumeSystemAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";

/** Knopf „Alle Jobs pausieren“ bzw. „Fortsetzen“ auf der Seite Worker (nur mit dem Recht `pauseSystem`). */
export function SystemPauseControl({ paused }: { paused: boolean }) {
  const [state, action, pending] = useActionState(paused ? resumeSystemAction : pauseSystemAction, undefined);
  const allowed = useCan("pauseSystem");
  const t = useT();
  if (!allowed) return null;
  return (
    <form action={action} className="space-y-2" data-testid="system-pause-form">
      <Button type="submit" variant={paused ? "outline" : "destructive"} size="sm" disabled={pending} data-testid="system-pause-button">
        {paused ? t("hostLoad.pause.resume") : t("hostLoad.pause.button")}
      </Button>
      <p className="text-xs text-muted-foreground">{t("hostLoad.pause.hint")}</p>
      <FormFeedback state={state} />
    </form>
  );
}
