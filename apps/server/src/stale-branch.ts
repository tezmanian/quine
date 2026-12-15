import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Project, ScmProvider, Task } from "@quine/plugin-sdk";
import type { CiRepair, ConflictFix } from "./ci-repair.js";
import { headKey, latestRuns } from "./ci-repair.js";
import type { PullRequestRef, ScmEntry } from "./pull-requests.js";
import type { ReviewAgent } from "./review-agent.js";
import type { ReviewFeedbackIntake } from "./review-feedback.js";
import { REGISTRY, type BoolSettingDef, type ChoiceSettingDef, type IntSettingDef, type SettingsService } from "./settings.js";
import { neutralize, withMarker } from "./ticket-comment.js";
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

const REVIEW_FIRST_DEF = REGISTRY.find((e): e is BoolSettingDef => e.key === "fix.reviewFirst" && e.type === "bool");
const WAIT_DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "ci.noChecksWaitMinutes" && e.type === "int");

const taskSchema = z.object({
  /** Köpfe, zu denen schon ein Aktualisierungs-Lauf eingestellt wurde */
  heads: z.array(z.string()).default([]),
  /** Kopf, von dem aus zuletzt nachgezogen wurde; solange gesetzt, wartet der PR auf die CI des neuen Kopfs */
  from: z.string().optional(),
  /** Seit wann für den Kopf `head` (nach dem Nachziehen) keine Checks erscheinen (ISO-Zeit) */
  waitingSince: z.object({ head: z.string(), at: z.string() }).optional(),
  /** Köpfe, zu denen der Hinweis „keine Checks“ schon geschrieben wurde */
  noted: z.array(z.string()).default([]),
  /** Zuletzt beobachteter Stand nach dem Nachziehen (fehlt in älteren Dateien): wartet die CI des neuen Kopfs, oder blieb der Lauf ohne Push? */
  phase: z.enum(["waiting-ci", "failed"]).optional(),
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
  /** Nachgezogen, die CI des neuen Kopfs ist noch nicht grün (Checks existieren oder werden innerhalb der Frist erwartet) */
  | { kind: "waiting-ci"; headSha: string }
  /** Nachgezogen, aber für den neuen Kopf erscheinen nach der Frist keine Checks; Hinweis geschrieben, kein Warten mehr */
  | { kind: "no-checks"; headSha: string }
  /** Veraltet und der PR hat Konflikte: `Conflicts` löst sie (kein zweiter Job hier) */
  | { kind: "conflict"; headSha: string; behindBy: number }
  /** Veraltet, aber `fix.reviewFirst` ist an und ein wichtiger Befund (den ein Lauf bearbeiten würde; sonst Rückfall: kein Warten), eine beschlossene Nachbesserung oder ein /quine-Auftrag ist offen: erst das, dann main (`note`: Hinweis bei erreichter Grenze) */
  | { kind: "review-first"; headSha: string; behindBy: number; note: string };

/** Zustand für die Ansicht: Nachziehen läuft, der neue Kopf wartet auf die CI, oder das Nachziehen blieb ohne Push */
export type StaleState = "updating" | "waiting-ci" | "update-failed";

export interface StaleBranchDeps {
  ci: Pick<CiRepair, "taskState" | "updateTask" | "queueFix">;
  settings: Pick<SettingsService, "resolve">;
  dataDir: string;
  log: Logger;
  /** Uhr (Tests); Standard: Systemzeit */
  now?: () => Date;
}

export class StaleBranch {
  /** Offene Review-Befunde (`fix.reviewFirst`); ohne: kein Warten auf Befunde */
  private review: Pick<ReviewAgent, "blockingFindings" | "unaddressedNote"> | undefined;
  /** Offene /quine-Aufträge (`fix.reviewFirst`); ohne: kein Warten auf Aufträge */
  private orders: Pick<ReviewFeedbackIntake, "pendingOrders"> | undefined;
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private serial: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: StaleBranchDeps) {
    this.file = join(deps.dataDir, "stale-branch.json");
  }

  /** `ReviewAgent` entsteht nach diesem Objekt (kein Zyklus). */
  setReview(review: Pick<ReviewAgent, "blockingFindings" | "unaddressedNote"> | undefined): void {
    this.review = review;
  }

  setOrders(orders: Pick<ReviewFeedbackIntake, "pendingOrders"> | undefined): void {
    this.orders = orders;
  }

  mode(projectId: Id): UpdateBranchMode {
    return MODE_DEF ? (this.deps.settings.resolve(MODE_DEF, projectId).value as UpdateBranchMode) : "overlap";
  }

  /** Für die Ansicht ohne Hoster: läuft das Nachziehen, wartet der neue Kopf auf die CI, oder ist es gescheitert? (`phase` setzt die PR-Abfrage) */
  async stateOf(taskId: Id, status: Task["status"]): Promise<{ state: StaleState } | undefined> {
    const own = (await this.load()).tasks[taskId];
    if (own?.from === undefined) return undefined;
    // Der Lauf steht aus oder läuft (die Aufgabe ist dann nicht in `in-review`); danach wartet der neue Kopf auf die CI
    if (status === "queued" || status === "running") return { state: "updating" };
    const pending = (await this.deps.ci.taskState(taskId))?.pendingFix;
    if (pending?.kind === "conflict" && pending.headSha === own.from) return { state: "updating" };
    if (own.phase === "waiting-ci") return { state: "waiting-ci" };
    return own.phase === "failed" ? { state: "update-failed" } : undefined;
  }

  /** Prüft und stellt höchstens einen Lauf je Kopf ein. Fehler des Hosters werfen (der Aufrufer warnt). */
  evaluate(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable?: boolean, repoId?: string): Promise<StaleResult> {
    const run = this.serial.then(() => this.run(task, project, entry, pr, mergeable, repoId));
    this.serial = run.catch(() => undefined);
    return run;
  }

  private async run(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable: boolean | undefined, repoId?: string): Promise<StaleResult> {
    // Zustand je PR: bei Gruppen (mehrere Repos) je Aufgabe und Repo getrennt
    const sk = repoId === undefined ? task.id : `${task.id}:${repoId}`;
    const mode = this.mode(project.id);
    if (mode === "off") return { kind: "off" };
    const scm = entry.scm;
    let info: Staleness;
    if (hasStaleness(scm)) info = await scm.staleness(project.repoUrl, pr.number);
    else if (hasFreshness(scm)) info = { ...(await scm.commitsBehindBase(project.repoUrl, pr.number)), prFiles: [], mainFiles: [] };
    else return { kind: "unknown" };
    const { headSha, behindBy } = info;
    const own = (await this.load()).tasks[sk];

    // Ohne Dateilisten (Plugin ohne `staleness`) und bei abgeschnittenen Listen: konservativ „main ist weiter = veraltet“
    const conservative = !hasStaleness(scm) || info.truncated === true;
    const update = conservative ? behindBy > 0 : shouldUpdate(mode, behindBy, info.prFiles, info.mainFiles);
    if (!update) {
      // Aktuell oder ohne Überschneidung; ein früheres Nachziehen wartet noch auf die CI des neuen Kopfs
      return (await this.waitingCi(task, sk, scm, project, pr, headSha, own?.from, mergeable)) ?? { kind: "fresh", headSha };
    }

    const state = await this.deps.ci.taskState(task.id);
    if (own?.heads.includes(headSha)) {
      if (state?.pendingFix !== undefined) return { kind: "updating", headSha, behindBy };
      // Lauf beendet, Kopf unverändert: Nachziehen ohne Push
      if (own.from === headSha) await this.setPhase(sk, "failed");
      return { kind: "tried", headSha, behindBy };
    }
    const reviewFirst = this.reviewFirstOn(project.id);
    if (state?.pendingFix !== undefined) {
      if (reviewFirst) return { kind: "review-first", headSha, behindBy, note: "" };
      return { kind: "busy", headSha, behindBy };
    }
    // Konflikt: `Conflicts` löst ihn (ein Job je Kopf), hier kein zweiter Job
    if (mergeable === false) {
      await this.clearWaiting(sk);
      return { kind: "conflict", headSha, behindBy };
    }
    const max = MAX_RUNS_DEF ? this.deps.settings.resolve(MAX_RUNS_DEF, project.id).value : 6;
    const runs = state?.fixRuns ?? 0;
    // `fix.reviewFirst`: erst offene /quine-Aufträge und wichtige Befunde, dann main
    if (reviewFirst && this.orders && (await this.orders.pendingOrders(task.id)) > 0) return { kind: "review-first", headSha, behindBy, note: "" };
    if (reviewFirst && this.review) {
      const open = await this.review.blockingFindings(task.id, project.id);
      if (open.length > 0) {
        const note = runs >= max ? await this.review.unaddressedNote(task.id, project.id) : "";
        return { kind: "review-first", headSha, behindBy, note };
      }
    }
    if (runs >= max) return { kind: "limit", headSha, behindBy };
    const fix: ConflictFix = { kind: "conflict", ...(repoId === undefined ? {} : { repoId }), attempt: runs + 1, headSha, base: entry.defaultBase };
    // Erst die Merker, dann die Umstellung nach `queued`.
    await this.mutate((s) => {
      const t = (s.tasks[sk] ??= { heads: [], noted: [] });
      t.heads.push(headSha);
      t.from = headSha;
      delete t.phase;
    });
    await this.deps.ci.updateTask(task.id, (t) => {
      t.conflictHeads[headKey(headSha, repoId)] = "requested";
      t.fixRuns += 1;
      t.runsByKind.conflict += 1;
      t.pendingFix = fix;
    });
    this.deps.log.info("Pull Request veraltet, main wird nachgezogen", { taskId: task.id, hinter: behindBy, commit: headSha.slice(0, 12) });
    await this.deps.ci.queueFix(task.id, fix);
    return { kind: "updating", headSha, behindBy };
  }

  private reviewFirstOn(projectId: Id): boolean {
    return REVIEW_FIRST_DEF !== undefined && this.deps.settings.resolve(REVIEW_FIRST_DEF, projectId).value === true;
  }

  /**
   * Wartet der Kopf nach dem Nachziehen noch auf grüne CI? Sonst (grün, Konflikt, Frist ohne Checks oder nichts nachgezogen) wird der Merker gelöscht.
   * Bei Konflikt (`mergeable === false`) gibt es kein Warten: Checks kommen für einen Kopf mit Konflikt nie, `Conflicts` übernimmt.
   */
  private async waitingCi(task: Task, sk: string, scm: ScmProvider, project: Project, pr: PullRequestRef, headSha: string, from: string | undefined, mergeable: boolean | undefined): Promise<StaleResult | undefined> {
    const taskId = sk;
    if (from === undefined) return undefined;
    if (mergeable === false) {
      await this.clearWaiting(taskId);
      return undefined;
    }
    if (from === headSha) {
      // Der Kopf hat sich nicht bewegt: der Lauf steht noch aus, oder er hat nichts geändert
      if ((await this.deps.ci.taskState(task.id))?.pendingFix !== undefined) return { kind: "updating", headSha, behindBy: 0 };
      // Der Lauf ist beendet, ohne dass ein neuer Kopf gepusht wurde: nicht „CI läuft“, sondern gescheitert
      await this.setPhase(taskId, "failed");
      return undefined;
    } else {
      if (typeof scm.getChecks !== "function") {
        await this.setPhase(taskId, "waiting-ci");
        return { kind: "waiting-ci", headSha };
      }
      const checks = await scm.getChecks(project.repoUrl, pr.number);
      const runs = checks.headSha === headSha ? latestRuns(checks.runs) : [];
      if (runs.length === 0) {
        const expired = await this.noChecksExpired(taskId, project, headSha);
        if (!expired) {
          await this.setPhase(taskId, "waiting-ci");
          return { kind: "waiting-ci", headSha };
        }
        await this.noteNoChecks(task, sk, scm, project, pr, headSha, expired);
        await this.clearWaiting(taskId);
        return { kind: "no-checks", headSha };
      }
      // Läuft noch ein Check: warten. Sind alle fertig (grün oder rot), entfällt der Hinweis; Rot zeigt der CI-Pfad, Auto-Merge prüft die CI selbst.
      if (runs.some((r) => r.status !== "completed")) {
        await this.setPhase(taskId, "waiting-ci");
        return { kind: "waiting-ci", headSha };
      }
    }
    await this.clearWaiting(taskId);
    return undefined;
  }

  private async setPhase(taskId: Id, phase: "waiting-ci" | "failed"): Promise<void> {
    if ((await this.load()).tasks[taskId]?.phase === phase) return;
    await this.mutate((s) => {
      const x = s.tasks[taskId];
      if (x) x.phase = phase;
    });
  }

  private async clearWaiting(taskId: Id): Promise<void> {
    const t = (await this.load()).tasks[taskId];
    if (t?.from === undefined && t?.waitingSince === undefined && t?.phase === undefined) return;
    await this.mutate((s) => {
      const x = s.tasks[taskId];
      if (x) {
        delete x.from;
        delete x.waitingSince;
        delete x.phase;
      }
    });
  }

  /** Setzt beim ersten Mal den Fristbeginn für den Kopf; gibt die Wartezeit in Minuten zurück, wenn die Frist abgelaufen ist, sonst `undefined`. */
  private async noChecksExpired(taskId: Id, project: Project, headSha: string): Promise<number | undefined> {
    const now = (this.deps.now ?? (() => new Date()))();
    const since = (await this.load()).tasks[taskId]?.waitingSince;
    if (since?.head !== headSha) {
      await this.mutate((s) => {
        const t = (s.tasks[taskId] ??= { heads: [], noted: [] });
        t.waitingSince = { head: headSha, at: now.toISOString() };
      });
      return undefined;
    }
    const minutes = WAIT_DEF ? this.deps.settings.resolve(WAIT_DEF, project.id).value : 30;
    const waited = Math.floor((now.getTime() - Date.parse(since.at)) / 60_000);
    return waited >= minutes ? waited : undefined;
  }

  /** Einmal je Kopf: erst der Merker, dann der Kommentar; scheitert er, wird der Merker zurückgenommen. */
  private async noteNoChecks(task: Task, sk: string, scm: ScmProvider, project: Project, pr: PullRequestRef, headSha: string, minutes: number): Promise<void> {
    if ((await this.load()).tasks[sk]?.noted.includes(headSha)) return;
    await this.mutate((s) => {
      const t = (s.tasks[sk] ??= { heads: [], noted: [] });
      t.noted.push(headSha);
    });
    const text = neutralize(`Keine Checks für Commit ${headSha.slice(0, 12)} seit ${minutes} Minuten; Workflows deaktiviert oder Konflikt? Bitte ansehen.`);
    try {
      await scm.comment(project.repoUrl, pr.number, withMarker(text, "fix", task.id));
    } catch (error) {
      await this.mutate((s) => {
        const t = s.tasks[sk];
        if (t) t.noted = t.noted.filter((h) => h !== headSha);
      }).catch(() => undefined);
      throw error;
    }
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
