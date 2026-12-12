import type { I18nCtx } from "@/i18n/ctx";
import type { SystemPauseView } from "./types";

export interface PauseBanner {
  /** „Pausiert von {name} seit {zeit}“ */
  text: string;
  reason: string | undefined;
  /** Zeigt der Banner den Knopf „Fortsetzen“ (nur mit dem Recht `pauseSystem`)? */
  canResume: boolean;
}

/** Daten des Banners; `undefined`, wenn nicht pausiert oder der Stand unbekannt ist (Lesefehler = kein Banner). */
export function pauseBanner({ t, format }: I18nCtx, pause: SystemPauseView | undefined, canResume: boolean): PauseBanner | undefined {
  if (!pause?.paused) return undefined;
  const at = pause.at !== undefined && !Number.isNaN(Date.parse(pause.at)) ? format.dateTime(pause.at) : t("common.none");
  return {
    text: t("systemPause.banner", { name: pause.by && pause.by !== "" ? pause.by : t("common.none"), time: at }),
    reason: pause.reason ? t("systemPause.reason", { reason: pause.reason }) : undefined,
    canResume,
  };
}
