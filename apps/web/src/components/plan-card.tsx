"use client";

import { useActionState, useState } from "react";
import { taskControlAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatTime } from "@/lib/merge-history";
import { displayUser } from "@/lib/user-names";
import type { Plan, UserName } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

function List({ title, items, mono, numbered }: { title: string; items: string[]; mono?: boolean; numbered?: boolean }) {
  if (items.length === 0) return null;
  const Tag = numbered ? "ol" : "ul";
  return (
    <div className="min-w-0">
      <h4 className="text-xs font-medium text-muted-foreground">{title}</h4>
      <Tag className={`${numbered ? "list-decimal" : "list-disc"} space-y-0.5 pl-5 text-sm ${mono ? "font-mono text-xs" : ""}`}>
        {items.map((item, i) => (
          <li key={i} className="break-words">
            {item}
          </li>
        ))}
      </Tag>
    </div>
  );
}

function PlanBody({ plan }: { plan: Plan }) {
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">{plan.summary}</p>
      <List title="Schritte" items={plan.steps} numbered />
      <div className="grid gap-4 md:grid-cols-2">
        <List title="Betroffene Dateien" items={plan.files} mono />
        <List title="Risiken" items={plan.risks} />
      </div>
      <List title="Tests" items={plan.tests} />
    </div>
  );
}

const header = (number: number, createdAt: string | undefined): string => `Plan ${number}${createdAt && formatTime(createdAt) ? ` · erstellt ${formatTime(createdAt).slice(0, 5)}` : ""}`;

/** Der aktuelle Plan als Karte; wartet er auf Entscheidung (und darf der Benutzer entscheiden), sind Freigabe und Ablehnung darin. */
export function PlanCard({ taskId, plan, number, createdAt, status, sourceKind }: { taskId: string; plan: Plan; number: number; createdAt?: string | undefined; status: string; sourceKind: string }) {
  const [state, action, pending] = useActionState(taskControlAction, undefined);
  const [missing, setMissing] = useState(false);
  const mayDecide = useCan("decidePlan");
  const decidable = mayDecide && status === "awaiting-approval" && plan.approval === undefined;

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4" data-testid="plan" aria-label={`Plan ${number}`}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{status === "awaiting-approval" && plan.approval === undefined ? "Plan zur Freigabe" : "Plan"}</h2>
        <span className="text-xs text-muted-foreground" data-testid="plan-meta">
          {header(number, createdAt)}
        </span>
      </header>
      <PlanBody plan={plan} />
      {plan.approval && (
        <p className="text-sm">
          <Badge variant={plan.approval.decision === "approved" ? "success" : "destructive"}>{plan.approval.decision === "approved" ? "freigegeben" : "abgelehnt"}</Badge>
        </p>
      )}
      {decidable && (
        <form action={action} className="space-y-2 border-t pt-4" data-testid="plan-decision">
          <input type="hidden" name="taskId" value={taskId} />
          <input type="hidden" name="planId" value={plan.id} />
          <Label htmlFor="comment">Hinweis oder Ablehnungsgrund</Label>
          <Textarea id="comment" name="comment" rows={3} placeholder="Bei Ablehnung Pflicht; bei Freigabe optional." onChange={() => setMissing(false)} />
          {missing && (
            <p role="alert" className="text-sm text-red-700" data-testid="reject-missing">
              Beim Ablehnen ist ein Grund Pflicht: Er hilft dem nächsten Plan.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" name="action" value="approve" disabled={pending} className="bg-green-600 text-white hover:bg-green-700" data-testid="approve-plan">
              Freigeben
            </Button>
            <Button
              type="submit"
              name="action"
              value="reject"
              variant="outline"
              disabled={pending}
              className="border-red-600 text-red-700 hover:bg-red-50"
              data-testid="reject-plan"
              onClick={(e) => {
                const text = e.currentTarget.form?.elements.namedItem("comment");
                if (text instanceof HTMLTextAreaElement && text.value.trim() === "") {
                  e.preventDefault();
                  setMissing(true);
                }
              }}
            >
              Ablehnen
            </Button>
            {sourceKind === "tracker" && <span className="text-xs text-muted-foreground">Geht auch im Ticket: Label quine:freigeben</span>}
          </div>
          <FormFeedback state={state} />
        </form>
      )}
    </section>
  );
}

/** Ältere Pläne, eingeklappt, mit Entscheidung, Person und Kommentar. */
export function OlderPlan({ plan, number, createdAt, names }: { plan: Plan; number: number; createdAt?: string | undefined; names: readonly UserName[] }) {
  const a = plan.approval;
  const decision = a ? (a.decision === "approved" ? "freigegeben" : "abgelehnt") : "ohne Entscheidung";
  return (
    <details className="rounded-lg border p-3" data-testid="plan-old">
      <summary className="cursor-pointer text-sm">
        {header(number, createdAt)} · {decision}
        {a ? ` von ${displayUser(a.by, names)}` : ""}
      </summary>
      <div className="mt-3 space-y-3">
        {a?.comment && <p className="text-sm">Kommentar: {a.comment}</p>}
        <PlanBody plan={plan} />
      </div>
    </details>
  );
}
