import type { Id, Run, StorageProvider, Task, TaskStatus } from "@quine/plugin-sdk";
import { SYNCABLE, canIgnore } from "./dependencies.js";
import type { IgnoredEntry } from "./dependency-ignore-log.js";
import type { WaitReason } from "./wait-reason.js";
import type { RunUsageEntry, UsageTotals } from "./run-usage.js";
import { latestPullRequest, type PullRequestRef } from "./pull-requests.js";
import type { PrGroupMemberView } from "./pr-groups.js";

/** Eine Abhängigkeit, die nicht mehr `done` werden kann, solange niemand eingreift. */
export interface BlockedBy {
  id: Id;
  status: TaskStatus;
  /** Darf ein Mensch die Abhängigkeit ignorieren (Blocker `cancelled`, `rejected` oder `failed`; Entscheidung 0028)? */
  ignorable: boolean;
}

/** Aufgabe, wie die API sie ausliefert: mit `blockedBy`. */
import type { PendingSplitView, SplitView } from "./task-split.js";

export type TaskView = Task & {
  blockedBy: BlockedBy[];
  /** Offene Blocker aus dem Ticket ohne Quine-Aufgabe (`externalId`s), nur vor dem Start des Laufs */
  externalBlockers: string[];
  /** Pull Request des jüngsten Laufs, der einen hat */ pullRequest?: PullRequestRef;
  /** Anzeigename, wenn `createdBy` die ID eines Benutzers ist */
  createdByName?: string;
  /** Start des laufenden Laufs (für die Laufzeit auf der Karte); fehlt, wenn kein Lauf läuft */
  runningSince?: string;
  /** Entscheidungs-Labels im Ticket, die länger als eine Runde nicht angewendet werden konnten (Grund), älteste zuerst; fehlt, wenn es keine gibt */
  notices?: { at: string; text: string }[];
  /** Wer wann welche Abhängigkeit ignoriert hat (Entscheidung 0028), älteste zuerst */
  ignoredLog: IgnoredEntry[];
  /** Auto-Merge (Entscheidung 0030): warum der PR in `in-review` (noch) nicht automatisch gemergt wird; nur gesetzt, solange `merge.auto` an ist und ein Grund vorliegt */
  autoMerge?: { code: string; text: string };
  /** Qualitäts-Scorecard (Standard aus): Ampel je Prüfung für den letzten gemessenen Kopf; nur gesetzt, solange die Scorecard an ist und ein Ergebnis vorliegt */
  quality?: { head: string; health?: number; checks: { id: string; level: string; status: string; value?: number; previous?: number; detail?: string }[] };
  /** Veralteter Pull Request (`merge.updateBranch`): `updating` = main wird nachgezogen, `waiting-ci` = nachgezogen, die CI des neuen Kopfs läuft noch, `update-failed` = Nachziehen ohne Push beendet; nur in `in-review` und nur, solange es zutrifft */
  stale?: { state: "updating" | "waiting-ci" | "update-failed" };
  /** Archiviert nach `board.archiveAfterDays` (Regel: archive.ts); das Board blendet solche Aufgaben aus */
  archived: boolean;
  /** Pausiert seit `at` von `by` (Aufgabenpause, nur vom Server gespeichert); fehlt, wenn nicht pausiert */
  paused?: { at: string; by: string };
  /** Herkunft der Archivierung (nur wenn `archived`): von Hand (`at`, `by`) oder automatisch (`at` = Ende der Frist) */
  archive?: ArchiveInfo;
  /** Warum die Aufgabe (`queued`/`planning`) noch nicht startet; fehlt, wenn sie startbar ist oder nicht wartet. Code und Parameter, die Texte stehen in der Web-UI */
  waitReason?: WaitReason;
  /** Zugewiesene Worker des Projekts (`workers.allowed`) und ob einer davon erreichbar ist; nur gesetzt, wenn die Liste nicht leer ist */
  workerAssignment?: { allowed: string[]; reachable: boolean };
  /** Kosten (Entscheidung 0035): Summe der gemeldeten Läufe; nur in der Einzelansicht und nur, wenn es Meldungen gibt */
  usage?: UsageTotals;
  /** PR-Gruppe (Entscheidung 0039, Baustein C): ein Pull Request je Repo in der Reihenfolge des Merges; fehlt bei Ein-Repo-Projekten und ohne Gruppe */
  prGroup?: PrGroupMemberView[];
  /** Status der Gruppe (nur mit `prGroup`) */
  prGroupStatus?: "open" | "merging" | "stopped" | "merged";
  /** Grund des Stopps (nur bei `stopped`) */
  prGroupReason?: string;
  /** „zerlegt“ (Entscheidung 0040): Der freigegebene Plan ist eine Zerlegung; die Aufgabe wird nicht gebaut, die Teil-Tickets stehen im Tracker. Nur in der Ansicht des Servers (`read-model.ts`). */
  split?: SplitView;
  /** Zerlegung zur Freigabe (nur Einzelansicht): der aktuelle Plan ist eine Zerlegung und noch nicht entschieden */
  pendingSplit?: PendingSplitView;
  /** Die Aufgabe ist ein Teil-Ticket einer Zerlegung (Tiefe 1): Eltern-Ticket und Nummer; wird nie weiter zerlegt */
  splitChild?: { parent: string; index: number };
  /** Typ des Tickets (z. B. `Bug`), wenn Quine ihn gesetzt oder vorgefunden hat (`ticket-kinds.json`) */
  kind?: string;
};

