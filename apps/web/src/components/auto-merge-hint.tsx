import { getT } from "@/i18n/server";
import { blockerText, safeLink, type AutoMergeBlocker, type MainRedAlert } from "@/lib/auto-merge";

/**
 * Hinweis auf der Aufgabenseite (Entscheidung 0030): Warum der Pull Request in der Prüfung noch nicht automatisch gemergt wird.
 * Ohne Grund (Auto-Merge aus oder nichts offen) erscheint nichts.
 */
export async function AutoMergeHint({ blocker }: { blocker: AutoMergeBlocker | undefined }) {
  if (!blocker) return null;
  const { t } = await getT();
  return (
    <p className="rounded-md border border-sky-300 bg-sky-50 px-3 py-2 text-sm text-sky-900" role="status" data-testid="auto-merge-hint" data-code={blocker.code}>
      <span className="font-medium">{t("autoMerge.pending")}</span> {blockerText(t, blocker)}
    </p>
  );
}

/** Hinweis auf der Aufgabenseite: Der Pull Request ist veraltet und main wird nachgezogen; Mergen (von Hand und automatisch) wartet auf die grüne CI des neuen Kopfs. */
export async function StaleHint({ stale }: { stale: { state: "updating" | "waiting-ci" | "update-failed" } | undefined }) {
  if (!stale) return null;
  const { t } = await getT();
  return (
    <p className="rounded-md border border-sky-300 bg-sky-50 px-3 py-2 text-sm text-sky-900" role="status" data-testid="stale-hint" data-state={stale.state}>
      <span className="font-medium">{t(`board.stale.${stale.state}`)}</span> {t(`board.staleBody.${stale.state}`)}
    </p>
  );
}

/** Banner am Projekt: main ist nach einem Auto-Merge rot, das Projekt ist pausiert (Entscheidung 0030). */
export async function MainRedBanner({ alert }: { alert: MainRedAlert | undefined }) {
  if (!alert) return null;
  const { t } = await getT();
  return (
    <div className="space-y-1 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900" role="alert" data-testid="main-red-banner">
      <p className="font-medium">{t("autoMerge.mainRedTitle", { number: alert.prNumber })}</p>
      <p>{t("autoMerge.mainRedBody")}</p>
      {alert.rerunNote ? <p data-testid="main-red-rerun-note">{t("autoMerge.mainRedRerunNote", { note: alert.rerunNote })}</p> : null}
      <ul className="list-disc pl-5">
        {alert.runs.map((r, i) => (
          <li key={`${r.name}-${i}`}>{safeLink(r.url) ? <a href={safeLink(r.url)} target="_blank" rel="noreferrer" className="underline">{r.name}</a> : r.name}</li>
        ))}
      </ul>
    </div>
  );
}
