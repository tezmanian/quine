import type { I18nCtx } from "@/i18n/ctx";
import type { TFunction } from "@/i18n/translate";
import { ticketNumber } from "./board-card";
import type { TaskView, WorkerSettingsReport } from "./types";
import { workerConcurrency } from "./worker-concurrency";

/** Aufgabe und Projekt, wie sie dem Benutzer ohnehin gezeigt werden (Aufgabenliste der Web-UI, schon nach Rechten gefiltert). */
export type KnownTask = Pick<TaskView, "id" | "title" | "projectId" | "source" | "status">;

export interface WorkerJobInfo {
  jobId: string;
  /** „plant“, „baut“, „repariert CI“, „prüft“ */
  kindText: string;
  taskId: string;
  /** `#80`; fehlt bei Chat-Aufgaben und unbekannten Aufgaben */
  ticket: string | undefined;
  /** fehlt, wenn die Aufgabe dem Benutzer nicht angezeigt wird */
  title: string | undefined;
  project: string | undefined;
  /** Link nur, wenn die Aufgabe bekannt ist */
  href: string | undefined;
  /** ISO */
  startedAt: string;
}

export interface WorkerInfo {
  workerId: string;
  shortName: string;
  reachable: boolean;
  /** Kapazität des Workers (UI-Wert dieses Workers, sonst Meldung, sonst 1) */
  capacity: number;
  jobs: WorkerJobInfo[];
  /** ISO der letzten Meldung */
  reportedAt: string;
  /** „nicht erreichbar seit …“ (auf dem Server formatiert); leer, wenn erreichbar */
  unreachable: string;
}

/** `worker-ab12cd34` → `worker-ab12`; andere Kennungen bleiben. */
export function workerShortName(workerId: string): string {
  const match = /^worker-([0-9a-f]{5,})$/i.exec(workerId);
  return match ? `worker-${(match[1] as string).slice(0, 4)}` : workerId;
}

/**
 * Art des Jobs. Der Worker meldet nur plan/build/review; ein Bau-Job für eine Aufgabe „In Prüfung“ ist eine Reparatur der CI
 * (Näherung ohne SDK-Änderung, siehe inbox).
 */
export function jobKindText(t: TFunction, kind: string, taskStatus?: string): string {
  switch (kind) {
    case "plan":
      return t("worker.kind.plan");
    case "build":
      return taskStatus === "in-review" ? t("worker.kind.repairCi") : t("worker.kind.build");
    case "review":
      return t("worker.kind.review");
    default:
      return kind;
  }
}

/** Laufzeit kurz: „12 min“, „1 h 5 min“, „3 h“; ab 48 h „2 d“; unter einer Minute leer. Die Einheiten gelten in beiden Sprachen. */
function runtimeDuration(startedAt: string, now: Date): string | undefined {
  const ms = now.getTime() - Date.parse(startedAt);
  if (!Number.isFinite(ms)) return undefined;
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)} d`;
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** „gerade gestartet“, „seit 12 min“, „seit 1 h 5 min“, „seit 3 h“; ab 48 h „seit 2 d“ (englisch „for …“). */
export function runtimeText(t: TFunction, startedAt: string, now: Date): string {
  const duration = runtimeDuration(startedAt, now);
  if (duration === undefined) return "";
  return duration === "" ? t("worker.justStarted") : t("worker.since", { duration });
}

/** Laufzeit ohne „seit“ für die Karte („12 min“). */
export function runtimeShort(t: TFunction, startedAt: string, now: Date): string {
  const duration = runtimeDuration(startedAt, now);
  if (duration === undefined) return "";
  return duration === "" ? t("worker.lessThanMinute") : duration;
}

/** „nicht erreichbar seit 08.12.2026, 10:00“ (in der gewählten Sprache); leer, wenn erreichbar. */
export function unreachableText({ t, format }: I18nCtx, worker: Pick<WorkerSettingsReport, "reachable" | "reportedAt">): string {
  if (worker.reachable) return "";
  const at = new Date(worker.reportedAt);
  if (Number.isNaN(at.getTime())) return t("worker.unreachable");
  return t("worker.unreachableSince", { at: format.dateTime(at) });
}

/** Ordnet die Jobs aller Worker den bekannten Aufgaben und Projekten zu. Unbekannte Aufgaben bleiben ohne Titel und Link. */
export function workerInfos(
  ctx: I18nCtx,
  workers: readonly Pick<WorkerSettingsReport, "workerId" | "reachable" | "reportedAt" | "effective" | "jobs" | "concurrencyUi">[],
  tasks: readonly KnownTask[],
  projects: readonly { id: string; name: string }[],
): WorkerInfo[] {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const projectName = new Map(projects.map((p) => [p.id, p.name]));
  return [...workers]
    .sort((a, b) => b.reportedAt.localeCompare(a.reportedAt) || a.workerId.localeCompare(b.workerId))
    .map((w) => ({
      workerId: w.workerId,
      shortName: workerShortName(w.workerId),
      reachable: w.reachable,
      reportedAt: w.reportedAt,
      unreachable: unreachableText(ctx, w),
      capacity: workerConcurrency(w).effective,
      jobs: (w.jobs ?? []).map((j) => {
        const task = taskById.get(j.taskId);
        return {
          jobId: j.jobId,
          kindText: jobKindText(ctx.t, j.kind, task?.status),
          taskId: j.taskId,
          ticket: task ? ticketNumber(task) : undefined,
          title: task?.title,
          project: task ? (projectName.get(task.projectId) ?? ctx.t("common.unknownProject")) : undefined,
          href: task ? `/tasks/${encodeURIComponent(task.id)}` : undefined,
          startedAt: j.startedAt,
        };
      }),
    }));
}

/** Job einer Aufgabe samt Worker (erreichbare Worker zuerst, ältester Start zuerst). */
export function jobsByTask(workers: readonly WorkerInfo[]): Map<string, { worker: WorkerInfo; job: WorkerJobInfo }> {
  const map = new Map<string, { worker: WorkerInfo; job: WorkerJobInfo }>();
  for (const worker of workers) {
    if (!worker.reachable) continue;
    for (const job of worker.jobs) if (!map.has(job.taskId)) map.set(job.taskId, { worker, job });
  }
  return map;
}
