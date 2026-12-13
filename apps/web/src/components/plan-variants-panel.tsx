"use client";

import { useActionState, useState } from "react";
import { taskControlAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import { comparableVariants } from "@/lib/plan-diff";
import { canChooseVariant, rankedVariants } from "@/lib/plan-review";
import type { PlanReviewView, PlanVariant } from "@/lib/types";
import { FormFeedback } from "./form-feedback";
import { PlanVariantsCompare } from "./plan-variants-compare";
import { VariantCritics, VariantHead } from "./plan-variant-parts";

/** Eine Liste aus fremdem Text; steht immer als reiner Text, nie als HTML. */
function Items({ title, items, mono }: { title: string; items: string[]; mono?: boolean }) {
  if (items.length === 0) return null;
  return (
    <div className="min-w-0">
      <h5 className="text-xs font-medium text-muted-foreground">{title}</h5>
      <ul className={`list-disc space-y-0.5 pl-5 text-sm ${mono ? "font-mono text-xs" : ""}`}>
        {items.map((item, i) => (
          <li key={i} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

function VariantItem({ taskId, planId, variant, review, decidable }: { taskId: string; planId: string; variant: PlanVariant; review: PlanReviewView; decidable: boolean }) {
  const t = useT();
  const [state, action, pending] = useActionState(taskControlAction, undefined);
  return (
    <li className="space-y-2 rounded-md border p-3" data-testid="plan-variant" data-variant={variant.variant} data-chosen={variant.chosen}>
      <VariantHead variant={variant} review={review} />
      <p className="break-words text-sm">{variant.plan.summary}</p>
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground">{t("ga.planVariants.content")}</summary>
        <div className="mt-2 space-y-2">
          <Items title={t("ga.plan.steps")} items={variant.plan.steps} />
          <Items title={t("ga.plan.files")} items={variant.plan.files} mono />
          <Items title={t("ga.plan.tests")} items={variant.plan.tests} />
          <Items title={t("ga.plan.risks")} items={variant.plan.risks} />
        </div>
      </details>
      <VariantCritics variant={variant} review={review} />
      {decidable && !variant.chosen && (
        <form
          action={action}
          className="border-t pt-2"
          data-testid="plan-variant-decision"
          onSubmit={(e) => {
            // Eine Entscheidung gegen die Bewertung: erst nach Bestätigung
            if (!window.confirm(t("ga.planVariants.confirm"))) e.preventDefault();
          }}
        >
          <input type="hidden" name="taskId" value={taskId} />
          <input type="hidden" name="planId" value={planId} />
          <input type="hidden" name="variantId" value={variant.planId} />
          <Button type="submit" name="action" value="approve" variant="outline" disabled={pending} data-testid="approve-variant">
            {t("ga.planVariants.approve")}
          </Button>
          <FormFeedback state={state} />
        </form>
      )}
    </li>
  );
}

/**
 * Varianten der Planer (Entscheidung 0036, Baustein C): alle Varianten mit Rang, Planer, Punkten, Kurzfassung, ausklappbarem Planinhalt
 * und Befunden. Die Schaltfläche „Diese Variante freigeben“ gibt es nur für berechtigte Benutzer und nur, solange der Plan unentschieden ist.
 */
export function PlanVariantsPanel({ taskId, planId, status, decided, review }: { taskId: string; planId: string; status: string; decided: boolean; review: PlanReviewView }) {
  const t = useT();
  const mayDecide = useCan("decidePlan");
  const variants = rankedVariants(review);
  const decidable = mayDecide && canChooseVariant(status, decided);
  const [sideBySide, setSideBySide] = useState(false);
  const canCompare = comparableVariants(variants);
  return (
    <section className="space-y-2 border-t pt-4" data-testid="plan-variants" aria-label={t("ga.planVariants.title")}>
      <h3 className="text-sm font-semibold">{t("ga.planVariants.title")}</h3>
      {review.status === "reviewing" && (
        <p className="text-xs text-muted-foreground" data-testid="plan-variants-status">
          {t("ga.planVariants.reviewing")}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t("ga.planVariants.intro", { count: variants.length })}</p>
      {canCompare && (
        <Button type="button" variant="outline" size="sm" aria-pressed={sideBySide} onClick={() => setSideBySide((v) => !v)} data-testid="plan-variants-toggle">
          {t("ga.planVariants.compareToggle")}
        </Button>
      )}
      {canCompare && sideBySide && <PlanVariantsCompare variants={variants} review={review} />}
      <ul className="space-y-2">
        {variants.map((v) => (
          <VariantItem key={v.planId} taskId={taskId} planId={planId} variant={v} review={review} decidable={decidable} />
        ))}
      </ul>
    </section>
  );
}
