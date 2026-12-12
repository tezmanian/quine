import type { TFunction } from "@/i18n/translate";
import type { SettingSource } from "./types";

/** Grenzen der Kapazität eines Workers (wie `MAX_CONCURRENCY` des Servers; der Server liefert sie in `workerConcurrency`) */
export const CONCURRENCY_MIN = 1;
export const CONCURRENCY_MAX = 8;
/** Zufällige Kennung eines Workers ohne `QUINE_WORKER_ID` (`worker-` und 8 Hex-Zeichen): ein UI-Wert gilt nur bis zum Neustart */
export const RANDOM_WORKER_ID = /^worker-[0-9a-f]{8}$/;

export type ConcurrencySource = "ui" | SettingSource;

export interface WorkerConcurrency {
  /** In der UI für diesen Worker gesetzter Wert (`null` = nicht gesetzt) */
  ui: number | null;
  /** Wirksamer Wert: UI-Wert dieses Workers, sonst Umgebung/Datei, sonst Standard 1 */
  effective: number;
  source: ConcurrencySource;
}

/** Was der Server zu einem Worker meldet (`concurrencyUi` fehlt bei Servern ohne Wert je Worker). */
interface ReportLike {
  concurrencyUi?: number | null;
  effective?: { "worker.concurrency"?: { value: number; source: SettingSource } };
}

/** Wirksame Kapazität eines Workers mit Quelle. Vorrang: UI dieses Workers > Umgebung/Datei (Meldung des Workers) > Standard 1. */
export function workerConcurrency(report: ReportLike): WorkerConcurrency {
  const ui = report.concurrencyUi ?? null;
  const own = report.effective?.["worker.concurrency"];
  if (ui !== null) return { ui, effective: Math.min(CONCURRENCY_MAX, ui), source: "ui" };
  return { ui: null, effective: own?.value ?? 1, source: own?.source ?? "default" };
}

export const concurrencySourceLabel = (source: ConcurrencySource, t: TFunction): string => t(`workers.concurrency.source.${source}`);

/** Prüft die Eingabe „Gleichzeitige Jobs“ (leer = zurücksetzen, `value: null`); Meldungen wie bei den übrigen Einstellungen. */
export function parseConcurrencyInput(raw: string, t: TFunction, min = CONCURRENCY_MIN, max = CONCURRENCY_MAX): { ok: true; value: number | null } | { ok: false; error: string } {
  const label = t("workers.concurrency.label");
  const text = raw.trim();
  if (text === "") return { ok: true, value: null };
  if (!/^\d+(\.\d+)?$/.test(text)) return { ok: false, error: t("settings.error.number", { label }) };
  const n = Number(text);
  if (!Number.isInteger(n)) return { ok: false, error: t("settings.error.integer", { label }) };
  if (n < min) return { ok: false, error: t("settings.error.min", { label, min }) };
  if (n > max) return { ok: false, error: t("settings.error.max", { label, max }) };
  return { ok: true, value: n };
}
