import type { TFunction } from "@/i18n/translate";
import type { WorkerSettingsReport } from "./types";

export interface WorkerUsage {
  /** laufende Jobs erreichbarer Worker */
  used: number;
  /** Summe `worker.concurrency` erreichbarer Worker (Fallback 1) */
  capacity: number;
  /** erreichbare Worker */
  workers: number;
}

/** Belegung aus den Meldungen der Worker. Nicht erreichbare Worker zählen nicht mit (weder Jobs noch Plätze). */
export function workerUsage(workers: readonly Pick<WorkerSettingsReport, "reachable" | "jobs" | "effective">[]): WorkerUsage {
  const reachable = workers.filter((w) => w.reachable);
  return {
    used: reachable.reduce((n, w) => n + (w.jobs ?? []).length, 0),
    capacity: reachable.reduce((n, w) => n + (w.effective?.["worker.concurrency"]?.value ?? 1), 0),
    workers: reachable.length,
  };
}

/** Text der Seitenleiste; `undefined` = Server nicht erreichbar. */
export function workerUsageText(t: TFunction, usage: WorkerUsage | undefined): string {
  if (!usage) return t("worker.usageUnknown");
  if (usage.workers === 0) return t("worker.usageNone");
  return t("worker.usage", { used: usage.used, capacity: usage.capacity });
}
