import { Badge } from "@/components/ui/badge";
import { findingPlace, reviewHeadline, SEVERITY_LABELS, sortFindings } from "@/lib/review";
import type { RunReview as RunReviewData } from "@/lib/types";

/** Ergebnis des Review-Agenten bei einem Lauf der Phase `review` (Entscheidung 0022, Baustein C). Nur Text, nichts wird als HTML gedeutet. */
export function RunReview({ review }: { review: RunReviewData }) {
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm" data-testid="run-review">
      <p className="font-medium">
        Review des Agenten <span className="font-normal text-muted-foreground">(Commit {review.commit.slice(0, 12)})</span>: {reviewHeadline(review)}
      </p>
      {review.findings.length > 0 && (
        <ul className="space-y-1" data-testid="review-findings">
          {sortFindings(review.findings).map((f, i) => (
            <li key={i} className="flex gap-2">
              <Badge variant={f.severity === "important" ? "destructive" : "outline"}>{SEVERITY_LABELS[f.severity]}</Badge>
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
