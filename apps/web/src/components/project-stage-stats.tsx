import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getT } from "@/i18n/server";
import { getProjectStageStats } from "@/lib/api";
import { stageRows } from "@/lib/stage-stats";

const WINDOWS = [7, 30] as const;

/** „Statistik je Stufe“ auf der Projektseite: Anzahl, Erfolgsquote, Median/90-%-Dauer und Kosten der letzten 7 und 30 Tage; Ausreißer mit Hinweistext markiert */
export async function ProjectStageStats({ projectId }: { projectId: string }) {
  const { t, locale } = await getT();
  const results = await Promise.all(WINDOWS.map((days) => getProjectStageStats(projectId, days).catch(() => undefined)));
  const th = "py-1 pr-3 font-medium";
  const dash = t("stageStats.none");
  return (
    <Card id="stufen-statistik" data-testid="project-stage-stats">
      <CardHeader>
        <CardTitle>{t("stageStats.title")}</CardTitle>
        <CardDescription>{t("stageStats.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {WINDOWS.map((days, i) => {
          const stats = results[i];
          return (
            <div key={days} className="space-y-1">
              <h3 className="text-sm font-semibold">{t("stageStats.window", { days })}</h3>
              {stats === undefined ? (
                <p role="alert" className="text-sm text-red-700" data-testid={`stage-stats-error-${days}`}>
                  {t("stageStats.loadError")}
                </p>
              ) : stats.stages.every((s) => s.count === 0) ? (
                <p className="text-sm text-muted-foreground" data-testid={`stage-stats-empty-${days}`}>
                  {t("stageStats.empty")}
                </p>
              ) : (
                <table className="w-full text-sm" data-testid={`stage-stats-${days}`}>
                  <thead>
                    <tr className="border-b text-left text-muted-foreground">
                      <th className={th}>{t("stageStats.stage")}</th>
                      <th className={`${th} text-right`}>{t("stageStats.count")}</th>
                      <th className={`${th} text-right`}>{t("stageStats.successRate")}</th>
                      <th className={`${th} text-right`}>{t("stageStats.median")}</th>
                      <th className={`${th} text-right`}>{t("stageStats.p90")}</th>
                      <th className="py-1 text-right font-medium">{t("stageStats.cost")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stageRows(stats.stages, locale).map((r) => (
                      <tr key={r.stage} className={`border-b last:border-0 ${r.flagged ? "bg-amber-50" : ""}`} data-testid={`stage-stats-row-${days}-${r.stage}`} data-flagged={r.flagged ? "true" : undefined}>
                        <td className="py-1 pr-3">
                          {t(`usage.stages.${r.stage}`)}
                          {r.flags.lowSuccess && (
                            <span className="ml-2 text-xs font-medium text-amber-800" data-testid={`stage-stats-flag-low-${days}-${r.stage}`}>
                              ⚠ {t("stageStats.flagLowSuccess")}
                            </span>
                          )}
                          {r.flags.slow && (
                            <span className="ml-2 text-xs font-medium text-amber-800" data-testid={`stage-stats-flag-slow-${days}-${r.stage}`}>
                              ⚠ {t("stageStats.flagSlow")}
                            </span>
                          )}
                        </td>
                        <td className="py-1 pr-3 text-right">{r.count}</td>
                        <td className="py-1 pr-3 text-right">{r.successRate ?? dash}</td>
                        <td className="py-1 pr-3 text-right">{r.median ?? dash}</td>
                        <td className="py-1 pr-3 text-right">{r.p90 ?? dash}</td>
                        <td className="py-1 text-right">{r.cost === undefined ? dash : `${r.cost}${r.incomplete ? ` (${t("stageStats.incomplete")})` : ""}`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          );
        })}
        <p className="text-xs text-muted-foreground">{t("stageStats.note")}</p>
      </CardContent>
    </Card>
  );
}
