"use client";

import { useActionState } from "react";
import { followUpAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import type { FollowUpView } from "@/lib/types";

/**
 * Folge-Ticket für offene Review-Befunde: Entwurf mit Befundliste, „Anlegen“ und „Verwerfen“ (nur für Berechtigte), nach dem Anlegen der Link.
 * Alles Fremde (Titel, Dateien, Gründe) steht als reiner Text, nie als HTML; der Link nur bei http(s).
 */
export function FollowUpCard({ taskId, view }: { taskId: string; view: FollowUpView }) {
  const t = useT();
  const can = useCan("decidePlan") && view.canDecide !== false;
  const [state, act, acting] = useActionState(followUpAction, undefined);
  const safeUrl = view.ticket !== undefined && /^https?:\/\//i.test(view.ticket.url) ? view.ticket.url : undefined;
  return (
    <section className="space-y-3 rounded-lg border p-4" aria-label={t("followUp.title")} data-testid="follow-up-card">
      <h2 className="text-sm font-semibold">{t("followUp.title")}</h2>
      <p className="text-xs text-muted-foreground">{t(`followUp.status.${view.status}`)}</p>
      <p className="whitespace-pre-wrap break-words text-sm font-medium" data-testid="follow-up-title">
        {view.title}
      </p>
      <ul className="space-y-1 text-sm" data-testid="follow-up-findings">
        {view.findings.map((f, i) => (
          <li key={i} className="whitespace-pre-wrap break-words">
            <code className="text-xs">
              {f.file}
              {f.line === undefined ? "" : `:${f.line}`}
            </code>{" "}
            ({t(f.severity === "important" ? "followUp.important" : "followUp.minor")}): {f.reason}
          </li>
        ))}
      </ul>
      {view.note && <p className="text-xs text-muted-foreground">{view.note}</p>}
      {view.status === "created" && view.ticket && (
        <p className="text-sm" data-testid="follow-up-ticket">
          {safeUrl ? (
            <a href={safeUrl} className="underline" target="_blank" rel="noreferrer">
              {t("followUp.open", { id: view.ticket.externalId })}
            </a>
          ) : (
            view.ticket.externalId
          )}
        </p>
      )}
      {view.status === "draft" && can && (
        <form action={act} className="flex gap-2" data-testid="follow-up-form">
          <input type="hidden" name="taskId" value={taskId} />
          <Button type="submit" name="action" value="create" disabled={acting} data-testid="follow-up-create">
            {t("followUp.create")}
          </Button>
          <Button type="submit" name="action" value="dismiss" variant="outline" disabled={acting} data-testid="follow-up-dismiss">
            {t("followUp.dismiss")}
          </Button>
        </form>
      )}
      <FormFeedback state={state} />
    </section>
  );
}
