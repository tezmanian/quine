import type { Logger, Run, Task } from "@quine/plugin-sdk";
import { deleteRunFiles, pickOldestUntilBelow, scanRunFiles, totalBytes, type PrunedStore, type PruneReason, type RunFileKind, type RunFileUsage } from "./run-files.js";
import { REGISTRY, type IntSettingDef, type SettingsService } from "./settings.js";
import type { UnitOfWork } from "./unit.js";

/**
 * Aufbewahrung der Lauf-Dateien: Verlauf (`runs/<id>.jsonl`), Patch (`runs/<id>/changes.patch`), Artefakte (`runs/<id>/artifacts/`) und Dateieintrag (`run-agent.json`).
 *
 * Einmal kurz nach dem Start und dann alle 24 Stunden (Sache von `quine.ts`) löscht `run` die Dateien von Läufen,
 *  - deren Aufgabe `done`/`cancelled`/`rejected` ist, nach `runs.retentionDays` Tagen seit dem Statuswechsel (`updatedAt`);
 *  - deren Aufgabe `failed` ist, nach `runs.retentionDaysFailed` Tagen (ein Neustart ändert `updatedAt`);
 *  - nie bei anderen Aufgabenzuständen (auch nicht `in-review`) und nie bei Läufen `queued`/`running`/`limit-paused`.
 * Danach prüft sie die Obergrenze für `runs/` (`runs.maxTotalMb`, 0 = aus): darüber werden die ältesten Läufe abgeschlossener
 * Aufgaben zuerst gelöscht, bis der Ordner darunter liegt; dazu eine Warnung (einmal je Tag). Reicht das nicht, warnt sie, ohne
 * laufende Läufe anzutasten. Die Lauf-Zeile in der Datenbank bleibt; `runs-pruned.json` merkt „gelöscht“.
 *
 * Fehler einzelner Läufe sind Meldungen und stoppen die übrigen. Der Dienst schreibt nie in die Datenbank.
 */

const DAY_MS = 24 * 60 * 60_000;
const MB = 1024 * 1024;
export const RUN_RETENTION_DELAY_MS = 90_000;
export const RUN_RETENTION_INTERVAL_MS = DAY_MS;
const FINAL_STATES: readonly Task["status"][] = ["done", "cancelled", "rejected"];
const BUSY_RUNS: readonly Run["status"][] = ["queued", "running", "limit-paused"];

const find = (key: string): IntSettingDef => {
  const def = REGISTRY.find((e): e is IntSettingDef => e.key === key && e.type === "int");
  if (!def) throw new Error(`Einstellung ${key} fehlt im Register`);
  return def;
};
const DAYS = find("runs.retentionDays");
const DAYS_FAILED = find("runs.retentionDaysFailed");
const MAX_MB = find("runs.maxTotalMb");

export interface RunRetentionDeps {
  uow: UnitOfWork;
  settings: Pick<SettingsService, "resolve">;
  dataDir: string;
  kinds: readonly RunFileKind[];
  pruned: Pick<PrunedStore, "set">;
  now: () => Date;
  log: Logger;
  reportError: (error: unknown, source: string) => void;
}

export interface RetentionResult {
  runs: number;
  bytes: number;
}

export class RunRetention {
  private running = false;
  private warnedDay: string | undefined;

  constructor(private readonly deps: RunRetentionDeps) {}

  /** Ein Durchlauf; gibt die Zahl der bereinigten Läufe und die freigegebenen Bytes zurück. Läuft nie doppelt. */
  async run(): Promise<RetentionResult> {
    const total: RetentionResult = { runs: 0, bytes: 0 };
    if (this.running) return total;
    this.running = true;
    try {
      const tasks = await this.finishedTasks();
      let usage = await scanRunFiles(this.deps.dataDir);
      const add = (r: RetentionResult): void => {
        total.runs += r.runs;
        total.bytes += r.bytes;
      };
      add(await this.byAge(tasks, usage));
      usage = await scanRunFiles(this.deps.dataDir);
      add(await this.bySize(tasks, usage));
      if (total.runs > 0) this.deps.log.info("Lauf-Dateien aufgeräumt", { runs: total.runs, bytes: total.bytes });
    } finally {
      this.running = false;
    }
    return total;
  }

