import type { WorkerSettingsReport } from "./types";

export interface WorkerUsage {
  /** erreichbare Worker */
  total: number;
  /** davon mit mindestens einem laufenden Job */
  busy: number;
}

/** Belegung aus den Meldungen der Worker (Daten wie in `worker-list.tsx`). Nicht erreichbare Worker zählen nicht mit. */
export function workerUsage(workers: readonly Pick<WorkerSettingsReport, "reachable" | "jobs">[]): WorkerUsage {
  const reachable = workers.filter((w) => w.reachable);
  return { total: reachable.length, busy: reachable.filter((w) => (w.jobs ?? []).length > 0).length };
}

/** Text der Seitenleiste; `undefined` = Server nicht erreichbar. */
export function workerUsageText(usage: WorkerUsage | undefined): string {
  if (!usage) return "Worker: unbekannt";
  if (usage.total === 0) return "Worker: keiner gemeldet";
  return `Worker: ${usage.busy} von ${usage.total} belegt`;
}
