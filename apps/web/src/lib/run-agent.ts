import type { TFunction } from "@/i18n/translate";

/**
 * Modell und Aufwand eines Laufs für Laufkarte und Live-Log, z. B. „Modell: opus · Aufwand: high“. Fehlt eine Angabe, steht dort
 * „Standard des Agents“. Ohne beide Angaben (ältere Läufe, nichts eingestellt) gibt es keinen Text.
 */
export function agentLabel(run: { model?: string | undefined; effort?: string | undefined }, t: TFunction): string | undefined {
  if (run.model === undefined && run.effort === undefined) return undefined;
  const fallback = t("ga.liveLog.agentDefault");
  return t("ga.liveLog.agent", { model: run.model ?? fallback, effort: run.effort ?? fallback });
}
