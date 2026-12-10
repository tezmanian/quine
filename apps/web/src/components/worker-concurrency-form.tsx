"use client";

import { useActionState } from "react";
import { saveWorkerConcurrencyAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import type { WorkerRow } from "@/lib/settings-page";

/**
 * „Gleichzeitige Jobs“ eines Workers: Eingabe mit Speichern und Zurücksetzen, darunter der wirksame Wert mit Quelle. Ohne die Rolle
 * für `saveSettings` nur Anzeige (der Server prüft verbindlich). Gespeichert wird je Kennung im Server; der Worker übernimmt den Wert
 * innerhalb einer Minute ohne Neustart.
 */
export function WorkerConcurrencyForm({ workerId, concurrency }: { workerId: string; concurrency: WorkerRow["concurrency"] }) {
  const t = useT();
  const allowed = useCan("saveSettings");
  const [state, action, pending] = useActionState(saveWorkerConcurrencyAction, undefined);
  const inputId = `concurrency-${workerId}`;
  const chip = (
    <span className="inline-block rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground" data-testid="worker-concurrency-effective">
      {t("workers.concurrency.effective", { value: concurrency.effective, source: concurrency.sourceText })}
    </span>
  );
  return (
    <div className="space-y-1" data-testid="worker-concurrency">
      {allowed ? (
        <div className="space-y-1">
          <Label htmlFor={inputId} className="text-xs">
            {t("workers.concurrency.label")}
          </Label>
          {/* Zwei Formulare mit derselben Aktion: „Zurücksetzen“ schickt nur Kennung und `reset`, unabhängig vom Eingabefeld. */}
          <div className="flex items-center gap-2">
            <form action={action} className="flex items-center gap-2">
              <input type="hidden" name="workerId" value={workerId} />
              <Input
                id={inputId}
                name="value"
                type="number"
                inputMode="numeric"
                min={concurrency.min}
                max={concurrency.max}
                step={1}
                defaultValue={concurrency.ui ?? ""}
                placeholder={String(concurrency.effective)}
                className="w-20"
                aria-describedby={`${inputId}-help`}
              />
              <Button type="submit" size="sm" disabled={pending}>
                {t("settings.save")}
              </Button>
            </form>
            <form action={action}>
              <input type="hidden" name="workerId" value={workerId} />
              <input type="hidden" name="reset" value="1" />
              <Button type="submit" size="sm" variant="outline" disabled={pending || concurrency.ui === null} data-testid="worker-concurrency-reset">
                {t("settings.reset")}
              </Button>
            </form>
          </div>
          <FormFeedback state={state} />
        </div>
      ) : (
        <p className="text-xs">
          {t("workers.concurrency.label")}: <span className="font-medium">{concurrency.effective}</span>
        </p>
      )}
      {chip}
      <p id={`${inputId}-help`} className="max-w-xs text-xs text-muted-foreground">
        {t("workers.concurrency.help", { min: concurrency.min, max: concurrency.max })}
      </p>
      {concurrency.randomId && (
        <p className="max-w-xs text-xs text-muted-foreground" data-testid="worker-random-id">
          {t("workers.concurrency.randomId")}
        </p>
      )}
    </div>
  );
}
