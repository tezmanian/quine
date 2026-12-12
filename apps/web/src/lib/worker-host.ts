import type { I18nCtx } from "@/i18n/ctx";
import { formatBytes } from "./worker-disk";
import type { WorkerSettingsReport } from "./types";

/** Unter diesem Anteil freier Platte warnt die Seite Worker (fest; unabhängig von `QUINE_MIN_FREE_PERCENT` des Workers) */
export const DISK_WARN_PERCENT = 10;

const LABELS = ["docker", "data"] as const;

export interface WorkerHostInfo {
  /** Der Worker hat Werte gemeldet (ältere Worker nie) */
  known: boolean;
  /** Eine Zeile je bekanntem Wert (CPU, RAM, Container) */
  lines: string[];
  /** Orte mit weniger als `DISK_WARN_PERCENT` freiem Platz (Namen, nie Pfade) */
  lowDisk: string[];
  /** Warntext bei knapper Platte, sonst `undefined` */
  warning: string | undefined;
}

/** Orte (Labels) mit weniger als 10 % freier Platte; genau 10 % warnt nicht, unbekannte Werte auch nicht. */
export function lowDiskLabels(disk: WorkerSettingsReport["disk"]): string[] {
  return (disk?.entries ?? []).filter((e) => Number.isFinite(e.freePercent) && e.freePercent < DISK_WARN_PERCENT).map((e) => e.label);
}

/** CPU, RAM und Container eines Workers als Zeilen, dazu die Warnung bei knapper Platte. */
export function workerHostInfo({ t, format }: I18nCtx, w: Pick<WorkerSettingsReport, "host" | "disk">): WorkerHostInfo {
  const h = w.host;
  const lines: string[] = [];
  if (h?.cpuPercent !== undefined) lines.push(t("hostLoad.cpu", { percent: format.number(h.cpuPercent, 1) }));
  if (h?.memTotalBytes !== undefined && h.memFreeBytes !== undefined && h.memTotalBytes > 0) {
    lines.push(t("hostLoad.ram", { free: formatBytes(format, h.memFreeBytes), total: formatBytes(format, h.memTotalBytes), percent: format.number((h.memFreeBytes / h.memTotalBytes) * 100, 1) }));
  }
  if (h?.containers !== undefined) lines.push(t("hostLoad.containers", { count: h.containers }));
  const low = lowDiskLabels(w.disk);
  const places = low.map((label) => t(`disk.label.${LABELS.includes(label as (typeof LABELS)[number]) ? label : "other"}`));
  return {
    known: lines.length > 0,
    lines,
    lowDisk: low,
    warning: low.length > 0 ? t("hostLoad.diskWarning", { limit: DISK_WARN_PERCENT, places: places.join(", ") }) : undefined,
  };
}
