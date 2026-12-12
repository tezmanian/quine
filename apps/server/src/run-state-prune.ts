import type { Logger, Run, Task } from "@quine/plugin-sdk";
import { isArchived, type ArchiveSettings, type ManualArchive } from "./archive.js";
import type { UnitOfWork } from "./unit.js";

/**
 * Begrenzung der Dateien mit Daten je Lauf (`run-agent.json`, `run-usage.json`, künftige Dateien dieser Art).
 *
 * Eine Regel für alle (`selectRunsToPrune`): Es entfallen die Einträge von Läufen
 *  - ohne Datenbankzeile (Aufgabe gelöscht);
 *  - einer archivierten Aufgabe, die seit über `RUN_STATE_RETENTION_DAYS` Tagen unverändert ist (`updatedAt`);
 *  - über der Obergrenze `MAX_RUN_ENTRIES`, die ältesten zuerst.
 * Läufe in `queued`/`running`/`limit-paused` bleiben immer und zählen nicht gegen die Obergrenze.
 *
 * `RunStatePruner` räumt einmal kurz nach dem Start und danach höchstens einmal je Intervall auf (Sache von `quine.ts`). Er liest
 * zuerst die Lauf-IDs der Dateien und erst danach die Datenbank: Ein Lauf, der dazwischen entsteht, steht nicht in der ID-Liste
 * und bleibt unberührt. Neue Dateien je Lauf setzen nur `RunStateFile` um.
 */

const DAY_MS = 24 * 60 * 60_000;
export const RUN_STATE_RETENTION_DAYS = 90;
export const MAX_RUN_ENTRIES = 5000;
export const RUN_STATE_PRUNE_INTERVAL_MS = DAY_MS;
export const RUN_STATE_PRUNE_DELAY_MS = 120_000;
const BUSY_RUNS: readonly Run["status"][] = ["queued", "running", "limit-paused"];

export interface RunInfo {
  taskId: string;
  status: Run["status"];
  startedAt?: string | undefined;
}

export interface SelectInput {
  /** Lauf-IDs einer Datei */
  runIds: readonly string[];
  /** Läufe aus der Datenbank; fehlt eine ID, gibt es den Lauf nicht mehr */
  runs: ReadonlyMap<string, RunInfo>;
  /** Zustand der Aufgabe; `undefined`, wenn es sie nicht mehr gibt */
  taskArchived: (taskId: string, now: Date) => { archived: boolean; updatedAt: string } | undefined;
  now: Date;
  maxEntries: number;
  retentionDays: number;
}

/** Reine Funktion: welche Lauf-IDs aus der Datei entfallen */
export function selectRunsToPrune(input: SelectInput): Set<string> {
  const { runs, now, maxEntries, retentionDays } = input;
  const remove = new Set<string>();
  const keep: string[] = [];
  for (const id of input.runIds) {
    const run = runs.get(id);
    if (!run) {
      remove.add(id);
      continue;
    }
    if (BUSY_RUNS.includes(run.status)) continue;
    const task = input.taskArchived(run.taskId, now);
    if (!task) {
      remove.add(id);
      continue;
    }
    const since = Date.parse(task.updatedAt);
    if (task.archived && !Number.isNaN(since) && now.getTime() - since > retentionDays * DAY_MS) {
      remove.add(id);
      continue;
    }
    keep.push(id);
  }
  if (keep.length > maxEntries) {
    const key = (id: string): string => runs.get(id)?.startedAt ?? "";
    keep.sort((a, b) => key(a).localeCompare(key(b)) || a.localeCompare(b));
    for (const id of keep.slice(0, keep.length - maxEntries)) remove.add(id);
  }
  return remove;
}

/** Gemeinsames Muster für Dateien mit Daten je Lauf */
export interface RunStateFile {
  name: string;
  runIds(): string[] | Promise<string[]>;
  /** Entfernt die Einträge in einem Schreiben (nur wenn etwas entfällt); Rückgabe: Anzahl */
  removeRuns(ids: ReadonlySet<string>): Promise<number>;
}

export interface RunStatePrunerDeps {
  files: readonly RunStateFile[];
  uow: UnitOfWork;
  settings: ArchiveSettings;
  manual: (taskId: string) => ManualArchive | undefined;
  now: () => Date;
  log: Logger;
  reportError?: (error: unknown, source: string) => void;
  maxEntries?: number;
  retentionDays?: number;
  intervalMs?: number;
}

export class RunStatePruner {
  private running = false;
  private last: number | undefined;

  constructor(private readonly deps: RunStatePrunerDeps) {}

  /** Ein Durchlauf (nicht doppelt, höchstens einmal je Intervall); Anzahl entfernter Einträge je Datei, `undefined` wenn übersprungen */
  async run(): Promise<Record<string, number> | undefined> {
    const { deps } = this;
    const nowMs = deps.now().getTime();
    if (this.running || (this.last !== undefined && nowMs - this.last < (deps.intervalMs ?? RUN_STATE_PRUNE_INTERVAL_MS))) return undefined;
    this.running = true;
    this.last = nowMs;
    const result: Record<string, number> = {};
    try {
      // erst die IDs der Dateien, danach die Datenbank (Lauf, der dazwischen entsteht, bleibt unberührt)
      const ids = new Map<RunStateFile, string[]>();
      for (const file of deps.files) {
        try {
          ids.set(file, [...(await file.runIds())]);
        } catch (error) {
          this.fail(file, error);
        }
      }
      if (ids.size === 0) return result;
      const runs = new Map<string, RunInfo>();
      for (const r of await deps.uow.read.runs.list()) runs.set(r.id, { taskId: r.taskId, status: r.status, startedAt: r.startedAt });
      const tasks = new Map<string, Task | undefined>();
      for (const taskId of new Set([...runs.values()].map((r) => r.taskId))) tasks.set(taskId, await deps.uow.read.tasks.get(taskId));
      const taskArchived: SelectInput["taskArchived"] = (taskId, at) => {
        const task = tasks.get(taskId);
        return task ? { archived: isArchived(task, deps.settings, at, deps.manual(taskId)), updatedAt: task.updatedAt } : undefined;
      };
      for (const [file, runIds] of ids) {
        try {
          const drop = selectRunsToPrune({ runIds, runs, taskArchived, now: deps.now(), maxEntries: deps.maxEntries ?? MAX_RUN_ENTRIES, retentionDays: deps.retentionDays ?? RUN_STATE_RETENTION_DAYS });
          const removed = drop.size === 0 ? 0 : await file.removeRuns(drop);
          result[file.name] = removed;
          if (removed > 0) deps.log.info("Lauf-Einträge bereinigt", { file: file.name, removed });
        } catch (error) {
          this.fail(file, error);
        }
      }
    } finally {
      this.running = false;
    }
    return result;
  }

  private fail(file: RunStateFile, error: unknown): void {
    this.deps.log.warn("Lauf-Einträge konnten nicht bereinigt werden", { file: file.name, message: String(error instanceof Error ? error.message : error).split("\n")[0] });
    this.deps.reportError?.(error, "run-state-prune");
  }
}
