import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getT } from "@/i18n/server";
import type { ReviewStatsOverview } from "@/lib/types";

/**
 * „Trefferquote der Reviews“ auf der Projektseite (Entscheidung 0033/0036): Kennzahlen je Woche und je Reviewer-Agent.
 * „Übernommen“ ist der Ausgang des Reviews und bei Hinweisen nur eine Näherung (steht im Text). `stats` = `undefined` (Server nicht
 * erreichbar oder älter als dieser Baustein): nichts anzeigen. Namen sind fremder Text und werden nur als Text ausgegeben.
 */
export async function ReviewStatsCard({ stats }: { stats: ReviewStatsOverview | undefined }) {
  if (stats === undefined) return null;
  const { t } = await getT();
  const empty = stats.weeks.every((w) => w.reviews === 0) && stats.agents.length === 0;
  const percent = (rate: number | undefined): string => (rate === undefined ? t("reviewStats.noHitRate") : `${Math.round(rate * 100)} %`);
  const head = (key: string, right = true) => <th className={`py-1 pr-3 font-medium ${right ? "text-right" : ""}`}>{t(key)}</th>;
  return (
    <Card id="trefferquote" data-testid="review-stats">
      <CardHeader>
        <CardTitle>{t("reviewStats.title")}</CardTitle>
        <CardDescription>{t("reviewStats.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {empty ? (
          <p className="text-sm text-muted-foreground" data-testid="review-stats-empty">
            {t("reviewStats.none")}
          </p>
        ) : (
          <>
            <table className="w-full text-sm" data-testid="review-stats-weeks">
              <caption className="pb-1 text-left font-medium">{t("reviewStats.byWeek")}</caption>
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  {head("reviewStats.week", false)}
                  {head("reviewStats.reviews")}
                  {head("reviewStats.important")}
                  {head("reviewStats.minor")}
                  {head("reviewStats.adopted")}
                  {head("reviewStats.ignored")}
                  {head("reviewStats.missed")}
                </tr>
              </thead>
              <tbody>
                {stats.weeks.map((w) => (
                  <tr key={w.week} className="border-b last:border-0" data-testid="review-stats-week">
                    <td className="py-1 pr-3 font-mono">{w.week}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{w.reviews}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{w.findings.important}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{w.findings.minor}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{w.adopted}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{w.ignored}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{w.missed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <table className="w-full text-sm" data-testid="review-stats-agents">
              <caption className="pb-1 text-left font-medium">{t("reviewStats.byAgent")}</caption>
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  {head("reviewStats.agent", false)}
                  {head("reviewStats.reviews")}
                  {head("reviewStats.important")}
                  {head("reviewStats.minor")}
                  {head("reviewStats.adopted")}
                  {head("reviewStats.missed")}
                  {head("reviewStats.hitRate")}
                </tr>
              </thead>
              <tbody>
                {stats.agents.map((a) => (
                  <tr key={a.agentId} className="border-b last:border-0" data-testid="review-stats-agent">
                    <td className="py-1 pr-3">{a.name}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{a.reviews}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{a.findings.important}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{a.findings.minor}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{a.adopted}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{a.missed}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">{percent(a.hitRate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        <p className="text-xs text-muted-foreground">{t("reviewStats.disclaimer")}</p>
      </CardContent>
    </Card>
  );
}
