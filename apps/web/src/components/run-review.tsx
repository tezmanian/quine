import { Badge } from "@/components/ui/badge";
import { getT } from "@/i18n/server";
import { findingPlace, reviewHeadline, scopeLabel, severityLabel, sortFindings } from "@/lib/review";
import type { RunReview as RunReviewData } from "@/lib/types";

/** Ergebnis des Review-Agenten bei einem Lauf der Phase `review` (Entscheidung 0022, Baustein C). Nur Text, nichts wird als HTML gedeutet. */
export async function RunReview({ review }: { review: RunReviewData }) {
  const { t } = await getT();
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm" data-testid="run-review">
      <p className="font-medium">
        {t("review.title")} <span className="font-normal text-muted-foreground">{t("review.commit", { commit: review.commit.slice(0, 12) })}</span>: {reviewHeadline(t, review)}
      </p>
      {review.findings.length > 0 && (
        <ul className="space-y-1" data-testid="review-findings">
          {sortFindings(review.findings).map((f, i) => (
            <li key={i} className="flex gap-2">
              <Badge variant={f.severity === "important" ? "destructive" : "outline"}>{severityLabel(f.severity, t)}</Badge>
              {f.scope !== undefined && (
                <Badge variant="secondary" data-testid="finding-scope">
                  {scopeLabel(f.scope, t)}
                </Badge>
              )}
              <span className="break-words">
                {findingPlace(f) !== "" && <code>{findingPlace(f)}</code>} {f.reason}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
