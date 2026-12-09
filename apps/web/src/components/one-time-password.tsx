"use client";

import { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import type { ActionState } from "@/app/actions";

/**
 * Zeigt ein Einmalpasswort (Entscheidung 0023) genau so lange, wie der Zustand der Aktion es hält. Es liegt nur im
 * Arbeitsspeicher dieser Komponente: nicht in einem Cookie, nicht im Browser-Speicher, nicht in der Adresse.
 */
export function OneTimePassword({ state }: { state: ActionState | undefined }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  if (!state?.ok || !state.oneTimePassword) return null;
  const password = state.oneTimePassword;
  return (
    <Alert variant="warning" data-testid="one-time-password-box">
      <p>{state.oneTimeFor ? t("admin.oneTime.withUser", { user: state.oneTimeFor }) : t("admin.oneTime.withoutUser")}</p>
      <p className="mt-2 flex items-center gap-2">
        <code className="select-all rounded bg-muted px-2 py-1 font-mono" data-testid="one-time-password">
          {password}
        </code>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="copy-one-time-password"
          onClick={() => {
            void navigator.clipboard?.writeText(password).then(() => setCopied(true));
          }}
        >
          {copied ? t("admin.oneTime.copied") : t("admin.oneTime.copy")}
        </Button>
      </p>
    </Alert>
  );
}
