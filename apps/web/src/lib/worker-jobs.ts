import { ticketNumber } from "./board-card";
import type { TaskView, WorkerSettingsReport } from "./types";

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
  /** `worker.concurrency` (Fallback 1) */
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
export function jobKindText(kind: string, taskStatus?: string): string {
  switch (kind) {
    case "plan":
      return "plant";
    case "build":
      return taskStatus === "in-review" ? "repariert CI" : "baut";
    case "review":
      return "prüft";
    default:
      return kind;
  }
}

/** „gerade gestartet“, „seit 12 min“, „seit 1 h 5 min“, „seit 3 h“; ab 48 h „seit 2 d“. */
export function runtimeText(startedAt: string, now: Date): string {
  const ms = now.getTime() - Date.parse(startedAt);
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "gerade gestartet";
  if (minutes < 60) return `seit ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `seit ${Math.floor(hours / 24)} d`;
  const rest = minutes % 60;
  return rest === 0 ? `seit ${hours} h` : `seit ${hours} h ${rest} min`;
}

/** Laufzeit ohne „seit“ für die Karte („12 min“). */
export function runtimeShort(startedAt: string, now: Date): string {
  const text = runtimeText(startedAt, now);
  return text === "gerade gestartet" ? "< 1 min" : text.replace(/^seit /, "");
}

/** „nicht erreichbar seit 08.12.2026, 10:00“ (de-DE); leer, wenn erreichbar. */
export function unreachableText(worker: Pick<WorkerSettingsReport, "reachable" | "reportedAt">): string {
  if (worker.reachable) return "";
  const at = new Date(worker.reportedAt);
  if (Number.isNaN(at.getTime())) return "nicht erreichbar";
  return `nicht erreichbar seit ${new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short" }).format(at)}`;
}

/** Ordnet die Jobs aller Worker den bekannten Aufgaben und Projekten zu. Unbekannte Aufgaben bleiben ohne Titel und Link. */
export function workerInfos(
  workers: readonly Pick<WorkerSettingsReport, "workerId" | "reachable" | "reportedAt" | "effective" | "jobs">[],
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
      unreachable: unreachableText(w),
      capacity: w.effective?.["worker.concurrency"]?.value ?? 1,
      jobs: (w.jobs ?? []).map((j) => {
        const task = taskById.get(j.taskId);
        return {
          jobId: j.jobId,
          kindText: jobKindText(j.kind, task?.status),
          taskId: j.taskId,
          ticket: task ? ticketNumber(task) : undefined,
          title: task?.title,
          project: task ? (projectName.get(task.projectId) ?? "unbekanntes Projekt") : undefined,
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
