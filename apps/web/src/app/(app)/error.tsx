"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";

/** Fehler beim Laden einer Seite, meist: der Server ist nicht erreichbar. Die Meldung enthält nie ein Token. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const t = useT();
  return (
    <div className="space-y-3" data-testid="page-error">
      <Alert variant="destructive">
        {t("appError.message")}
        {error.digest ? ` ${t("appError.digest", { digest: error.digest })}` : ""}
      </Alert>
      <Button onClick={() => reset()}>{t("appError.retry")}</Button>
    </div>
  );
}
