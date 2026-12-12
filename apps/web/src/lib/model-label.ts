import type { TFunction } from "@/i18n/translate";

/**
 * Anzeige des Modells eines Agenten: ein gesetztes Modell unverändert; leer ⇒ „Standard der CLI“, mit „zuletzt: <Modell>“, wenn
 * die Läufe der letzten 30 Tage ein Modell gemeldet haben.
 */
export function modelLabel(agent: { model?: string | undefined; lastModel?: string | undefined }, t: TFunction): string {
  if (agent.model) return agent.model;
  return agent.lastModel ? t("agents.modelDefaultLast", { model: agent.lastModel }) : t("agents.modelCliDefault");
}

/** Genutzte Modelle eines Laufs, kommagetrennt; ohne Angabe `undefined` */
export function runModelsLabel(models: readonly string[] | undefined): string | undefined {
  return models !== undefined && models.length > 0 ? models.join(", ") : undefined;
}
