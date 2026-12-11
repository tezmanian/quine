import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Project, ScmProvider, Task } from "@quine/plugin-sdk";
import type { CiRepair, ConflictFix } from "./ci-repair.js";
import { latestRuns } from "./ci-repair.js";
import type { PullRequestRef, ScmEntry } from "./pull-requests.js";
import { REGISTRY, type ChoiceSettingDef, type IntSettingDef, type SettingsService } from "./settings.js";
import { shouldUpdate, type UpdateBranchMode } from "./stale.js";

/**
 * Veraltete Pull Requests nachziehen (`merge.updateBranch`).
 *
 * `evaluate` läuft bei jeder Abfrage eines offenen PR in `in-review` (unabhängig von `merge.auto`). Ist der PR veraltet (siehe `stale.ts`),
 * stellt es genau einen Aktualisierungs-Lauf je Kopf ein (`fix.kind = "conflict"`: der Worker führt den Standard-Branch ohne Agent in den
 * Branch ein, ein Merge-Commit, kein Force-Push; bei Konflikten löst der Agent sie). Erst der Merker, dann `queueFix`. Der Lauf zählt bei
 * `fix.maxRuns` mit. Danach gilt der PR als „wartet auf CI“, bis die CI des neuen Kopfs grün ist.
 */

const MODE_DEF = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "merge.updateBranch" && e.type === "choice");
const MAX_RUNS_DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "fix.maxRuns" && e.type === "int");

/** Zusatz des GitHub-Plugins außerhalb des SDK (siehe inbox/2026-12-11-veraltete-prs-sdk.md) */
export interface Staleness {
  headSha: string;
  behindBy: number;
  /** Code-Dateien des PR seit der Merge-Basis */
  prFiles: string[];
  /** Dateien des Standard-Branchs seit der Merge-Basis */
  mainFiles: string[];
  /** Eine der Listen war abgeschnitten: konservativ als überschneidend werten */
  truncated?: boolean;
}
type StalenessProvider = { staleness(repoUrl: string, number: number): Promise<Staleness> };
type Freshness = { commitsBehindBase(repoUrl: string, number: number): Promise<{ headSha: string; behindBy: number }> };
const hasStaleness = (scm: ScmProvider): scm is ScmProvider & StalenessProvider => typeof (scm as Partial<StalenessProvider>).staleness === "function";
const hasFreshness = (scm: ScmProvider): scm is ScmProvider & Freshness => typeof (scm as Partial<Freshness>).commitsBehindBase === "function";

const taskSchema = z.object({
  /** Köpfe, zu denen schon ein Aktualisierungs-Lauf eingestellt wurde */
  heads: z.array(z.string()).default([]),
  /** Kopf, von dem aus zuletzt nachgezogen wurde; solange gesetzt, wartet der PR auf die CI des neuen Kopfs */
  from: z.string().optional(),
});
const stateSchema = z.object({ tasks: z.record(taskSchema).default({}) });
type State = z.infer<typeof stateSchema>;

export type StaleResult =
  /** `merge.updateBranch = off`: nichts geprüft */
  | { kind: "off" }
  /** Das SCM-Plugin kann den Abstand nicht prüfen */
  | { kind: "unknown" }
  /** Nicht veraltet (aktuell oder keine Überschneidung) */
  | { kind: "fresh"; headSha: string }
  /** Veraltet: Lauf eingestellt oder läuft/wartet für diesen Kopf */
  | { kind: "updating"; headSha: string; behindBy: number }
  /** Veraltet, der Lauf für diesen Kopf ist erledigt, ohne dass sich der Kopf bewegt hat */
  | { kind: "tried"; headSha: string; behindBy: number }
  /** Veraltet, aber eine andere Nachbesserung ist beschlossen */
  | { kind: "busy"; headSha: string; behindBy: number }
  /** Veraltet, die Obergrenze `fix.maxRuns` ist erreicht */
  | { kind: "limit"; headSha: string; behindBy: number }
  /** Nachgezogen, die CI des neuen Kopfs ist noch nicht grün */
  | { kind: "waiting-ci"; headSha: string };

export interface StaleBranchDeps {
  ci: Pick<CiRepair, "taskState" | "updateTask" | "queueFix">;
  settings: Pick<SettingsService, "resolve">;
  dataDir: string;
  log: Logger;
}

const SUCCESS = new Set(["success", "skipped", "neutral"]);

