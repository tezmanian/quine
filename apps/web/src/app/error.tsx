"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/** Fehler beim Laden einer Seite, meist: der Server ist nicht erreichbar. Die Meldung enthält nie ein Token. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="space-y-3" data-testid="page-error">
      <Alert variant="destructive">
        Die Seite konnte nicht geladen werden. Läuft der Quine-Server, und stimmen <code>QUINE_SERVER_URL</code> und <code>QUINE_UI_TOKEN</code>?
        {error.digest ? ` (Kennung ${error.digest})` : ""}
      </Alert>
      <Button onClick={() => reset()}>Noch einmal versuchen</Button>
    </div>
  );
}
