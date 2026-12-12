"use client";

import { Badge } from "@/components/ui/badge";
import { useT } from "@/i18n/provider";
import { entriesOfVariant } from "@/lib/plan-review";
import type { PlanReviewView, PlanVariant } from "@/lib/types";

/** Kopfzeile einer Variante: Rang, Nummer, Planer, Punkte, bestanden, zur Freigabe */
export function VariantHead({ variant, review }: { variant: PlanVariant; review: PlanReviewView }) {
  const t = useT();
  const planner = variant.focus === "" ? t("ga.planVariants.planner", { name: variant.name }) : t("ga.planVariants.plannerFocus", { name: variant.name, focus: variant.focus });
  return (
    <p className="flex flex-wrap items-center gap-2 text-sm">
      {variant.rank !== undefined && <Badge variant={variant.rank === 1 ? "success" : "secondary"}>{t("ga.planVariants.rank", { rank: variant.rank })}</Badge>}
      <span className="font-medium">{t("ga.planVariants.variant", { number: variant.number })}</span>
      <span className="break-words text-muted-foreground" data-testid="plan-variant-planner">
        {planner}
      </span>
      <span data-testid="plan-variant-score">{variant.score === undefined || review.critics === 0 ? t("ga.planVariants.unrated") : t("ga.planVariants.score", { score: variant.score })}</span>
      {review.critics > 0 && variant.score !== undefined && <Badge variant={variant.passed ? "success" : "warning"}>{t(variant.passed ? "ga.planVariants.passed" : "ga.planVariants.notPassed")}</Badge>}
      {variant.chosen && <Badge variant="default">{t("ga.planVariants.chosen")}</Badge>}
    </p>
  );
}

/** Bewertungen und Befunde der Prüfer zu einer Variante */
export function VariantCritics({ variant, review }: { variant: PlanVariant; review: PlanReviewView }) {
  const t = useT();
  if (review.critics === 0) return null;
  const entries = entriesOfVariant(review, variant.variant);
  return (
    <div className="space-y-1">
      <h5 className="text-xs font-medium text-muted-foreground">{t("ga.planVariants.critics")}</h5>
      {entries.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("ga.planVariants.noReviews")}</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {entries.map((e) => (
            <li key={`${e.round}-${e.critic}`} data-testid="plan-variant-entry">
              <span>{e.focus ? t("ga.planReview.criticFocus", { critic: e.critic, focus: e.focus }) : t("ga.planReview.critic", { critic: e.critic })}</span>{" "}
              <span>{e.score === undefined ? t("ga.planReview.noScore") : t("ga.planReview.score", { score: e.score, threshold: review.threshold })}</span>
              {e.findings.length > 0 && (
                <ul className="list-disc pl-5 text-xs">
                  {e.findings.map((f, i) => (
                    <li key={i} className="break-words">
                      <Badge variant={f.severity === "important" ? "destructive" : "secondary"}>{t(f.severity === "important" ? "ga.planReview.important" : "ga.planReview.minor")}</Badge> {f.file === "" ? "" : `${f.file}${f.line === undefined ? "" : `:${f.line}`}: `}
                      {f.reason}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
