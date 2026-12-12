"use client";

import { useState } from "react";
import { useT } from "@/i18n/provider";
import { baseVariant } from "@/lib/plan-diff";
import type { PlanReviewView, PlanVariant } from "@/lib/types";
import { PlanDiffView } from "./plan-diff";
import { VariantCritics, VariantHead } from "./plan-variant-parts";

/** Planinhalt als reiner Text (Basisspalte) */
function PlanContentView({ plan }: { plan: PlanVariant["plan"] }) {
  const t = useT();
  const sections = [
    ["steps", plan.steps],
    ["files", plan.files],
    ["tests", plan.tests],
    ["risks", plan.risks],
  ] as const;
  return (
    <div className="space-y-2" data-testid="plan-variant-content">
      <p className="break-words text-sm">{plan.summary}</p>
      {sections.map(([key, items]) =>
        items.length === 0 ? null : (
          <div key={key} className="min-w-0">
            <h5 className="text-xs font-medium text-muted-foreground">{t(`ga.plan.${key}`)}</h5>
            <ul className="list-disc space-y-0.5 pl-5 text-xs">
              {items.map((item, i) => (
                <li key={i} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ),
      )}
    </div>
  );
}

/** Varianten nebeneinander: je Spalte Kopf, Zeilen-Diff gegen die Basisvariante und Bewertungen der Prüfer. `variants` sind nach Rang sortiert. */
export function PlanVariantsCompare({ variants, review }: { variants: PlanVariant[]; review: PlanReviewView }) {
  const t = useT();
  const [baseNumber, setBaseNumber] = useState<number | undefined>(undefined);
  const base = baseVariant(variants, baseNumber);
  if (!base) return null;
  return (
    <div className="space-y-2" data-testid="plan-variants-compare">
      <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {t("ga.planVariants.compareBase")}
        <select className="rounded-md border bg-background px-2 py-1 text-sm" value={base.variant} onChange={(e) => setBaseNumber(Number(e.target.value))} data-testid="plan-variants-base">
          {variants.map((v) => (
            <option key={v.planId} value={v.variant}>
              {t("ga.planVariants.variant", { number: v.number })}
            </option>
          ))}
        </select>
      </label>
      <div className="overflow-x-auto">
        <div className="flex gap-3 pb-2">
          {variants.map((v) => (
            <section key={v.planId} className="w-80 shrink-0 space-y-2 rounded-md border p-3" data-testid="plan-variant-column" data-variant={v.variant} data-base={v === base}>
              <VariantHead variant={v} review={review} />
              {v === base ? (
                <>
                  <p className="text-xs text-muted-foreground">{t("ga.planVariants.compareIsBase")}</p>
                  <PlanContentView plan={v.plan} />
                </>
              ) : (
                <PlanDiffView before={base.plan} after={v.plan} />
              )}
              <VariantCritics variant={v} review={review} />
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
