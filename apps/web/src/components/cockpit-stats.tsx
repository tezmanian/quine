import Link from "next/link";
import { getT } from "@/i18n/server";
import { apiCostText, isShrinking, workerLoad } from "@/lib/cockpit";
import type { CockpitView } from "@/lib/types";

/** Kennzahlen heute (gemergt, fehlgeschlagen, API-Preis) und Auslastung der Worker. */
export async function CockpitStats({ view }: { view: CockpitView }) {
  const { t, locale } = await getT();
  const { today, workers } = view;
  const load = workerLoad(workers);
  const tile = (testId: string, label: string, value: string, hint?: string) => (
    <div key={testId} className="rounded-lg border bg-card p-3 text-card-foreground shadow-sm" data-testid={testId}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold" title={hint}>
        {value}
      </div>
    </div>
  );
  return (
    <section aria-label={t("cockpit.stats.title")} className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="cockpit-stats">
      {tile("stat-merged", t("cockpit.stats.merged"), String(today.merged))}
      {tile("stat-failed", t("cockpit.stats.failed"), String(today.failed))}
      {tile("stat-cost", t("cockpit.stats.cost"), apiCostText(today.apiCost, locale), today.apiCost.incomplete ? t("cockpit.stats.costIncomplete") : t("cockpit.stats.costHint"))}
      <div className="rounded-lg border bg-card p-3 text-card-foreground shadow-sm" data-testid="stat-workers">
        <div className="text-xs text-muted-foreground">{t("cockpit.stats.workers")}</div>
        {workers.total === 0 ? (
          <div className="mt-1 text-sm text-muted-foreground">{t("cockpit.stats.workersNone")}</div>
        ) : (
          <>
            <div className="mt-1 text-2xl font-semibold">{t(isShrinking(workers.busy, workers.slots) ? "cockpit.stats.workersBusyShrinking" : "cockpit.stats.workersBusy", { busy: workers.busy, slots: workers.slots })}</div>
            <div className="mt-2 h-1.5 overflow-hidden rounded bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={load} aria-label={t("cockpit.stats.workers")}>
              <div className="h-full bg-blue-600" style={{ width: `${load}%` }} />
            </div>
            {workers.reachable < workers.total && <div className="mt-1 text-xs text-amber-700">{t("cockpit.stats.workersOffline", { count: workers.total - workers.reachable })}</div>}
          </>
        )}
        <Link href="/queue" className="mt-1 inline-block text-xs underline text-muted-foreground">
          {t("cockpit.stats.toQueue")}
        </Link>
      </div>
    </section>
  );
}
