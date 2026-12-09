"use client";

import { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { ActionState } from "@/app/actions";

/**
 * Zeigt ein Einmalpasswort (Entscheidung 0023) genau so lange, wie der Zustand der Aktion es hält. Es liegt nur im
 * Arbeitsspeicher dieser Komponente: nicht in einem Cookie, nicht im Browser-Speicher, nicht in der Adresse.
 */
export function OneTimePassword({ state }: { state: ActionState | undefined }) {
  const [copied, setCopied] = useState(false);
  if (!state?.ok || !state.oneTimePassword) return null;
  const password = state.oneTimePassword;
  return (
    <Alert variant="warning" data-testid="one-time-password-box">
      <p>
        Einmalpasswort{state.oneTimeFor ? <> für <strong>{state.oneTimeFor}</strong></> : null}: wird nur jetzt angezeigt. Bitte sicher weitergeben; der Benutzer muss es bei der ersten Anmeldung ändern.
      </p>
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
          {copied ? "Kopiert" : "Kopieren"}
        </Button>
      </p>
    </Alert>
  );
}
