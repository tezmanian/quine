import type { Id, StorageProvider, Task } from "@quine/plugin-sdk";
import { archiveOrigin } from "./archive.js";
import { summarize, type RunUsageEntry } from "./run-usage.js";
import { notFound } from "./errors.js";
import type { Quine } from "./quine.js";
import { taskView as baseTaskView, taskViews as baseTaskViews } from "./views.js";

/**
 * Die lesenden Ansichten, die REST-Routen (`app.ts`) und MCP-Werkzeuge (`mcp/`) gemeinsam benutzen: Aufgaben mit Läufen,
 * Archiv, Pause und Auto-Merge, Projekt mit Hinweisen und Einstellungen. Eine Quelle, damit beide Wege dasselbe zeigen.
 */
export function createReadModel(quine: Quine): {
  taskView: (s: StorageProvider, task: Task) => ReturnType<typeof baseTaskView>;
  taskViews: (s: StorageProvider, list: Task[]) => ReturnType<typeof baseTaskViews>;
  /** Läufe mit `usage` (letzte Meldung des Agenten) oder `null` */
  withRunUsage: <R extends { id: Id }>(runs: R[]) => Promise<Array<R & { usage: RunUsageEntry | null }>>;
  project: (id: Id) => Promise<Record<string, unknown>>;
  projectSettings: (id: Id) => Promise<Record<string, unknown>>;
} {
  const { storage } = quine;
  // Die Ansicht einer Aufgabe enthält auch die externen Blocker aus dem Zustand der Ticket-Annahme.
  const externalBlockers = (id: string): Promise<string[]> => quine.intake.externalBlockersOf(id);
  // Verlauf des Ignorierens und Ticket-Zustand „completed“ (Entscheidung 0028)
  const noticesOf = (id: string): ReturnType<typeof quine.intake.noticesOf> => quine.intake.noticesOf(id);
  const ignoredLog = (id: string): ReturnType<typeof quine.ignoreLog.list> => quine.ignoreLog.list(id);
  const ticketCompleted = (taskId: string, depId: string): boolean => quine.intake.isDependencyClosedCompleted(taskId, depId);
  const pausedOf = (id: string): { at: string; by: string } | undefined => {
    const entry = quine.taskPauses.get(id);
    return entry ? { at: entry.at, by: entry.by } : undefined;
  };
  // Auto-Merge (Entscheidung 0030): warum ein PR in `in-review` (noch) nicht automatisch gemergt wird
  const withMerge = async (views: Awaited<ReturnType<typeof baseTaskViews>>): ReturnType<typeof baseTaskViews> => {
    for (const view of views) {
      const assignment = quine.settings.assignmentOf(view.projectId);
      if (assignment.allowed.length > 0) view.workerAssignment = assignment;
      // Nachziehen (`merge.updateBranch`) läuft in `queued`/`running` weiter; der Hinweis bleibt bis zur grünen CI
      const stale = await quine.staleBranch.stateOf(view.id, view.status);
      if (stale) view.stale = stale;
      if (view.status !== "in-review") continue;
      const b = await quine.autoMerge.blockerOf(view.id);
      if (b) view.autoMerge = { code: b.code, text: b.text };
    }
    return views;
  };
  // `archived`: die Regel aus archive.ts mit den Einstellungen (Projektwert vor globalem), Zeitpunkt einmal je Anfrage
  const taskView = async (s: StorageProvider, task: Task): ReturnType<typeof baseTaskView> => {
    await quine.settings.load();
    const now = new Date();
    const [view] = await withMerge([await baseTaskView(s, task, externalBlockers, (t) => archiveOrigin(t, quine.settings, now, quine.taskArchive.get(t.id)), ignoredLog, ticketCompleted, pausedOf, noticesOf)]);
    const done = view as Awaited<ReturnType<typeof baseTaskView>>;
    // Summe der Kosten (Entscheidung 0035); ohne Meldungen fehlt das Feld
    const entries = await quine.runUsage.list({ taskIds: [task.id] });
    if (entries.length > 0) done.usage = summarize(entries);
    return done;
  };
  const taskViews = async (s: StorageProvider, list: Task[]): ReturnType<typeof baseTaskViews> => {
    await quine.settings.load();
    const now = new Date();
    return withMerge(await baseTaskViews(s, list, externalBlockers, (t) => archiveOrigin(t, quine.settings, now, quine.taskArchive.get(t.id)), ignoredLog, ticketCompleted, pausedOf, noticesOf));
  };
  const withRunUsage = async <R extends { id: Id }>(runs: R[]): Promise<Array<R & { usage: RunUsageEntry | null }>> =>
    Promise.all(runs.map(async (run) => ({ ...run, usage: (await quine.runUsage.get(run.id)) ?? null })));
  const project = async (id: Id): Promise<Record<string, unknown>> => {
    const found = await storage.projects.get(id);
    if (!found) throw notFound("Projekt", id);
    // Meldung „main rot nach Auto-Merge“ (Entscheidung 0030), solange das Projekt pausiert ist
    await quine.settings.load();
    const autoMergeAlert = await quine.autoMerge.alertOf(found.id);
    const assignment = quine.settings.assignmentOf(found.id);
    return { ...found, ...(autoMergeAlert ? { autoMergeAlert } : {}), ...(assignment.allowed.length > 0 ? { workerAssignment: assignment } : {}) };
  };
  // Einstellungen eines Projekts (Entscheidung 0021 A): Registerwerte (settings.json) und Projektfelder (Datenbank) an einem Ort.
  const projectSettings = async (id: Id): Promise<Record<string, unknown>> => {
    const found = await storage.projects.get(id);
    if (!found) throw notFound("Projekt", id);
    const { name, automation, intakeLabel, trackerPlugin, maxParallelRuns } = found;
    return { projectId: id, project: { name, automation, intakeLabel, trackerPlugin: trackerPlugin ?? null, maxParallelRuns }, settings: await quine.settings.projectEntries(id) };
  };
  return { taskView, taskViews, withRunUsage, project, projectSettings };
}
