import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getT } from "@/i18n/server";
import type { LearningOverview } from "@/lib/types";

/**
 * „Wirkung der Regeln“ auf der Projektseite (Entscheidung 0033, Baustein B): je aktiver Regel die Treffer derselben Art vor und nach „seit“.
 * Die Zahlen sind ein Hinweis (die Zuordnung stammt vom Modell). Nur mit `learning.mode` ≠ `off`; `overview` = `undefined` (Server nicht
 * erreichbar oder älter als dieser Baustein): nichts anzeigen.
 */
export async function LearningImpactCard({ overview }: { overview: LearningOverview | undefined }) {
  if (overview === undefined || overview.mode === "off") return null;
  const { t, format } = await getT();
  const noteOf = (r: LearningOverview["rules"][number]): string => {
    if (r.removeSuggested) return t("learningImpact.noteRemove");
    if (r.hits.after > 0) return t("learningImpact.noteWorks", { date: r.hits.lastAt === undefined ? "–" : format.dateTime(r.hits.lastAt) });
    if (r.ageDays >= overview.removeAfterDays) return t("learningImpact.noteNoEffect", { days: r.ageDays });
    return t("learningImpact.noteNoHits");
  };
  return (
    <Card id="projektwissen" data-testid="learning-impact">
      <CardHeader>
        <CardTitle>{t("learningImpact.title")}</CardTitle>
        <CardDescription>{t("learningImpact.description", { days: overview.removeAfterDays })}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {overview.rules.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="learning-impact-empty">
            {t("learningImpact.none")}
          </p>
        ) : (
          <table className="w-full text-sm" data-testid="learning-impact-table">
            <thead>
              <tr className="border-b text-left text-muted-foreground">
                <th className="py-1 pr-3 font-medium">{t("learningImpact.rule")}</th>
                <th className="py-1 pr-3 font-medium">{t("learningImpact.since")}</th>
                <th className="py-1 pr-3 text-right font-medium">{t("learningImpact.before")}</th>
                <th className="py-1 pr-3 text-right font-medium">{t("learningImpact.after")}</th>
                <th className="py-1 font-medium">{t("learningImpact.note")}</th>
              </tr>
            </thead>
            <tbody>
              {overview.rules.map((r) => (
                <tr key={r.id} className="border-b last:border-0" data-testid="learning-impact-row">
                  <td className="py-1 pr-3 font-mono">{r.id}</td>
                  <td className="py-1 pr-3">{r.since}</td>
                  <td className="py-1 pr-3 text-right tabular-nums">{r.hits.before}</td>
                  <td className="py-1 pr-3 text-right tabular-nums">{r.hits.after}</td>
                  <td className="py-1">{noteOf(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {overview.pullRequest ? (
          <p className="text-sm" data-testid="learning-impact-pr">
            <a className="underline" href={overview.pullRequest.url} rel="noreferrer noopener">
              {t("learningImpact.openPr", { number: overview.pullRequest.number })}
            </a>
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">{t("learningImpact.disclaimer")}</p>
      </CardContent>
    </Card>
  );
}
