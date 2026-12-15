import type { Id, Logger, Project, ScmProvider, Task } from "@quine/plugin-sdk";
import { ciHeldSection, type CiProposalInput } from "./ci-hold.js";
import { headKey, type CiRepair, type ConflictFix } from "./ci-repair.js";
import type { ReviewAgent } from "./review-agent.js";
import type { PrGroupStore } from "./pr-groups.js";
import { latestPullRequest, type PullRequestRef, type ScmRegistry, type ScmEntry } from "./pull-requests.js";
import { REGISTRY, type BoolSettingDef, type IntSettingDef, type SettingsService } from "./settings.js";
import type { TaskService } from "./task-service.js";
import { neutralize, withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";
import type { FixOutcome } from "./worker-service.js";

/**
 * Merge-Konflikte im eigenen Pull Request selbst lösen (Entscheidung 0027, Baustein A) und Ergebnisse von Nachbesserungen ohne Push.
 *
 * `evaluate` läuft bei jeder Abfrage eines offenen PR von Quine in `in-review` (nach Review und CI, siehe `PullRequests`) und
 * bekommt `mergeable` aus `getPullRequest`. Bei `mergeable === false` und eingeschaltetem `conflicts.autoResolve` wird einmal je
 * Kopf-Commit des PR ein Nachbesserungs-Job (`fix.kind = "conflict"`) eingestellt, solange `fix.maxRuns` reicht. Den Kopf-Commit
 * liefert `getChecks` (ohne die Methode im SCM-Plugin löst nichts aus). Ist der PR mit demselben Kopf nach einem Lauf weiter nicht
 * mergebar, gibt es keinen neuen Versuch, sondern einmal einen Kommentar „bitte ansehen“. Ein neuer Kopf darf wieder einen Versuch auslösen.
 *
 * Merker (`conflictHeads`, `fixRuns`, `pendingFix`) stehen in `ci.json` (Besitzer: `CiRepair`); erst der Merker, dann die Aktion.
 */

const MAX_RUNS = REGISTRY.find((e): e is IntSettingDef => e.key === "fix.maxRuns" && e.type === "int");
const FREE_CLEAN = REGISTRY.find((e): e is BoolSettingDef => e.key === "fix.freeCleanMerges" && e.type === "bool");
const AUTO_RESOLVE = REGISTRY.find((e): e is BoolSettingDef => e.key === "conflicts.autoResolve" && e.type === "bool");

type Checking = ScmProvider & Required<Pick<ScmProvider, "getChecks">>;
const hasChecks = (scm: ScmProvider): scm is Checking => typeof scm.getChecks === "function";

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));
/** Ein Pfad oder Name aus fremder Hand für einen Kommentar: eine Zeile, ohne Backticks, entschärft, gekürzt */
const inline = (text: string, max: number): string => neutralize(text.replace(/[`\r\n]/g, " ")).slice(0, max);

export interface ConflictsDeps {
  uow: UnitOfWork;
  ci: Pick<CiRepair, "taskState" | "updateTask" | "queueFix" | "afterNoChange" | "refundRun">;
  settings: Pick<SettingsService, "resolve">;
  scm: Pick<ScmRegistry, "get">;
  log: Logger;
  /** PR-Gruppen (Entscheidung 0039, Baustein B): Ergebnisse von Nachbesserungen mit `fix.repoId` gehören in den PR dieses Repos */
  groups?: Pick<PrGroupStore, "get">;
}

/** Kommentar im PR, wenn der Lauf verworfen wurde, weil sich der Branch bewegt hat */
export const BRANCH_MOVED_TEXT = "Der Branch wurde inzwischen geändert; mein Lauf wurde verworfen. Bei Bedarf `/quine …` oder die CI-Reparatur übernimmt.";

export class Conflicts {
  private tasks: Pick<TaskService, "requestChanges"> | undefined;
  /** Offene Review-Befunde (`fix.reviewFirst`): erst nachbessern, dann den Konflikt lösen; Hinweis bei erreichter Grenze; ohne: nichts davon */
  private review: Pick<ReviewAgent, "fixOpenFindings" | "unaddressedNote"> | undefined;

  constructor(private readonly deps: ConflictsDeps) {}

  /** `TaskService` entsteht nach diesem Objekt (für den Rückfall `needs-plan` → `changes-requested`). */
  setTasks(tasks: Pick<TaskService, "requestChanges"> | undefined): void {
    this.tasks = tasks;
  }

  /** `ReviewAgent` entsteht nach diesem Objekt (kein Zyklus). */
  setReview(review: Pick<ReviewAgent, "fixOpenFindings" | "unaddressedNote"> | undefined): void {
    this.review = review;
  }

  // ---- Auslöser ---------------------------------------------------------------

  /** Wertet `mergeable` eines offenen PR aus. Fehler des SCM werfen (der Aufrufer warnt, die nächste Abfrage versucht es erneut). */
  async evaluate(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable: boolean | undefined, repoId?: string): Promise<void> {
    const scm = entry.scm;
    if (!hasChecks(scm)) return; // ohne Kopf-Commit kein Merker
    const current = await this.deps.uow.read.tasks.get(task.id);
    if (current?.status !== "in-review") return;
    const state = await this.deps.ci.taskState(task.id);
    const pending = state?.pendingFix?.kind === "conflict" && state.pendingFix.repoId === repoId ? state.pendingFix : undefined;
    if (mergeable !== false && !pending) return; // unbekannt (Hoster rechnet noch) oder mergebar: nichts tun

    const { headSha } = await scm.getChecks(project.repoUrl, pr.number);
    // Der Auftrag war beschlossen, die Umstellung nach `queued` kam nicht an (Absturz dazwischen): nachholen.
    if (pending && pending.headSha === headSha) {
      await this.deps.ci.queueFix(task.id, pending);
      return;
    }
    if (mergeable !== false) return;
    if (AUTO_RESOLVE && !this.deps.settings.resolve(AUTO_RESOLVE, project.id).value) return;

    const hk = headKey(headSha, repoId);
    const seen = state?.conflictHeads[hk];
    if (seen === "commented") return;
    if (seen === "requested") {
      // Ein Lauf für diesen Kopf gab es schon (nichts zu tun oder nicht gelöst): kein neuer Versuch.
      await this.comment(scm, task, project, pr, hk, `Der Pull Request hat weiter Konflikte mit \`${inline(entry.defaultBase, 100)}\` (Commit ${headSha.slice(0, 12)}), die Quine nicht selbst lösen konnte. Bitte ansehen.`);
      return;
    }

    const max = MAX_RUNS ? this.deps.settings.resolve(MAX_RUNS, project.id).value : 6;
    const runs = state?.fixRuns ?? 0;
    if (runs >= max) {
      const note = (await this.review?.unaddressedNote(task.id, project.id)) ?? "";
      await this.comment(scm, task, project, pr, hk, `Der Pull Request hat Konflikte mit \`${inline(entry.defaultBase, 100)}\` (Commit ${headSha.slice(0, 12)}), aber die Obergrenze für automatische Nachbesserungen (${max}) ist erreicht. Bitte ansehen.${note}`);
      return;
    }

    // `fix.reviewFirst`: Steht ein wichtiger Befund offen, wird er zuerst nachbessert; der Konflikt wird danach auf dem neuen Kopf gelöst
    // (meist ohne Konfliktstellen, damit ohne Zählung). Der Kopf bekommt keinen Merker: Nach dem Push wertet die nächste Abfrage neu aus.
    if (repoId === undefined && this.review && (await this.review.fixOpenFindings(task, project, headSha))) {
      this.deps.log.info("Pull Request hat Konflikte und offene Review-Befunde: erst der Befund wird nachgebessert", { taskId: task.id, commit: headSha.slice(0, 12) });
      return;
    }

    const fix: ConflictFix = { kind: "conflict", ...(repoId === undefined ? {} : { repoId }), attempt: runs + 1, headSha, base: entry.defaultBase };
    await this.deps.ci.updateTask(task.id, (t) => {
      t.conflictHeads[hk] = "requested";
      t.fixRuns += 1;
      t.runsByKind.conflict += 1;
      t.pendingFix = fix;
    });
    this.deps.log.info("Pull Request hat Konflikte: Nachbesserungs-Job wird eingestellt", { taskId: task.id, versuch: fix.attempt, von: max, commit: headSha.slice(0, 12) });
    await this.deps.ci.queueFix(task.id, fix);
  }

  /**
   * Ein Konfliktlauf hat main ohne Konfliktstellen eingemergt (`mergedClean` im Ergebnis des Workers): Mit `fix.freeCleanMerges` zählt er
   * nicht gegen `fix.maxRuns`. Gilt auch für das Nachziehen eines veralteten Branches (`StaleBranch`, derselbe Lauf). Idempotent je Kopf.
   */
  async refundCleanMerge(taskId: Id, fix: { kind: string; headSha: string; repoId?: string | undefined }): Promise<void> {
    if (fix.kind !== "conflict") return;
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task) return;
    if (!FREE_CLEAN || !this.deps.settings.resolve(FREE_CLEAN, task.projectId).value) return;
    if (await this.deps.ci.refundRun(taskId, fix)) this.deps.log.info("Konfliktlauf ohne Konfliktstellen zählt nicht gegen fix.maxRuns", { taskId, commit: fix.headSha.slice(0, 12) });
  }

  /** Erst der Merker, dann der Kommentar; scheitert er, wird der Merker zurückgenommen (die nächste Abfrage versucht es erneut). */
  private async comment(scm: ScmProvider, task: Task, project: Project, pr: PullRequestRef, headKeyValue: string, text: string): Promise<void> {
    const before = (await this.deps.ci.taskState(task.id))?.conflictHeads[headKeyValue];
    await this.deps.ci.updateTask(task.id, (t) => {
      t.conflictHeads[headKeyValue] = "commented";
    });
    try {
      await scm.comment(project.repoUrl, pr.number, withMarker(text, "fix", task.id));
    } catch (error) {
      await this.deps.ci
        .updateTask(task.id, (t) => {
          if (before === undefined) delete t.conflictHeads[headKeyValue];
          else t.conflictHeads[headKeyValue] = before;
        })
        .catch(() => undefined);
      throw error;
    }
  }

  /** PR, zu dem eine Nachbesserung gehört: bei `repoId` der des Mitglieds der Gruppe, sonst der jüngste PR der Aufgabe */
  private async prFor(task: Task, project: Project, repoId: string | undefined): Promise<{ entry: ScmEntry; repoUrl: string; number: number } | undefined> {
    if (repoId !== undefined && this.deps.groups) {
      const member = (await this.deps.groups.get(task))?.members.find((m) => m.repoId === repoId);
      const entry = member ? this.deps.scm.get(member.scmPlugin) : undefined;
      return member && entry ? { entry, repoUrl: member.repoUrl, number: member.number } : undefined;
    }
    const entry = this.deps.scm.get(project.scmPlugin);
    const pr = latestPullRequest(await this.deps.uow.read.runs.list({ taskId: task.id }));
    return entry && pr ? { entry, repoUrl: project.repoUrl, number: pr.number } : undefined;
  }

  // ---- Ergebnis ohne Push -----------------------------------------------------

  /** Auftrag per Kommentar ohne nötige Änderung: Statt still zu enden, antwortet Quine im PR mit der Zusammenfassung des Agenten. */
  private async answerWithoutChange(taskId: Id, summary: string | undefined, kind: "feedback" | "review-agent" = "feedback", repoId?: string): Promise<void> {
    const read = this.deps.uow.read;
    const task = await read.tasks.get(taskId);
    const project = task ? await read.projects.get(task.projectId) : undefined;
    const target = task && project ? await this.prFor(task, project, repoId) : undefined;
    if (!task || !project || !target) return;
    const detail = summary !== undefined && summary.trim() !== "" ? `\n\n${neutralize(summary.trim()).slice(0, 4000)}` : "";
    await target.entry.scm.comment(target.repoUrl, target.number, withMarker(`${kind === "review-agent" ? "Befunde des Review-Agenten geprüft" : "Auftrag aus dem Pull Request geprüft"}: Es war keine Änderung nötig, es wurde nichts gepusht.${detail}`, "fix", taskId));
  }

  /** Zurückgehaltene CI-Dateien (Entscheidung 0045): Vorschlag als Kommentar im offenen PR; Fehler nur als Warnung, die Folgen laufen weiter */
  private async commentCiProposal(taskId: Id, proposal: CiProposalInput, repoId?: string): Promise<void> {
    try {
      const read = this.deps.uow.read;
      const task = await read.tasks.get(taskId);
      const project = task ? await read.projects.get(task.projectId) : undefined;
      const target = task && project ? await this.prFor(task, project, repoId) : undefined;
      if (!target) return;
      await target.entry.scm.comment(target.repoUrl, target.number, withMarker(ciHeldSection(proposal), "ci-held", taskId));
    } catch (error) {
      this.deps.log.warn("Vorschlag zu zurückgehaltenen CI-Dateien konnte nicht in den PR kommentiert werden", { taskId, message: message(error) });
    }
  }

  /**
   * Der Hoster hat den Push abgelehnt, weil der PR-Branch inzwischen neuere Commits hat: Der Lauf ist verworfen (kein Force, kein Rebase).
   * Nur ein Kommentar im PR. Der Kopf wird nicht als `commented` markiert und kein Zähler erhöht: CI-Reparatur und Konfliktlauf laufen
   * auf dem neuen Kopf ganz normal weiter.
   */
  private async answerBranchMoved(taskId: Id, repoId?: string): Promise<void> {
    this.deps.log.info("Lauf verworfen: der PR-Branch hat sich bewegt", { taskId });
    const read = this.deps.uow.read;
    const task = await read.tasks.get(taskId);
    const project = task ? await read.projects.get(task.projectId) : undefined;
    const target = task && project ? await this.prFor(task, project, repoId) : undefined;
    if (!task || !project || !target) return;
    await target.entry.scm.comment(target.repoUrl, target.number, withMarker(BRANCH_MOVED_TEXT, "fix", taskId));
  }

  /**
   * Folgen eines Nachbesserungs-Jobs ohne Push (nach dem Abschluss des Jobs; Fehler wirft der Aufrufer nur als Warnung):
   * `up-to-date`: nichts (bei Aufträgen per Kommentar eine Antwort im PR); `unresolved`: Kommentar mit den Konfliktdateien; `needs-plan`: Kommentar und `changes-requested`.
   */
  async reportOutcome(input: { taskId: Id; fix?: { kind: "ci" | "conflict" | "feedback" | "review-agent"; repoId?: string | undefined; headSha: string; attempt: number; base?: string }; outcome: FixOutcome; summary?: string | undefined; ciProposal?: CiProposalInput }): Promise<void> {
    const { taskId, fix, outcome } = input;
    if (outcome.kind === "branch-moved") {
      await this.answerBranchMoved(taskId, fix?.repoId);
      return;
    }
    if (!fix) return;
    if (outcome.kind === "up-to-date") {
      this.deps.log.info("Nachbesserung ohne Änderung (nichts zu tun)", { taskId, kind: fix.kind });
      if (input.ciProposal) await this.commentCiProposal(taskId, input.ciProposal, fix.repoId);
      if (fix.kind === "feedback" || fix.kind === "review-agent") await this.answerWithoutChange(taskId, input.summary, fix.kind, fix.repoId);
      // CI-Reparatur ohne Änderung: kein Fehlschlag; die CI wird einmal neu gestartet, das Ergebnis steht danach in PR und Ticket.
      if (fix.kind === "ci") await this.deps.ci.afterNoChange(taskId, fix);
      return;
    }
    if (outcome.kind === "needs-plan") {
      // Die Begründung stammt von einem Agenten, der fremden Text gelesen hat: entschärft und begrenzt. `requestChanges` kommentiert im PR.
      const text = neutralize(outcome.text.trim()).slice(0, 2000);
      await this.tasks?.requestChanges(taskId, `Die Nachbesserung geht über den freigegebenen Plan hinaus: ${text}`, "fix");
      return;
    }
    const read = this.deps.uow.read;
    const task = await read.tasks.get(taskId);
    const project = task ? await read.projects.get(task.projectId) : undefined;
    const target = task && project ? await this.prFor(task, project, fix.repoId) : undefined;
    if (!task || !project || !target) return;
    const shown = outcome.files.slice(0, 30).map((f) => `\`${inline(f, 200)}\``);
    const more = outcome.files.length > shown.length ? `, … und ${outcome.files.length - shown.length} weitere` : "";
    const files = shown.length > 0 ? ` Konfliktdateien: ${shown.join(", ")}${more}.` : "";
    const base = fix.base === undefined ? "dem Ziel-Branch" : `\`${inline(fix.base, 100)}\``;
    const reason = outcome.reason.trim() === "" ? "" : ` Grund: ${neutralize(outcome.reason.replace(/\s+/g, " ").trim()).slice(0, 300)}`;
    const text = `Der Konflikt mit ${base} konnte nicht automatisch gelöst werden (Commit ${fix.headSha.slice(0, 12)}), es wurde nichts gepusht.${files}${reason} Bitte ansehen.`;
    // Für diesen Kopf gibt es danach keinen weiteren Kommentar „bitte ansehen“.
    await this.deps.ci.updateTask(taskId, (t) => {
      t.conflictHeads[headKey(fix.headSha, fix.repoId)] = "commented";
    });
    await target.entry.scm.comment(target.repoUrl, target.number, withMarker(text, "fix", taskId));
  }
}
