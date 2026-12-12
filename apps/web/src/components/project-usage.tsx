import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getT } from "@/i18n/server";
import { getProjectUsage } from "@/lib/api";
import { agentUsageRows, formatTokens, formatUsd, roleUsageRows, type UsageRow } from "@/lib/usage";

const DAY_MS = 86_400_000;
const day = (d: Date): string => d.toISOString().slice(0, 10);

/** „Kosten“ auf der Projektseite (Entscheidung 0035, Baustein B): letzte 30 Tage nach Tag, Stufe und Modell sowie die teuersten Aufgaben. API-Preis (Schätzung). */
export async function ProjectUsage({ projectId }: { projectId: string }) {
  const { t, locale } = await getT();
  const now = new Date();
  const usage = await getProjectUsage(projectId, { from: day(new Date(now.getTime() - 29 * DAY_MS)), to: day(now) }).catch(() => undefined);
  const cost = (v: number, incomplete = false) => `${formatUsd(v, locale) ?? ""}${incomplete ? ` (${t("usage.incomplete")})` : ""}`;
  const th = "py-1 pr-3 font-medium";
  const head = (first: string, withRuns = true) => (
    <thead>
      <tr className="border-b text-left text-muted-foreground">
        <th className={th}>{first}</th>
        {withRuns && <th className={`${th} text-right`}>{t("usage.runs")}</th>}
        <th className={`${th} text-right`}>{t("usage.tokens")}</th>
        <th className="py-1 text-right font-medium">{t("usage.apiPrice")}</th>
      </tr>
    </thead>
  );
  const attributed = (rows: UsageRow[], testId: string, first: string, label: (r: UsageRow) => string) => (
    <table className="w-full text-sm" data-testid={testId}>
      {head(first)}
      <tbody>
        {rows.map((r) => (
          <tr key={r.key} className="border-b last:border-0">
            <td className="py-1 pr-3">
              {label(r)}
              {r.overridden !== undefined && (
                <span className="ml-2 text-xs text-muted-foreground" title={t("usage.overriddenHint")} data-testid={`usage-overridden-${r.key}`}>
                  {t("usage.overridden", { count: r.overridden })}
                </span>
              )}
            </td>
            <td className="py-1 pr-3 text-right">{r.runs}</td>
            <td className="py-1 pr-3 text-right">{r.tokens}</td>
            <td className="py-1 text-right">{r.cost === undefined ? "–" : `${r.cost}${r.incomplete ? ` (${t("usage.incomplete")})` : ""}`}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  const roleRows = usage === undefined ? [] : roleUsageRows(usage, locale);
  const agentRows = usage === undefined ? [] : agentUsageRows(usage, locale);
  const anyOverridden = [...roleRows, ...agentRows].some((r) => r.overridden !== undefined);
  return (
    <Card id="kosten" data-testid="project-usage">
      <CardHeader>
        <CardTitle>{t("usage.title")}</CardTitle>
        <CardDescription>{t("usage.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {usage === undefined ? (
          <p role="alert" className="text-sm text-red-700" data-testid="usage-error">
            {t("usage.loadError")}
          </p>
        ) : usage.total.runs === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="usage-empty">
            {t("usage.none")}
          </p>
        ) : (
          <>
            <p className="text-sm font-medium" data-testid="usage-total">
              {cost(usage.total.costUsd, usage.total.incomplete)} · {formatTokens(usage.total.tokens, locale)} {t("usage.tokens")} · {t("usage.runsCount", { count: usage.total.runs })}
            </p>
            <h3 className="text-sm font-semibold">{t("usage.byDay")}</h3>
            <table className="w-full text-sm" data-testid="usage-by-day">
              {head(t("usage.day"))}
              <tbody>
                {[...usage.byDay].reverse().map((d) => (
                  <tr key={d.day} className="border-b last:border-0">
                    <td className="py-1 pr-3">{d.day}</td>
                    <td className="py-1 pr-3 text-right">{d.runs}</td>
                    <td className="py-1 pr-3 text-right">{formatTokens(d.tokens, locale)}</td>
                    <td className="py-1 text-right">{cost(d.costUsd, d.incomplete)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <h3 className="text-sm font-semibold">{t("usage.byStage")}</h3>
            <table className="w-full text-sm" data-testid="usage-by-stage">
              {head(t("usage.stage"))}
              <tbody>
                {usage.byStage.map((s) => (
                  <tr key={s.stage} className="border-b last:border-0">
                    <td className="py-1 pr-3">{t(`usage.stages.${s.stage}`)}</td>
                    <td className="py-1 pr-3 text-right">{s.runs}</td>
                    <td className="py-1 pr-3 text-right">{formatTokens(s.tokens, locale)}</td>
                    <td className="py-1 text-right">{cost(s.costUsd, s.incomplete)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {usage.byModel.length > 0 && (
              <>
                <h3 className="text-sm font-semibold">{t("usage.byModel")}</h3>
                <table className="w-full text-sm" data-testid="usage-by-model">
                  {head(t("usage.model"), false)}
                  <tbody>
                    {usage.byModel.map((m) => (
                      <tr key={m.model} className="border-b last:border-0">
                        <td className="py-1 pr-3 font-mono">{m.model}</td>
                        <td className="py-1 pr-3 text-right">{formatTokens(m.tokens, locale)}</td>
                        <td className="py-1 text-right">{cost(m.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            {roleRows.length > 0 && (
              <>
                <h3 className="text-sm font-semibold">{t("usage.byRole")}</h3>
                {attributed(roleRows, "usage-by-role", t("usage.role"), (r) => r.role)}
              </>
            )}
            {agentRows.length > 0 && (
              <>
                <h3 className="text-sm font-semibold">{t("usage.byAgent")}</h3>
                {attributed(agentRows, "usage-by-agent", t("usage.agent"), (r) => `${r.agentId ?? ""} (${r.role})`)}
              </>
            )}
            {anyOverridden && (
              <p className="text-xs text-muted-foreground" data-testid="usage-overridden-note">
                {t("usage.overriddenNote")}
              </p>
            )}
            {usage.unassigned && usage.unassigned.runs > 0 && (
              <p className="text-xs text-muted-foreground" data-testid="usage-unassigned">
                {t("usage.unassigned", { count: usage.unassigned.runs })}
              </p>
            )}
            {usage.topTasks.length > 0 && (
              <>
                <h3 className="text-sm font-semibold">{t("usage.topTasks")}</h3>
                <table className="w-full text-sm" data-testid="usage-top-tasks">
                  {head(t("usage.task"))}
                  <tbody>
                    {usage.topTasks.map((x) => (
                      <tr key={x.taskId} className="border-b last:border-0">
                        <td className="py-1 pr-3">{x.title === null ? t("usage.deletedTask") : <a href={`/tasks/${encodeURIComponent(x.taskId)}`} className="underline">{x.title}</a>}</td>
                        <td className="py-1 pr-3 text-right">{x.runs}</td>
                        <td className="py-1 pr-3 text-right">{formatTokens(x.tokens, locale)}</td>
                        <td className="py-1 text-right">{cost(x.costUsd, x.incomplete)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
