import type { Id, Run, StorageProvider, Task, TaskStatus } from "@quine/plugin-sdk";
import { SYNCABLE } from "./dependencies.js";
import { latestPullRequest, type PullRequestRef } from "./pull-requests.js";

/** Eine Abhängigkeit, die nicht mehr `done` werden kann, solange niemand eingreift. */
export interface BlockedBy {
  id: Id;
  status: TaskStatus;
}

/** Aufgabe, wie die API sie ausliefert: mit `blockedBy`. */
export type TaskView = Task & {
  blockedBy: BlockedBy[];
  /** Offene Blocker aus dem Ticket ohne Quine-Aufgabe (`externalId`s), nur vor dem Start des Laufs */
  externalBlockers: string[];
  /** Pull Request des jüngsten Laufs, der einen hat */ pullRequest?: PullRequestRef;
  /** Anzeigename, wenn `createdBy` die ID eines Benutzers ist */
  createdByName?: string;
  /** Start des laufenden Laufs (für die Laufzeit auf der Karte); fehlt, wenn kein Lauf läuft */
  runningSince?: string;
  /** Archiviert nach `board.archiveAfterDays` (Regel: archive.ts); das Board blendet solche Aufgaben aus */
  archived: boolean;
};

/** Ist die Aufgabe archiviert? */
export type ArchivedOf = (task: Task) => boolean;

/** Liefert die externen Blocker einer Aufgabe (Zustand der Ticket-Annahme). */
export type ExternalBlockersOf = (taskId: Id) => Promise<string[]>;

const DEAD_ENDS: ReadonlySet<TaskStatus> = new Set(["cancelled", "failed"]);
const SETTLED: ReadonlySet<TaskStatus> = new Set(["done", "cancelled"]);

/**
 * Ergänzt `blockedBy`: die Abhängigkeiten mit Status `cancelled` oder `failed`.
 * Solche Aufgaben bleiben stehen (der Build wartet auf `done`) und werden nicht
 * automatisch abgebrochen; die UI zeigt, woran es hängt. Erledigte und abgebrochene
 * Aufgaben sind nicht mehr blockiert.
 */
export async function taskViews(storage: StorageProvider, tasks: Task[], externalBlockers?: ExternalBlockersOf, archived: ArchivedOf = () => false): Promise<TaskView[]> {
  const known = new Map<Id, TaskStatus | undefined>();
  const statusOf = async (id: Id): Promise<TaskStatus | undefined> => {
    if (!known.has(id)) known.set(id, (await storage.tasks.get(id))?.status);
    return known.get(id);
  };
  const views: TaskView[] = [];
  for (const task of tasks) {
    const blockedBy: BlockedBy[] = [];
    if (!SETTLED.has(task.status)) {
      for (const id of task.dependsOn) {
        const status = await statusOf(id);
        if (status !== undefined && DEAD_ENDS.has(status)) blockedBy.push({ id, status });
      }
    }
    const runs = await storage.runs.list({ taskId: task.id });
    const pullRequest = latestPullRequest(runs);
    const runningSince = task.status === "running" ? runs.find((r) => r.status === "running" && r.startedAt !== undefined)?.startedAt : undefined;
    const external = externalBlockers && SYNCABLE.has(task.status) ? await externalBlockers(task.id) : [];
    const creator = task.createdBy !== undefined && storage.auth ? await storage.auth.users.get(task.createdBy) : undefined;
    views.push({
      ...task,
      blockedBy,
      archived: archived(task),
      ...(runningSince ? { runningSince } : {}),
      externalBlockers: external,
      ...(pullRequest ? { pullRequest } : {}),
      ...(creator ? { createdByName: creator.displayName } : {}),
    });
  }
  return views;
}

export async function taskView(storage: StorageProvider, task: Task, externalBlockers?: ExternalBlockersOf, archived?: ArchivedOf): Promise<TaskView> {
  return (await taskViews(storage, [task], externalBlockers, archived))[0] as TaskView;
}

/** Lauf, wie `GET /api/runs/:id` ihn ausliefert: mit Angabe zum Patch (aus der Datei, nicht aus der Datenbank). */
export type RunView = Run & { patch: { bytes: number; createdAt: string } | null };
