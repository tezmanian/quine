"use client";

import { Badge } from "@/components/ui/badge";
import { useT } from "@/i18n/provider";
import { entryPassed, reviewsByRound } from "@/lib/plan-review";
import type { PlanReviewEntry, PlanReviewView } from "@/lib/types";

/** Eine Zeile je Befund; alles Fremde (Datei, Begründung) steht als reiner Text, nie als HTML. */
function Finding({ finding }: { finding: PlanReviewEntry["findings"][number] }) {
  const t = useT();
  const where = finding.file === "" ? "" : `${finding.file}${finding.line === undefined ? "" : `:${finding.line}`}: `;
  return (
    <li className="break-words" data-testid="plan-review-finding">
      <Badge variant={finding.severity === "important" ? "destructive" : "secondary"}>{t(finding.severity === "important" ? "ga.planReview.important" : "ga.planReview.minor")}</Badge>{" "}
      <span className="font-mono text-xs">{where}</span>
      {finding.reason}
    </li>
  );
}

function Entry({ entry, threshold }: { entry: PlanReviewEntry; threshold: number }) {
  const t = useT();
  const passed = entryPassed(entry, threshold);
  const name = entry.focus ? t("ga.planReview.criticFocus", { critic: entry.critic, focus: entry.focus }) : t("ga.planReview.critic", { critic: entry.critic });
  return (
    <li className="space-y-1 rounded-md border p-2" data-testid="plan-review-entry">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{name}</span>
        <span data-testid="plan-review-score">{entry.score === undefined ? t("ga.planReview.noScore") : t("ga.planReview.score", { score: entry.score, threshold })}</span>
        <Badge variant={passed ? "success" : "warning"}>{t(passed ? "ga.planReview.passed" : "ga.planReview.failed")}</Badge>
      </p>
      {entry.requiresHuman && <p className="text-xs text-amber-800">{entry.reason ? t("ga.planReview.humanNeeded", { reason: entry.reason }) : t("ga.planReview.humanNeededNoReason")}</p>}
      {entry.notice && <p className="break-words text-xs text-muted-foreground">{entry.notice}</p>}
      {entry.findings.length === 0 ? (
        entry.notice === undefined && <p className="text-xs text-muted-foreground">{t("ga.planReview.noFindings")}</p>
      ) : (
        <ul className="list-disc space-y-0.5 pl-5 text-sm">
          {entry.findings.map((f, i) => (
            <Finding key={i} finding={f} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** Bewertungen der Prüfer zum Plan (Entscheidung 0029, Baustein C): Laufstatus, je Runde und Prüfer Punkte und Befunde, Ausgang der Prüfung. */
export function PlanReviewPanel({ review }: { review: PlanReviewView }) {
  const t = useT();
  const rounds = reviewsByRound(review);
  const next = Math.min(review.round + (review.status === "revising" ? 1 : 0), review.maxRounds);
  return (
    <section className="space-y-2 border-t pt-4" data-testid="plan-review" aria-label={t("ga.planReview.title")}>
      <h3 className="text-sm font-semibold">{t("ga.planReview.title")}</h3>
      {review.status === "reviewing" && (
        <p className="text-xs text-muted-foreground" data-testid="plan-review-status">
          {t("ga.planReview.running", { round: review.round, max: review.maxRounds })}
        </p>
      )}
      {review.status === "revising" && (
        <p className="text-xs text-muted-foreground" data-testid="plan-review-status">
          {t("ga.planReview.revising", { round: next, max: review.maxRounds })}
        </p>
      )}
      {review.status === "done" && review.outcome === "auto-approved" && (
        <p data-testid="plan-review-outcome">
          <Badge variant="success">{t("ga.planReview.autoApproved")}</Badge>
        </p>
      )}
      {review.status === "done" && review.outcome === "accepted" && (
        <p className="text-xs text-muted-foreground" data-testid="plan-review-outcome">
          {t("ga.planReview.accepted")}
        </p>
      )}
      {review.status === "done" && review.outcome === "human" && (
        <p className="text-sm text-amber-800" data-testid="plan-review-outcome">
          {t("ga.planReview.human", { reasons: review.humanReasons.length > 0 ? review.humanReasons.join("; ") : t("ga.planReview.humanDefault") })}
        </p>
      )}
      {rounds.map(({ round, entries }) => (
        <div key={round} className="space-y-1" data-testid={`plan-review-round-${round}`}>
          <h4 className="text-xs font-medium text-muted-foreground">{t("ga.planReview.round", { round })}</h4>
          <ul className="space-y-1">
            {entries.map((e) => (
              <Entry key={`${e.round}-${e.critic}`} entry={e} threshold={review.threshold} />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
