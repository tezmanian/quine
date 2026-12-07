import type { Id, Run, StorageProvider, Task, TaskStatus } from "@quine/plugin-sdk";
import { latestPullRequest, type PullRequestRef } from "./pull-requests.js";

/** Eine Abhängigkeit, die nicht mehr `done` werden kann, solange niemand eingreift. */
export interface BlockedBy {
  id: Id;
  status: TaskStatus;
}

/** Aufgabe, wie die API sie ausliefert: mit `blockedBy`. */
export type TaskView = Task & { blockedBy: BlockedBy[]; /** Pull Request des jüngsten Laufs, der einen hat */ pullRequest?: PullRequestRef };

const DEAD_ENDS: ReadonlySet<TaskStatus> = new Set(["cancelled", "failed"]);
const SETTLED: ReadonlySet<TaskStatus> = new Set(["done", "cancelled"]);

/**
 * Ergänzt `blockedBy`: die Abhängigkeiten mit Status `cancelled` oder `failed`.
 * Solche Aufgaben bleiben stehen (der Build wartet auf `done`) und werden nicht
 * automatisch abgebrochen; die UI zeigt, woran es hängt. Erledigte und abgebrochene
 * Aufgaben sind nicht mehr blockiert.
 */
export async function taskViews(storage: StorageProvider, tasks: Task[]): Promise<TaskView[]> {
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
    const pullRequest = latestPullRequest(await storage.runs.list({ taskId: task.id }));
    views.push({ ...task, blockedBy, ...(pullRequest ? { pullRequest } : {}) });
  }
  return views;
}

export async function taskView(storage: StorageProvider, task: Task): Promise<TaskView> {
  return (await taskViews(storage, [task]))[0] as TaskView;
}

/** Lauf, wie `GET /api/runs/:id` ihn ausliefert: mit Angabe zum Patch (aus der Datei, nicht aus der Datenbank). */
export type RunView = Run & { patch: { bytes: number; createdAt: string } | null };