  /** Aufgaben in Endzuständen samt Projektfrist (Tage) – nur sie kommen für das Löschen in Frage. */
  private async finishedTasks(): Promise<{ task: Task; days: number }[]> {
    const { uow, settings } = this.deps;
    const result: { task: Task; days: number }[] = [];
    for (const project of await uow.read.projects.list()) {
      const days = { final: settings.resolve(DAYS, project.id).value, failed: settings.resolve(DAYS_FAILED, project.id).value };
      for (const task of await uow.read.tasks.list({ projectId: project.id })) {
        if (task.status === "failed") result.push({ task, days: days.failed });
        else if (FINAL_STATES.includes(task.status)) result.push({ task, days: days.final });
      }
    }
    return result;
  }

  private async byAge(tasks: { task: Task; days: number }[], usage: Map<string, RunFileUsage>): Promise<RetentionResult> {
    const now = this.deps.now().getTime();
    const out: RetentionResult = { runs: 0, bytes: 0 };
    for (const { task, days } of tasks) {
      const since = Date.parse(task.updatedAt);
      if (Number.isNaN(since) || now - since < days * DAY_MS) continue;
      try {
        for (const run of await this.deps.uow.read.runs.list({ taskId: task.id })) {
          const r = await this.prune(run, task, "retention", usage.get(run.id)?.bytes ?? 0);
          out.runs += r.runs;
          out.bytes += r.bytes;
        }
      } catch (error) {
        this.deps.reportError(error, "run-retention");
      }
    }
    return out;
  }

  private async bySize(tasks: { task: Task; days: number }[], usage: Map<string, RunFileUsage>): Promise<RetentionResult> {
    const out: RetentionResult = { runs: 0, bytes: 0 };
    const mb = this.deps.settings.resolve(MAX_MB).value;
    if (mb <= 0) return out;
    const limit = mb * MB;
    const size = totalBytes(usage.values());
    if (size <= limit) return out;
    const candidates: { usage: RunFileUsage; run: Run; task: Task }[] = [];
    for (const { task } of tasks) {
      try {
        for (const run of await this.deps.uow.read.runs.list({ taskId: task.id })) {
          const u = usage.get(run.id);
          if (u && u.bytes > 0 && !BUSY_RUNS.includes(run.status)) candidates.push({ usage: u, run, task });
        }
      } catch (error) {
        this.deps.reportError(error, "run-retention");
      }
    }
    const picked = pickOldestUntilBelow(candidates.map((c) => c.usage), size, limit);
    let freed = 0;
    for (const u of picked) {
      const c = candidates.find((x) => x.usage.runId === u.runId);
      if (!c) continue;
      try {
        const r = await this.prune(c.run, c.task, "size", u.bytes);
        out.runs += r.runs;
        out.bytes += r.bytes;
        freed += r.bytes;
      } catch (error) {
        this.deps.reportError(error, "run-retention");
      }
    }
    this.warnOnce(size, limit, size - freed);
    return out;
  }

  /** Löscht die Dateien eines Laufs, wenn Lauf und Aufgabe es jetzt noch erlauben (frisch aus der Datenbank geprüft). */
  private async prune(run: Run, task: Task, reason: PruneReason, bytes: number): Promise<RetentionResult> {
    const none: RetentionResult = { runs: 0, bytes: 0 };
    if (BUSY_RUNS.includes(run.status)) return none;
    try {
      // Der Lauf könnte nach dem Lesen neu gestartet, die Aufgabe wieder geöffnet worden sein: unmittelbar vorher noch einmal lesen.
      const freshRun = await this.deps.uow.read.runs.get(run.id);
      const freshTask = await this.deps.uow.read.tasks.get(task.id);
      if (!freshRun || !freshTask || BUSY_RUNS.includes(freshRun.status)) return none;
      if (freshTask.status !== "failed" && !FINAL_STATES.includes(freshTask.status)) return none;
      if (freshTask.updatedAt !== task.updatedAt && reason === "retention") return none;
      const r = await deleteRunFiles(run.id, this.deps.kinds, this.deps.pruned, reason, this.deps.now);
      if (!r.deleted) return none;
      this.deps.log.info("Lauf-Dateien gelöscht", { runId: run.id, taskId: task.id, reason, bytes });
      return { runs: 1, bytes };
    } catch (error) {
      this.deps.reportError(error, "run-retention");
      return none;
    }
  }

  private warnOnce(size: number, limit: number, after: number): void {
    const day = this.deps.now().toISOString().slice(0, 10);
    if (this.warnedDay === day) return;
    this.warnedDay = day;
    this.deps.log.warn("Der Ordner runs/ ist über der Obergrenze; die ältesten abgeschlossenen Läufe wurden gelöscht", {
      mb: Math.round(size / MB),
      limitMb: Math.round(limit / MB),
      afterMb: Math.round(after / MB),
      stillOver: after > limit,
    });
  }
}
