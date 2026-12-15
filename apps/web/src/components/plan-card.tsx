"use client";

import { useActionState, useState } from "react";
import { taskControlAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldHelp, LabelWithHelp, helpId } from "@/components/field-help";
import { useFormat, useT } from "@/i18n/provider";
import type { Format } from "@/i18n/format";
import type { TFunction } from "@/i18n/translate";
import { displayUser } from "@/lib/user-names";
import type { PendingSplit, Plan, PlanReviewView, UserName } from "@/lib/types";
import { FormFeedback } from "./form-feedback";
import { PlanCompare } from "./plan-diff";
import { PlanEvidence, WithMarkers, type PlanEvidenceMap } from "./plan-evidence";
import { PlanReviewPanel } from "./plan-review-panel";
import { PlanVariantsPanel } from "./plan-variants-panel";
import { SplitApproval } from "./split-parts";
import { hasVariants } from "@/lib/plan-review";

function List({ title, items, mono, numbered, evidenceIds = [], scope = "" }: { title: string; items: string[]; mono?: boolean; numbered?: boolean; evidenceIds?: readonly string[]; scope?: string }) {
  if (items.length === 0) return null;
  const Tag = numbered ? "ol" : "ul";
  return (
    <div className="min-w-0">
      <h4 className="text-xs font-medium text-muted-foreground">{title}</h4>
      <Tag className={`${numbered ? "list-decimal" : "list-disc"} space-y-0.5 pl-5 text-sm ${mono ? "font-mono text-xs" : ""}`}>
        {items.map((item, i) => (
          <li key={i} className="break-words">
            <WithMarkers text={item} ids={evidenceIds} scope={scope} />
          </li>
        ))}
      </Tag>
    </div>
  );
}

function PlanBody({ plan, evidence }: { plan: Plan; evidence?: PlanEvidenceMap | undefined }) {
  const t = useT();
  const ids = plan.evidenceIds ?? [];
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">{plan.summary}</p>
      <List title={t("ga.plan.steps")} items={plan.steps} numbered evidenceIds={ids} scope={plan.id} />
      <div className="grid gap-4 md:grid-cols-2">
        <List title={t("ga.plan.files")} items={plan.files} mono />
        <List title={t("ga.plan.risks")} items={plan.risks} evidenceIds={ids} scope={plan.id} />
      </div>
      <List title={t("ga.plan.tests")} items={plan.tests} />
      <PlanEvidence ids={ids} evidence={evidence ?? {}} scope={plan.id} />
    </div>
  );
}

const header = (number: number, createdAt: string | undefined, t: TFunction, format: Format): string => (createdAt && !Number.isNaN(new Date(createdAt).getTime()) ? t("ga.plan.headerAt", { number, time: format.time(createdAt, false) }) : t("ga.plan.header", { number }));

/** Der aktuelle Plan als Karte; wartet er auf Entscheidung (und darf der Benutzer entscheiden), sind Freigabe und Ablehnung darin. */
export function PlanCard({ taskId, plan, number, createdAt, status, sourceKind, review, previous, pendingSplit, evidence }: { taskId: string; plan: Plan; number: number; previous?: Plan | undefined; createdAt?: string | undefined; status: string; sourceKind: string; review?: PlanReviewView | undefined; pendingSplit?: PendingSplit | undefined; evidence?: PlanEvidenceMap | undefined }) {
  const t = useT();
  const format = useFormat();
  const [state, action, pending] = useActionState(taskControlAction, undefined);
  const [missing, setMissing] = useState(false);
  const mayDecide = useCan("decidePlan");
  const decidable = mayDecide && status === "awaiting-approval" && plan.approval === undefined;

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4" data-testid="plan" aria-label={t("ga.plan.aria", { number })}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{status === "awaiting-approval" && plan.approval === undefined ? t("ga.plan.titleForApproval") : t("ga.plan.title")}</h2>
        <span className="text-xs text-muted-foreground" data-testid="plan-meta">
          {header(number, createdAt, t, format)}
        </span>
      </header>
      {pendingSplit !== undefined && pendingSplit.planId === plan.id ? <SplitApproval split={pendingSplit} t={t} /> : <PlanBody plan={plan} evidence={evidence} />}
      <PlanCompare previous={previous} previousNumber={number - 1} current={plan} />
      {review && (hasVariants(review) ? <PlanVariantsPanel taskId={taskId} planId={plan.id} status={status} decided={plan.approval !== undefined} review={review} /> : <PlanReviewPanel review={review} />)}
      {plan.approval && (
        <p className="text-sm">
          <Badge variant={plan.approval.decision === "approved" ? "success" : "destructive"}>{plan.approval.decision === "approved" ? t("ga.plan.approved") : t("ga.plan.rejected")}</Badge>
        </p>
      )}
      {decidable && (
        <form action={action} className="space-y-2 border-t pt-4" data-testid="plan-decision">
          <input type="hidden" name="taskId" value={taskId} />
          <input type="hidden" name="planId" value={plan.id} />
          <LabelWithHelp help={<FieldHelp id={helpId("comment")}>{t("ga.help.planComment")}</FieldHelp>}>
            <Label htmlFor="comment">{t("ga.plan.commentLabel")}</Label>
          </LabelWithHelp>
          <Textarea id="comment" name="comment" rows={3} placeholder={t("ga.plan.commentPlaceholder")} aria-describedby={helpId("comment")} onChange={() => setMissing(false)} />
          {missing && (
            <p role="alert" className="text-sm text-red-700" data-testid="reject-missing">
              {t("ga.plan.rejectMissing")}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" name="action" value="approve" disabled={pending} className="bg-green-600 text-white hover:bg-green-700" data-testid="approve-plan" data-palette-action="approve-plan">
              {t("ga.plan.approve")}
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
              {t("ga.plan.reject")}
            </Button>
            {sourceKind === "tracker" && <span className="text-xs text-muted-foreground">{t("ga.plan.viaTicket")}</span>}
          </div>
          <FormFeedback state={state} />
        </form>
      )}
    </section>
  );
}

/** Ältere Pläne, eingeklappt, mit Entscheidung, Person und Kommentar. */
export function OlderPlan({ plan, number, createdAt, names, previous, evidence }: { plan: Plan; number: number; previous?: Plan | undefined; createdAt?: string | undefined; names: readonly UserName[]; evidence?: PlanEvidenceMap | undefined }) {
  const t = useT();
  const format = useFormat();
  const a = plan.approval;
  const decision = a ? (a.decision === "approved" ? t("ga.plan.approved") : t("ga.plan.rejected")) : t("ga.plan.noDecision");
  return (
    <details className="rounded-lg border p-3" data-testid="plan-old">
      <summary className="cursor-pointer text-sm">
        {header(number, createdAt, t, format)} · {decision}
        {a ? t("ga.plan.by", { name: displayUser(a.by, names) }) : ""}
      </summary>
      <div className="mt-3 space-y-3">
        {a?.comment && <p className="text-sm">{t("ga.plan.comment", { comment: a.comment })}</p>}
        <PlanBody plan={plan} evidence={evidence} />
        <PlanCompare previous={previous} previousNumber={number - 1} current={plan} />
      </div>
    </details>
  );
}