export type ArchiveInfo = { mode: "manual" | "auto"; at: string; by?: string };

/** Ist die Aufgabe archiviert, und woher? `undefined` = nicht archiviert. */
export type ArchivedOf = (task: Task) => ArchiveInfo | undefined | boolean;

/** Liefert, wer wann welche Abhängigkeit einer Aufgabe ignoriert hat. */
export type IgnoredLogOf = (taskId: Id) => Promise<IgnoredEntry[]>;

/** Ist das Ticket der Abhängigkeit `depId` (Blocker von `taskId`) „completed“ geschlossen? */
export type TicketCompletedOf = (taskId: Id, depId: Id) => boolean;

/** Liefert die Pause einer Aufgabe (`TaskPauseStore`), falls sie pausiert ist. */
export type PausedOf = (taskId: Id) => { at: string; by: string } | undefined;
/** Nicht angewendete Entscheidungs-Labels je Aufgabe (aus dem Intake) */
export type NoticesOf = (taskId: string) => Promise<{ at: string; text: string }[]>;

/** Liefert die externen Blocker einer Aufgabe (Zustand der Ticket-Annahme). */
export type ExternalBlockersOf = (taskId: Id) => Promise<string[]>;

const DEAD_ENDS: ReadonlySet<TaskStatus> = new Set(["cancelled", "rejected", "failed"]);
const SETTLED: ReadonlySet<TaskStatus> = new Set(["done", "cancelled"]);

/**
 * Ergänzt `blockedBy`: die Abhängigkeiten mit Status `cancelled`, `rejected` oder `failed`, die weder ignoriert noch per Ticket
 * („completed“ geschlossen) erfüllt sind. Solche Aufgaben bleiben stehen und werden nicht automatisch abgebrochen; die UI zeigt,
 * woran es hängt, und bietet „Abhängigkeit ignorieren“ an (`ignorable`, Entscheidung 0028). Erledigte und abgebrochene Aufgaben
 * sind nicht mehr blockiert.
 */
export async function taskViews(storage: StorageProvider, tasks: Task[], externalBlockers?: ExternalBlockersOf, archived: ArchivedOf = () => false, ignoredLog?: IgnoredLogOf, ticketCompleted?: TicketCompletedOf, pausedOf?: PausedOf, noticesOf?: NoticesOf): Promise<TaskView[]> {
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
        if (status === undefined || !DEAD_ENDS.has(status)) continue;
        if (task.ignoredDependencies?.includes(id) || ticketCompleted?.(task.id, id)) continue;
        blockedBy.push({ id, status, ignorable: canIgnore(status) });
      }
    }
    const runs = await storage.runs.list({ taskId: task.id });
    const pullRequest = latestPullRequest(runs);
    const runningSince = task.status === "running" ? runs.find((r) => r.status === "running" && r.startedAt !== undefined)?.startedAt : undefined;
    const external = externalBlockers && SYNCABLE.has(task.status) ? await externalBlockers(task.id) : [];
    const pause = pausedOf?.(task.id);
    const notices = noticesOf ? await noticesOf(task.id) : [];
    const archiveState = archived(task);
    const creator = task.createdBy !== undefined && storage.auth ? await storage.auth.users.get(task.createdBy) : undefined;
    views.push({
      ...task,
      blockedBy,
      ignoredLog: ignoredLog ? await ignoredLog(task.id) : [],
      archived: archiveState !== undefined && archiveState !== false,
      ...(typeof archiveState === "object" ? { archive: archiveState } : {}),
      ...(runningSince ? { runningSince } : {}),
      ...(pause ? { paused: { at: pause.at, by: pause.by } } : {}),
      externalBlockers: external,
      ...(notices.length > 0 ? { notices } : {}),
      ...(pullRequest ? { pullRequest } : {}),
      ...(creator ? { createdByName: creator.displayName } : {}),
    });
  }
  return views;
}

export async function taskView(storage: StorageProvider, task: Task, externalBlockers?: ExternalBlockersOf, archived?: ArchivedOf, ignoredLog?: IgnoredLogOf, ticketCompleted?: TicketCompletedOf, pausedOf?: PausedOf, noticesOf?: NoticesOf): Promise<TaskView> {
  return (await taskViews(storage, [task], externalBlockers, archived, ignoredLog, ticketCompleted, pausedOf, noticesOf))[0] as TaskView;
}

/** Lauf, wie `GET /api/runs/:id` ihn ausliefert: mit Angabe zum Patch (aus der Datei, nicht aus der Datenbank). */
export type RunView = Run & { usage: RunUsageEntry | null; /** Namen der gemeldeten Modelle (sortiert); fehlt ohne Modellangabe */ models?: string[]; patch: { bytes: number; createdAt: string } | null; /** Der Patch wurde von der Aufbewahrung gelöscht */ patchDeleted?: boolean; /** Anzahl und Summe der Artefakte (aus dem Dateisystem) */ artifacts?: { files: number; bytes: number } | null; /** Die Artefakte wurden von der Aufbewahrung gelöscht */ artifactsDeleted?: boolean; model?: string; effort?: "low" | "medium" | "high" };
