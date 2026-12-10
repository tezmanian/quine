import type { Logger, Project, Run, ScmProvider, Task } from "@quine/plugin-sdk";
import type { ScmRegistry } from "./pull-requests.js";
import { REGISTRY, type BoolSettingDef, type IntSettingDef, type SettingsService } from "./settings.js";
import type { UnitOfWork } from "./unit.js";

/**
 * Sicherungs-Branches `quine-wip/<taskId>` aufräumen (Entscheidung 0031).
 *
 * Einmal kurz nach dem Start und dann alle 24 Stunden (Sache von `quine.ts`) geht `run` durch die Repos der Projekte, listet die
 * Branches `quine-wip/*` und löscht die, die nicht mehr gebraucht werden:
 *  - Aufgabe `done`/`cancelled`/`rejected`: nach `snapshot.retentionDays` Tagen seit dem Statuswechsel (`updatedAt`);
 *  - Aufgabe `failed`: nach `snapshot.retentionDaysFailed` Tagen (sie lässt sich neu starten, ein Neustart ändert `updatedAt`);
 *  - ohne Aufgabe (verwaist): wenn der letzte Commit älter als `snapshot.retentionDays` Tage ist; ohne Datum nie;
 *  - alle anderen Zustände nie, und nie, solange für die Aufgabe ein Lauf wartet, läuft oder pausiert ist.
 * `snapshot.cleanup = aus` (je Projekt) löscht nichts. Ungültige Branch-Namen werden übersprungen.
 *
 * Fehler beim Listen oder Löschen sind Warnungen (einmal je Branch und Tag), ändern keine Aufgabe und stoppen die übrigen Branches.
 * Hoster-Aufrufe laufen nie in einer Datenbank-Transaktion.
 */

const DAY_MS = 24 * 60 * 60_000;
export const WIP_PREFIX = "quine-wip/";
/** Erster Durchlauf kurz nach dem Start, danach alle 24 Stunden. */
export const WIP_CLEANUP_DELAY_MS = 60_000;
export const WIP_CLEANUP_INTERVAL_MS = DAY_MS;
/** Wie im Plugin und im Worker (`assertWipRef`): nur so ein Name wird je gelöscht. */
const WIP_BRANCH = /^quine-wip\/([A-Za-z0-9][A-Za-z0-9_-]{0,99})$/;
const FINAL_STATES: readonly Task["status"][] = ["done", "cancelled", "rejected"];
const BUSY_RUNS: readonly Run["status"][] = ["queued", "running", "limit-paused"];

const find = <T extends IntSettingDef | BoolSettingDef>(key: string, type: T["type"]): T => {
  const def = REGISTRY.find((e) => e.key === key && e.type === type);
  if (!def) throw new Error(`Einstellung ${key} fehlt im Register`);
  return def as T;
};
const DAYS = find<IntSettingDef>("snapshot.retentionDays", "int");
const DAYS_FAILED = find<IntSettingDef>("snapshot.retentionDaysFailed", "int");
const CLEANUP = find<BoolSettingDef>("snapshot.cleanup", "bool");

export interface WipCleanupDeps {
  uow: UnitOfWork;
  settings: Pick<SettingsService, "resolve">;
  scm: Pick<ScmRegistry, "get">;
  now: () => Date;
  log: Logger;
  reportError: (error: unknown, source: string) => void;
}

type CleanupScm = ScmProvider & Required<Pick<ScmProvider, "deleteBranch" | "listBranches">>;

export class WipCleanup {
  private readonly warnedPlugins = new Set<string>();
  /** Merkliste der Warnungen: Schlüssel → Tag (UTC), an dem zuletzt gewarnt wurde. */
  private readonly warned = new Map<string, string>();
  private running = false;

  constructor(private readonly deps: WipCleanupDeps) {}

