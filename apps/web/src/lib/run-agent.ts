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

/** Abweichung eines Laufs (Wiederholen/Nachbessern mit anderem Agenten, Modell oder Aufwand nur für diesen Lauf), wie der Server sie liefert */
export interface RunOverrideInfo {
  agentId?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  from?: { agentId?: string | undefined; model?: string | undefined; effort?: string | undefined } | undefined;
}

/** Abzeichen „abweichend“ samt Tooltip „Standard: Agent · Modell · Aufwand“; ohne Abweichung `undefined` */
export function overrideBadge(run: { override?: RunOverrideInfo | undefined }, t: TFunction): { label: string; title: string } | undefined {
  const o = run.override;
  if (!o) return undefined;
  const fallback = t("ga.liveLog.agentDefault");
  const from = o.from ?? {};
  const standard = [from.agentId ?? fallback, from.model ?? fallback, from.effort ?? fallback].join(" · ");
  return { label: t("ga.liveLog.overridden"), title: t("ga.liveLog.overriddenFrom", { standard }) };
}
