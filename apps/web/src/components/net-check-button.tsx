"use client";

import { useActionState } from "react";
import { requestNetCheckAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";

/** Knopf „Netz jetzt prüfen“ (nur mit dem Recht `checkNetwork`). Der Worker führt den Test bei seiner nächsten Abfrage aus (bis 60 s). */
export function NetCheckButton() {
  const [state, action, pending] = useActionState(requestNetCheckAction, undefined);
  const allowed = useCan("checkNetwork");
  const t = useT();
  if (!allowed) return null;
  return (
    <form action={action} className="space-y-2" data-testid="net-check-form">
      <Button type="submit" variant="outline" size="sm" disabled={pending} data-testid="net-check-button">
        {t("net.check")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}