  /** Ein Durchlauf; gibt die gelöschten Branches zurück (`<repoUrl> <branch>`). Läuft nie doppelt. */
  async run(): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    const deleted: string[] = [];
    try {
      const projects = await this.deps.uow.read.projects.list();
      const groups = new Map<string, Project[]>();
      for (const p of projects) {
        const key = `${p.scmPlugin}\n${p.repoUrl}`;
        groups.set(key, [...(groups.get(key) ?? []), p]);
      }
      for (const group of groups.values()) {
        try {
          deleted.push(...(await this.runRepo(group)));
        } catch (error) {
          this.deps.reportError(error, "wip-cleanup");
        }
      }
    } finally {
      this.running = false;
    }
    return deleted;
  }

  private async runRepo(group: Project[]): Promise<string[]> {
    const first = group[0];
    if (!first) return [];
    const { repoUrl } = first;
    // Ist das Aufräumen für ein Projekt des Repos aus, wird für verwaiste Branches nichts gelöscht; Branches von Aufgaben
    // folgen den Einstellungen ihres Projekts.
    const entry = this.deps.scm.get(first.scmPlugin);
    if (!entry) return [];
    const scm = entry.scm;
    if (!scm.deleteBranch || !scm.listBranches) {
      if (!this.warnedPlugins.has(first.scmPlugin)) {
        this.warnedPlugins.add(first.scmPlugin);
        this.deps.log.warn("Sicherungs-Branches werden nicht aufgeräumt: das SCM-Plugin kann keine Branches löschen oder auflisten", { plugin: first.scmPlugin });
      }
      return [];
    }
    const cleanup = scm as CleanupScm;
    if (group.every((p) => !this.deps.settings.resolve(CLEANUP, p.id).value)) return [];

    let branches: { name: string; committedAt?: string }[];
    try {
      branches = await cleanup.listBranches(repoUrl, WIP_PREFIX);
    } catch (error) {
      this.warnOnce(`list\n${repoUrl}`, "Sicherungs-Branches konnten nicht aufgelistet werden", { repo: repoUrl, error: errorText(error) });
      return [];
    }

    // Aufgaben aller Projekte mit gleichem Plugin und gleicher repoUrl: ein Branch gilt nur ohne Aufgabe in allen als verwaist.
    const tasks = new Map<string, Task>();
    for (const p of group) for (const t of await this.deps.uow.read.tasks.list({ projectId: p.id })) tasks.set(t.id, t);
    const now = this.deps.now().getTime();
    const deleted: string[] = [];

    for (const branch of branches) {
      const m = WIP_BRANCH.exec(branch.name);
      if (!m?.[1]) continue; // nie löschen, was nicht genau so aussieht
      const taskId = m[1];
      try {
        const decision = await this.decide(taskId, tasks.get(taskId), group, branch.committedAt, now);
        if (!decision) continue;
        try {
          await cleanup.deleteBranch(repoUrl, branch.name);
        } catch (error) {
          this.warnOnce(`delete\n${repoUrl}\n${branch.name}`, "Sicherungs-Branch konnte nicht gelöscht werden", { repo: repoUrl, branch: branch.name, taskId, error: errorText(error) });
          continue;
        }
        deleted.push(`${repoUrl} ${branch.name}`);
        this.deps.log.info("Sicherungs-Branch gelöscht", { repo: repoUrl, branch: branch.name, taskId, reason: decision });
      } catch (error) {
        this.deps.reportError(error, "wip-cleanup");
      }
    }
    return deleted;
  }

  /** Grund zum Löschen oder `undefined` (behalten). */
  private async decide(taskId: string, task: Task | undefined, group: Project[], committedAt: string | undefined, now: number): Promise<string | undefined> {
    const { settings } = this.deps;
    if (!task) {
      // Verwaist: Einstellungen des Repos – gelöscht wird nur, wenn alle Projekte aufräumen, mit der längsten Frist.
      if (group.some((p) => !settings.resolve(CLEANUP, p.id).value)) return undefined;
      const days = Math.max(...group.map((p) => settings.resolve(DAYS, p.id).value));
      const at = committedAt === undefined ? Number.NaN : Date.parse(committedAt);
      if (Number.isNaN(at) || now - at < days * DAY_MS) return undefined;
      // Eine Aufgabe könnte nach dem Listen angelegt worden sein: kein Lauf mit dieser ID darf offen sein.
      if (await this.busy(taskId)) return undefined;
      return `keine Aufgabe, letzter Commit vor mindestens ${days} Tagen`;
    }
    if (!settings.resolve(CLEANUP, task.projectId).value) return undefined;
    const isFailed = task.status === "failed";
    if (!isFailed && !FINAL_STATES.includes(task.status)) return undefined;
    const days = settings.resolve(isFailed ? DAYS_FAILED : DAYS, task.projectId).value;
    const since = Date.parse(task.updatedAt);
    if (Number.isNaN(since) || now - since < days * DAY_MS) return undefined;
    if (await this.busy(taskId)) return undefined;
    return `Aufgabe ${task.status} seit mindestens ${days} Tagen`;
  }

  private async busy(taskId: string): Promise<boolean> {
    const runs = await this.deps.uow.read.runs.list({ taskId });
    return runs.some((r) => BUSY_RUNS.includes(r.status));
  }

  private warnOnce(key: string, message: string, fields: Record<string, unknown>): void {
    const day = this.deps.now().toISOString().slice(0, 10);
    if (this.warned.get(key) === day) return;
    this.warned.set(key, day);
    this.deps.log.warn(message, fields);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
