import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getT } from "@/i18n/server";
import { getProjectQuality } from "@/lib/api";
import { changeText, lightOf, sortChecks, sparkPoints, type Light } from "@/lib/quality";
import type { QualityView } from "@/lib/types";

const DOT: Record<Light, string> = { green: "bg-emerald-500", yellow: "bg-amber-400", red: "bg-red-600", grey: "bg-gray-300" };

/**
 * Qualitäts-Scorecard auf der Aufgabenseite: Ampel je Prüfung mit „alt → neu“ und der Stufe als Chip. Ohne Ergebnis
 * (Scorecard aus, noch nicht gemessen, älterer Server) erscheint nichts.
 */
export async function QualityScorecard({ quality }: { quality: QualityView | undefined }) {
  if (!quality || quality.checks.length === 0) return null;
  const { t, locale } = await getT();
  const known = (id: string): boolean => ["coverage", "lint", "bundle", "audit", "docs"].includes(id);
  return (
    <section className="space-y-2 rounded-md border px-3 py-2 text-sm" data-testid="quality-scorecard" aria-label={t("quality.title")}>
      <h3 className="font-semibold">
        {t("quality.title")}{" "}
        <span className="font-normal text-muted-foreground" data-testid="quality-health">
          {quality.health === undefined ? t("quality.noHealth") : t("quality.health", { value: quality.health })}
        </span>
      </h3>
      <p className="text-xs text-muted-foreground">
        {t("quality.description")} {t("quality.head", { sha: quality.head.slice(0, 12) })}
      </p>
      <ul className="space-y-1">
        {sortChecks(quality.checks).map((c) => {
          const light = lightOf(c);
          const change = changeText(c, locale);
          return (
            <li key={c.id} className="flex flex-wrap items-center gap-2" data-testid={`quality-check-${c.id}`} data-light={light}>
              <span className={`inline-block h-3 w-3 rounded-full ${DOT[light]}`} role="img" aria-label={t(`quality.status.${light}`)} />
              <span className="font-medium">{known(c.id) ? t(`quality.check.${c.id}`) : c.id}</span>
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs" data-testid={`quality-level-${c.id}`}>
                {["info", "warn", "block"].includes(c.level) ? t(`quality.level.${c.level}`) : c.level}
              </span>
              {change !== undefined && <span data-testid={`quality-change-${c.id}`}>{change}</span>}
              {c.detail !== undefined && c.status !== "green" && <span className="text-xs text-muted-foreground">{c.detail}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Gesundheitswert auf der Projektseite: aktueller Wert und Mini-Verlauf der letzten 30 Tage (SVG ohne neue Abhängigkeit). Aus: nichts. */
export async function ProjectQualityHistory({ projectId }: { projectId: string }) {
  const { t } = await getT();
  const history = await getProjectQuality(projectId).catch(() => undefined);
  // Älterer Server (ohne Route) oder Fehler: nichts anzeigen; die Scorecard ist ein Zusatz
  if (history === undefined || !history.enabled) return null;
  const W = 240;
  const H = 48;
  return (
    <Card id="qualitaet" data-testid="project-quality">
      <CardHeader>
        <CardTitle>{t("quality.history.title")}</CardTitle>
        <CardDescription>{t("quality.history.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {history.days.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="quality-history-empty">
            {t("quality.history.empty")}
          </p>
        ) : (
          <>
            <p className="text-2xl font-semibold" data-testid="quality-current">
              {t("quality.history.current", { value: history.current ?? history.days[history.days.length - 1]?.health ?? 0 })}
            </p>
            <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={t("quality.history.chart")} data-testid="quality-sparkline">
              <polyline fill="none" stroke="currentColor" strokeWidth="2" points={sparkPoints(history.days, W, H)} />
            </svg>
          </>
        )}
      </CardContent>
    </Card>
  );
}