export class StaleBranch {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private serial: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: StaleBranchDeps) {
    this.file = join(deps.dataDir, "stale-branch.json");
  }

  mode(projectId: Id): UpdateBranchMode {
    return MODE_DEF ? (this.deps.settings.resolve(MODE_DEF, projectId).value as UpdateBranchMode) : "overlap";
  }

  /** Für die Ansicht ohne Hoster: läuft das Nachziehen, oder wartet der neue Kopf auf die CI? */
  async stateOf(taskId: Id, status: Task["status"]): Promise<{ state: "updating" | "waiting-ci" } | undefined> {
    const own = (await this.load()).tasks[taskId];
    if (own?.from === undefined) return undefined;
    // Der Lauf steht aus oder läuft (die Aufgabe ist dann nicht in `in-review`); danach wartet der neue Kopf auf die CI
    if (status === "queued" || status === "running") return { state: "updating" };
    const pending = (await this.deps.ci.taskState(taskId))?.pendingFix;
    return pending?.kind === "conflict" && pending.headSha === own.from ? { state: "updating" } : { state: "waiting-ci" };
  }

  /** Prüft und stellt höchstens einen Lauf je Kopf ein. Fehler des Hosters werfen (der Aufrufer warnt). */
  evaluate(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef): Promise<StaleResult> {
    const run = this.serial.then(() => this.run(task, project, entry, pr));
    this.serial = run.catch(() => undefined);
    return run;
  }

  private async run(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef): Promise<StaleResult> {
    const mode = this.mode(project.id);
    if (mode === "off") return { kind: "off" };
    const scm = entry.scm;
    let info: Staleness;
    if (hasStaleness(scm)) info = await scm.staleness(project.repoUrl, pr.number);
    else if (hasFreshness(scm)) info = { ...(await scm.commitsBehindBase(project.repoUrl, pr.number)), prFiles: [], mainFiles: [] };
    else return { kind: "unknown" };
    const { headSha, behindBy } = info;
    const own = (await this.load()).tasks[task.id];

    // Ohne Dateilisten (Plugin ohne `staleness`) und bei abgeschnittenen Listen: konservativ „main ist weiter = veraltet“
    const conservative = !hasStaleness(scm) || info.truncated === true;
    const update = conservative ? behindBy > 0 : shouldUpdate(mode, behindBy, info.prFiles, info.mainFiles);
    if (!update) {
      // Aktuell oder ohne Überschneidung; ein früheres Nachziehen wartet noch auf die CI des neuen Kopfs
      return (await this.waitingCi(task.id, scm, project, pr, headSha, own?.from)) ?? { kind: "fresh", headSha };
    }

    const state = await this.deps.ci.taskState(task.id);
    if (own?.heads.includes(headSha)) return state?.pendingFix !== undefined ? { kind: "updating", headSha, behindBy } : { kind: "tried", headSha, behindBy };
    if (state?.pendingFix !== undefined) return { kind: "busy", headSha, behindBy };
    const max = MAX_RUNS_DEF ? this.deps.settings.resolve(MAX_RUNS_DEF, project.id).value : 6;
    const runs = state?.fixRuns ?? 0;
    if (runs >= max) return { kind: "limit", headSha, behindBy };
    const fix: ConflictFix = { kind: "conflict", attempt: runs + 1, headSha, base: entry.defaultBase };
    // Erst die Merker, dann die Umstellung nach `queued`.
    await this.mutate((s) => {
      const t = (s.tasks[task.id] ??= { heads: [] });
      t.heads.push(headSha);
      t.from = headSha;
    });
    await this.deps.ci.updateTask(task.id, (t) => {
      t.conflictHeads[headSha] = "requested";
      t.fixRuns += 1;
      t.pendingFix = fix;
    });
    this.deps.log.info("Pull Request veraltet, main wird nachgezogen", { taskId: task.id, hinter: behindBy, commit: headSha.slice(0, 12) });
    await this.deps.ci.queueFix(task.id, fix);
    return { kind: "updating", headSha, behindBy };
  }

  /** Wartet der Kopf nach dem Nachziehen noch auf grüne CI? Sonst (grün oder nichts nachgezogen) wird der Merker gelöscht. */
  private async waitingCi(taskId: Id, scm: ScmProvider, project: Project, pr: PullRequestRef, headSha: string, from: string | undefined): Promise<StaleResult | undefined> {
    if (from === undefined) return undefined;
    if (from === headSha) {
      // Der Kopf hat sich nicht bewegt: der Lauf steht noch aus, oder er hat nichts geändert
      if ((await this.deps.ci.taskState(taskId))?.pendingFix !== undefined) return { kind: "updating", headSha, behindBy: 0 };
    } else {
      if (typeof scm.getChecks !== "function") return { kind: "waiting-ci", headSha };
      const checks = await scm.getChecks(project.repoUrl, pr.number);
      const runs = checks.headSha === headSha ? latestRuns(checks.runs) : [];
      const green = runs.length > 0 && runs.every((r) => r.status === "completed" && r.conclusion !== undefined && SUCCESS.has(r.conclusion));
      if (!green) return { kind: "waiting-ci", headSha };
    }
    await this.mutate((s) => {
      const t = s.tasks[taskId];
      if (t) delete t.from;
    });
    return undefined;
  }

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= readFile(this.file, "utf8")
      .then((text) => stateSchema.parse(JSON.parse(text)))
      .catch(() => stateSchema.parse({}))
      .then((s) => (this.state = s));
    return this.loading;
  }

  private mutate(fn: (state: State) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      fn(next);
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
