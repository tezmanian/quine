import type { I18nCtx } from "@/i18n/ctx";
import type { TFunction } from "@/i18n/translate";
import type { NeedsYouEntry } from "./board-filter";
import type { WorkerSettingsReport } from "./types";

/** Bekannte Orte (Labels des Workers); alles andere zeigt die UI als „Speicher“, nie den Wert des Workers. */
const LABELS = ["docker", "data"] as const;
const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Bytes lesbar (1024er-Schritte), z. B. „12,5 GB“. */
export function formatBytes(format: I18nCtx["format"], bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${format.number(value, unit === 0 ? 0 : 1)} ${UNITS[unit]}`;
}

export interface WorkerDiskInfo {
  /** Der Worker hat Platz gemeldet (ältere Worker nie) */
  known: boolean;
  /** Der Worker nimmt wegen zu wenig Platz keine Jobs an */
  lowSpace: boolean;
  /** Eine Zeile je Ort */
  lines: string[];
  warning: string | undefined;
  cleanup: string | undefined;
}

/** Anzeige zum Platz eines Workers. */
export function workerDiskInfo({ t, format }: I18nCtx, w: Pick<WorkerSettingsReport, "disk" | "sandboxCleanup">): WorkerDiskInfo {
  const disk = w.disk;
  const lowSpace = disk !== undefined && !disk.accepting;
  const lines = (disk?.entries ?? []).map((e) =>
    t("disk.entry", {
      label: t(`disk.label.${LABELS.includes(e.label as (typeof LABELS)[number]) ? e.label : "other"}`),
      free: formatBytes(format, e.freeBytes),
      total: formatBytes(format, e.totalBytes),
      percent: format.number(e.freePercent, 1),
    }),
  );
  const c = w.sandboxCleanup;
  const last = c?.lastSweepAt ? new Date(c.lastSweepAt) : undefined;
  const cleanup = c && (c.removedTotal > 0 || c.failedTotal > 0 || last)
    ? [t("disk.cleanup", { removed: c.removedTotal, failed: c.failedTotal }), last && !Number.isNaN(last.getTime()) ? t("disk.cleanupLast", { at: format.dateTime(last) }) : undefined].filter(Boolean).join(", ")
    : undefined;
  return { known: disk !== undefined, lowSpace, lines, warning: lowSpace ? t("disk.stopped") : undefined, cleanup };
}

/** Einträge für „Braucht dich“: je erreichbarem Worker, der wegen zu wenig Platz keine Jobs annimmt. */
export function diskNeedsYou(t: TFunction, workers: readonly Pick<WorkerSettingsReport, "workerId" | "reachable" | "disk">[]): NeedsYouEntry[] {
  return workers.filter((w) => w.reachable && w.disk !== undefined && !w.disk.accepting).map((w) => ({ key: "disk", text: t("disk.needsYou", { worker: w.workerId }), href: "/workers" }));
}
