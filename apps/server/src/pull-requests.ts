import { isHostAllowed, type PluginHost } from "@quine/core";
import type { Id, Logger, Plan, Project, PullRequest, Run, ScmProvider, StorageProvider, Task } from "@quine/plugin-sdk";
import type { ReviewStats } from "./review-stats.js";
import type { Owners } from "./owners.js";
import type { QualityScorecard } from "./quality-scorecard.js";
import type { WorkerService } from "./worker-service.js";
import type { AutoMerge } from "./auto-merge.js";
import type { CiRepair } from "./ci-repair.js";
import type { StaleBranch } from "./stale-branch.js";
import type { Conflicts } from "./conflicts.js";
import type { ReviewFeedbackIntake } from "./review-feedback.js";
import type { ServerConfig } from "./config.js";
import { ApiError } from "./errors.js";
import { plainName } from "./quine-commands.js";
import { neutralize, withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";
import type { TaskWorkflow } from "./workflow.js";

/** Der Pull Request eines Laufs (`Run.pullRequest`). */
export type PullRequestRef = NonNullable<Run["pullRequest"]>;

/** Der letzte Pull Request einer Aufgabe: der des jüngsten Laufs, der einen hat (Lauf-IDs sind zeitlich sortiert). */
export function latestPullRequest(runs: readonly Run[]): PullRequestRef | undefined {
  const withPr = runs.filter((r) => r.pullRequest !== undefined).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return withPr.at(-1)?.pullRequest;
}

export interface ScmEntry {
  name: string;
  scm: ScmProvider;
  /** `permissions.network` des Plugins */
  network: readonly string[];
  /** Basis-Branch der Pull Requests (Konfiguration `defaultBase`, Standard `main`) */
  defaultBase: string;
}

/** Findet das SCM-Plugin eines Projekts im Plugin-Host. */
export class ScmRegistry {
  constructor(private readonly host: PluginHost) {}

  get(name: string): ScmEntry | undefined {
    const loaded = this.host.get(name);
    if (!loaded || loaded.manifest.extensionPoint !== "scm") return undefined;
    const base = loaded.config["defaultBase"];
    return {
      name,
      scm: loaded.instance as ScmProvider,
      network: loaded.permissions.network,
      defaultBase: typeof base === "string" && base !== "" ? base : "main",
    };
  }

  /**
   * Prüft beim Anlegen eines Projekts: Das SCM-Plugin muss geladen sein, und `repoUrl` muss eine `https`-Adresse auf einem
   * Host aus `permissions.network` des Plugins sein, in der Form, die das Plugin akzeptiert (Entscheidung 0011, Punkt 4).
   */
  async checkRepo(scmPlugin: string, repoUrl: string): Promise<void> {
    const entry = this.get(scmPlugin);
    if (!entry) throw new ApiError(400, "unknown_scm_plugin", `SCM-Plugin ${scmPlugin} ist nicht geladen (oder kein scm-Plugin)`);
    let url: URL;
    try {
      url = new URL(repoUrl);
    } catch {
      throw new ApiError(400, "invalid_repo_url", "repoUrl ist keine gültige URL");
    }
    if (url.protocol !== "https:") throw new ApiError(400, "invalid_repo_url", "repoUrl muss mit https:// beginnen");
    if (url.username !== "" || url.password !== "") throw new ApiError(400, "invalid_repo_url", "repoUrl darf keine Zugangsdaten enthalten");
    if (!isHostAllowed({ network: entry.network, spawn: [], secrets: [], filesystem: "none" }, url.hostname)) {
      throw new ApiError(400, "repo_host_not_allowed", `Der Host ${url.hostname} gehört nicht zu den Netzwerk-Hosts von ${scmPlugin} (${entry.network.join(", ")})`);
    }
    try {
      await entry.scm.cloneUrl(repoUrl);
    } catch (error) {
      throw new ApiError(400, "invalid_repo_url", firstLine(error instanceof Error ? error.message : String(error)));
    }
  }
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);

/** Titel des Pull Requests: erste Zeile des Aufgabentitels, höchstens 120 Zeichen (GitHub erlaubt 256). Auch für ältere Aufgaben mit langem Titel. */
export function pullRequestTitle(taskTitle: string): string {
  const line = firstLine(taskTitle.trim()).replace(/\s+/g, " ").trim();
  return line.length <= 120 ? line : `${line.slice(0, 119).trimEnd()}…`;
}

/** Text des Pull Requests (Entscheidung 0011, Punkt 2): Ziel, Plan, geänderte Dateien, Zusammenfassung des Agents, Hinweis. */
export function pullRequestBody(input: { task: Task; plan: Plan | undefined; files: readonly string[]; summary: string | undefined; warnings?: readonly string[] }): string {
  const { task, plan, files, summary } = input;
  const warnings = (input.warnings ?? []).map((w) => neutralize(w.replace(/\s+/g, " ").trim()).slice(0, 300)).filter((w) => w !== "").slice(0, 20);
  const parts: string[] = ["## Ziel", "", task.title];
  if (task.body.trim() !== "") parts.push("", task.body.trim());
  if (plan) {
    parts.push("", "## Plan", "", plan.summary);
    if (plan.steps.length > 0) parts.push("", ...plan.steps.map((s, i) => `${i + 1}. ${s}`));
  }
  if (files.length > 0) {
    const shown = files.slice(0, 100);
    parts.push("", "## Geänderte Dateien", "", ...shown.map((f) => `- \`${f.replace(/`/g, "'")}\``));
    if (files.length > shown.length) parts.push(`- … und ${files.length - shown.length} weitere`);
  }
  // Hinweise der Secret-Prüfung des Workers: nur Namen von Mustern und Pfade, nie ein Wert
  if (warnings.length > 0) parts.push("", "## Hinweise zur Secret-Prüfung", "", ...warnings.map((w) => `- ${w}`));
  if (summary !== undefined && summary.trim() !== "") parts.push("", "## Zusammenfassung des Agents", "", summary.trim());
  parts.push("", "---", `Erstellt von Quine, Aufgabe ${task.id}`);
  return parts.join("\n");
}

/** Zustände, in denen eine Aufgabe schon einen PR haben kann und der Abgleich ihn abfragt (alle nicht beendeten außer `new`, `triage`, `waiting-for-info`, `rejected`). In `failed` wird nur ein Merge ausgewertet. */
export const PR_POLL_STATUSES = ["planning", "awaiting-approval", "approved", "queued", "running", "in-review", "failed"] as const satisfies readonly Task["status"][];

export interface PullRequestDeps {
  uow: UnitOfWork;
  workflow: TaskWorkflow;
  scm: ScmRegistry;
  config: Pick<ServerConfig, "prPollMs">;
  log: Logger;
  reportError: (error: unknown, source: string) => void;
  /** Rote CI im PR selbst reparieren (Entscheidung 0022); ohne: wie bisher */
  ci?: Pick<CiRepair, "evaluate">;
  /** Änderungswünsche aus dem PR-Review übernehmen (Entscheidung 0022, Baustein B); ohne: wie bisher */
  review?: Pick<ReviewFeedbackIntake, "evaluate">;
  /** Merge-Konflikte selbst lösen (Entscheidung 0027, Baustein A); ohne: wie bisher */
  conflicts?: Pick<Conflicts, "evaluate">;
  /** Veraltete Pull Requests nachziehen (`merge.updateBranch`); ohne: wie bisher */
  stale?: Pick<StaleBranch, "evaluate">;
  /** Automatisch mergen (Entscheidung 0030) und die CI des Merge-Commits beobachten; ohne: wie bisher */
  autoMerge?: Pick<AutoMerge, "evaluate" | "observe">;
  /** Trefferquote der Reviews (Entscheidung 0033): Beobachtungsfenster nach dem Merge; ohne: nichts */
  stats?: Pick<ReviewStats, "noteMerged">;
  /** Zuständigkeit aus CODEOWNERS: bei `owners.mode = route` Review-Anfrage am PR (Kommentar mit Erwähnung); ohne: nichts */
  owners?: Pick<Owners, "requestReview">;
  /** Qualitäts-Scorecard: Kommentar im PR je Kopf und neuer Stand von main nach einem Merge; ohne: nichts */
  quality?: Pick<QualityScorecard, "comment" | "onMerged">;
}

/**
 * Pull Requests des Servers: öffnet (oder benutzt weiter) den PR nach einem gemeldeten Push und fragt in Phase 1 ohne
 * Webhooks alle `prPollMs` ab, ob offene PRs gemergt oder geschlossen wurden (Entscheidung 0011, Punkte 2 und 3).
 * Aufrufe an den Repo-Hoster laufen nie innerhalb einer Datenbank-Transaktion.
 */
export class PullRequests {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;

  /** Der Worker-Dienst bricht Läufe ab, wenn der PR beendet ist; er braucht selbst `openFor`, daher nachgereicht. */
  private worker: Pick<WorkerService, "cancelRuns"> | undefined;

  constructor(private readonly deps: PullRequestDeps) {}

  setWorker(worker: Pick<WorkerService, "cancelRuns"> | undefined): void {
    this.worker = worker;
  }

  /** Der Auto-Merge braucht `recordMerged` dieses Objekts und wird deshalb nachgereicht (Entscheidung 0030). */
  setAutoMerge(autoMerge: Pick<AutoMerge, "evaluate" | "observe"> | undefined): void {
    this.deps.autoMerge = autoMerge;
  }

  /**
   * Öffnet den Pull Request für einen gepushten Branch. Gibt es für die Aufgabe schon einen offenen (frühere Umsetzung,
   * z. B. nach `changes-requested`), wird er weiterbenutzt und kommentiert. Fehler des Hosters werden zu `ApiError` 422.
   */
  async openFor(input: {
    project: Project;
    task: Task;
    plan: Plan | undefined;
    previous: PullRequestRef | undefined;
    push: { branch: string; commit: string };
    files: readonly string[];
    summary: string | undefined;
    /** Hinweise der Secret-Prüfung (nur Namen und Pfade) */
    warnings?: readonly string[];
    /** Der Lauf war eine Nachbesserung auf dem PR-Branch (Entscheidung 0022: rote CI, 0027: Konflikt) */
    repair?: { kind: "ci" | "conflict" | "feedback" | "review-agent"; attempt: number; refs?: readonly { author: string; excerpt: string }[]; round?: number; rounds?: number };
  }): Promise<PullRequestRef> {
    const { project, task, push } = input;
    const entry = this.deps.scm.get(project.scmPlugin);
    if (!entry) throw new ApiError(422, "scm_unavailable", `SCM-Plugin ${project.scmPlugin} ist im Server nicht geladen`);
    try {
      if (input.previous) {
        const existing = await entry.scm.getPullRequest(project.repoUrl, input.previous.number).catch(() => undefined);
        if (existing?.state === "open") {
          // Die Zusammenfassung schrieb ein Agent, der fremden Text gelesen hat: entschärft und mit Markierung.
          if (input.repair?.kind === "conflict") {
            const text = `Konflikt mit ${neutralize(entry.defaultBase).slice(0, 100)} gelöst (Merge-Commit ${push.commit.slice(0, 12)}, Versuch ${input.repair.attempt}).${input.summary ? `\n\n${neutralize(input.summary.trim())}` : ""}`;
            await entry.scm.comment(project.repoUrl, existing.number, withMarker(text, "fix", task.id));
            return { number: existing.number, url: existing.url };
          }
          if (input.repair?.kind === "feedback") {
            // Verweis auf die Kommentare nur über Autor und Auszug (das SDK liefert keine Kommentar-URL).
            const refs = (input.repair.refs ?? []).map((r) => `- ${plainName(r.author)}: „${plainName(r.excerpt)}“`).join("\n");
            const text = `Auftrag aus dem Pull Request umgesetzt (Commit ${push.commit.slice(0, 12)}).${refs === "" ? "" : `\n\nAufträge von:\n${refs}`}${input.summary ? `\n\n${neutralize(input.summary.trim())}` : ""}`;
            await entry.scm.comment(project.repoUrl, existing.number, withMarker(text, "fix", task.id));
            return { number: existing.number, url: existing.url };
          }
          if (input.repair?.kind === "review-agent") {
            const round = input.repair.round !== undefined && input.repair.rounds !== undefined ? ` (Runde ${input.repair.round} von ${input.repair.rounds})` : "";
            const text = `Nachbesserung nach Review-Agent${round}: Commit ${push.commit.slice(0, 12)}.${input.summary ? `\n\n${neutralize(input.summary.trim())}` : ""}`;
            await entry.scm.comment(project.repoUrl, existing.number, withMarker(text, "fix", task.id));
            return { number: existing.number, url: existing.url };
          }
          const repair = input.repair ? `, Reparatur der roten CI, Versuch ${input.repair.attempt}` : "";
          const note = withMarker(`Neue Umsetzung gepusht (Commit ${push.commit.slice(0, 12)}${repair}).${input.summary ? `\n\n${neutralize(input.summary.trim())}` : ""}`, "run", task.id);
          await entry.scm.comment(project.repoUrl, existing.number, note);
          return { number: existing.number, url: existing.url };
        }
      }
      const pr = await entry.scm.openPullRequest({
        repoUrl: project.repoUrl,
        branch: push.branch,
        base: entry.defaultBase,
        title: pullRequestTitle(task.title),
        body: pullRequestBody({ task, plan: input.plan, files: input.files, summary: input.summary, warnings: input.warnings ?? [] }),
      });
      return { number: pr.number, url: pr.url };
    } catch (error) {
      throw new ApiError(422, "pull_request_failed", `Pull Request konnte nicht geöffnet werden: ${firstLine(error instanceof Error ? error.message : String(error))}`);
    }
  }

  // ---- Abfrage -----------------------------------------------------------

  /** Startet die regelmäßige Abfrage (Standard jede Minute); `prPollMs = 0` schaltet sie ab. */
  start(): void {
    const { prPollMs } = this.deps.config;
    if (this.timer || prPollMs <= 0) return;
    this.timer = setInterval(() => void this.pollOnce(), prPollMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.polling?.catch(() => undefined);
  }

  /** Eine Abfragerunde über alle nicht beendeten Aufgaben mit PR (`PR_POLL_STATUSES`). Läuft schon eine, wartet der Aufruf auf diese. */
  pollOnce(): Promise<void> {
    this.polling ??= this.poll().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private async poll(): Promise<void> {
    let tasks: Task[];
    try {
      tasks = [];
      for (const status of PR_POLL_STATUSES) tasks.push(...(await this.deps.uow.read.tasks.list({ status })));
    } catch (error) {
      this.deps.reportError(error, "pr-poll");
      return;
    }
    for (const task of tasks) {
      try {
        await this.check(task);
      } catch (error) {
        // Ein Fehler bei einer Aufgabe (Hoster nicht erreichbar, Token abgelaufen) hält die anderen nicht auf.
        this.deps.log.warn("Pull Request konnte nicht abgefragt werden", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
      }
    }
    // Die CI der Merge-Commits nach einem Auto-Merge (Aufgaben sind dann schon `done`); Fehler halten nichts auf.
    try {
      await this.deps.autoMerge?.observe();
    } catch (error) {
      this.deps.log.warn("CI nach dem Auto-Merge konnte nicht beobachtet werden", { message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  private async check(task: Task): Promise<void> {
    const storage: StorageProvider = this.deps.uow.read;
    const pr = latestPullRequest(await storage.runs.list({ taskId: task.id }));
    if (!pr) return;
    const project = await storage.projects.get(task.projectId);
    const entry = project ? this.deps.scm.get(project.scmPlugin) : undefined;
    if (!project || !entry) return;
    const info = await entry.scm.getPullRequest(project.repoUrl, pr.number);
    const state = info.state;
    // Fehlgeschlagene Aufgabe: Nur ein Merge zählt (die Arbeit ist dann trotzdem fertig, z. B. von Hand). Offen oder ohne Merge geschlossen: bleibt `failed`.
    if (task.status === "failed") {
      if (state === "merged") await this.apply(task.id, "merged", pr.number);
      return;
    }
    if (state === "open") {
      // In `queued`/`running` werden nur neue /quine-Aufträge gesammelt (Entscheidung 0027, B); sonst wartet die Aufgabe auf Plan oder Lauf.
      if (task.status === "queued" || task.status === "running") {
        await this.evaluateReview(task, project, entry, pr, info.mergeable);
        return;
      }
      // Review-, CI- und Konflikt-Auswertung nur in `in-review`.
      if (task.status !== "in-review") return;
      // Der PR gehört zu einem Lauf dieser Aufgabe und damit zum Branch quine/<Aufgabe> (siehe `WorkerService.preparePullRequest`).
      // Zuerst das Review: Wechselt die Aufgabe dadurch ihren Zustand, darf die CI-Auswertung nichts mehr tun.
      const current = await this.evaluateReview(task, project, entry, pr, info.mergeable);
      if (current) await this.requestOwners(current, project, entry, pr);
      if (current) await this.evaluateCi(current, project, entry, pr, info.mergeable);
      if (current) await this.evaluateConflicts(current, project, entry, pr, info.mergeable);
      if (current) await this.evaluateStale(current, project, entry, pr, info.mergeable);
      await this.deps.quality?.comment(task, project, pr.number);
      await this.evaluateAutoMerge(task.id, project, entry, pr, info);
      return;
    }
    const event = state === "merged" ? "merged" : "pr-closed";
    await this.apply(task.id, event, pr.number);
  }

  /** Die Review-Auswertung ist Zusatz (Fehler nur warnen). Gibt die Aufgabe zurück, wenn sie noch `in-review` ist, sonst `undefined`. In `queued`/`running` wird nur gesammelt. */
  private async evaluateReview(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable?: boolean): Promise<Task | undefined> {
    if (!this.deps.review) return task;
    try {
      await this.deps.review.evaluate(task, project, entry, pr, mergeable);
    } catch (error) {
      this.deps.log.warn("Review des Pull Requests konnte nicht ausgewertet werden", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
    const fresh = await this.deps.uow.read.tasks.get(task.id);
    return fresh?.status === "in-review" ? fresh : undefined;
  }

  /** Review-Anfrage an die Zuständigen (CODEOWNERS, `route`): Zusatz, Fehler nur warnen; einmal je PR */
  private async requestOwners(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef): Promise<void> {
    if (!this.deps.owners) return;
    try {
      await this.deps.owners.requestReview(task, project, entry.scm, pr, (text) => withMarker(text, "owners", task.id));
    } catch (error) {
      this.deps.log.warn("Review-Anfrage an die Zuständigen fehlgeschlagen", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Die CI-Auswertung ist Zusatz: Ihre Fehler halten weder die Abfrage noch andere Aufgaben auf. */
  private async evaluateCi(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable?: boolean): Promise<void> {
    if (!this.deps.ci) return;
    try {
      await this.deps.ci.evaluate(task, project, entry, pr, mergeable);
    } catch (error) {
      this.deps.log.warn("CI des Pull Requests konnte nicht ausgewertet werden", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Konflikte (Entscheidung 0027): ebenfalls Zusatz, Fehler nur warnen. */
  private async evaluateConflicts(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable: boolean | undefined): Promise<void> {
    if (!this.deps.conflicts) return;
    try {
      await this.deps.conflicts.evaluate(task, project, entry, pr, mergeable);
    } catch (error) {
      this.deps.log.warn("Konflikte des Pull Requests konnten nicht ausgewertet werden", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Veraltet (`merge.updateBranch`): main nachziehen, auch ohne `merge.auto`; Zusatz, Fehler nur warnen. */
  private async evaluateStale(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable?: boolean): Promise<void> {
    if (!this.deps.stale) return;
    try {
      const fresh = await this.deps.uow.read.tasks.get(task.id);
      if (fresh?.status !== "in-review") return;
      await this.deps.stale.evaluate(fresh, project, entry, pr, mergeable);
    } catch (error) {
      this.deps.log.warn("Aktualität des Pull Requests konnte nicht geprüft werden", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Auto-Merge (Entscheidung 0030) nur, wenn die Aufgabe nach Review, CI und Konflikten noch `in-review` ist; Zusatz, Fehler nur warnen. */
  private async evaluateAutoMerge(taskId: Id, project: Project, entry: ScmEntry, pr: PullRequestRef, info: PullRequest): Promise<void> {
    if (!this.deps.autoMerge) return;
    try {
      const fresh = await this.deps.uow.read.tasks.get(taskId);
      if (fresh?.status !== "in-review") return;
      await this.deps.autoMerge.evaluate(fresh, project, entry, pr, info);
    } catch (error) {
      this.deps.log.warn("Auto-Merge des Pull Requests konnte nicht ausgewertet werden", { taskId, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Der Server hat den PR selbst gemergt (Auto-Merge): Aufgabe nach `done`, Grund im Verlauf. Ist der Übergang verboten, bucht die nächste Abfrage den Merge. */
  recordMerged(taskId: Id, prNumber: number, reason: string, mergedHead?: string): Promise<void> {
    return this.apply(taskId, "merged", prNumber, reason, mergedHead);
  }

  /**
   * Merge bzw. Schließen: Statuswechsel, Abbruch laufender Läufe und Ablehnen offener Pläne in einer Transaktion.
   * Hat der Mensch die Aufgabe inzwischen anders bewegt (Übergang verboten), bleibt alles unverändert.
   */
  private async apply(taskId: Id, event: "merged" | "pr-closed", prNumber: number, why?: string, mergedHead?: string): Promise<void> {
    const merged = event === "merged";
    const reason = why ?? (merged ? "Pull Request gemergt" : "Pull Request ohne Merge geschlossen");
    let release: () => void = () => {};
    await this.deps.uow.run(async (tx, out) => {
      const updated = await this.deps.workflow.tryApply(tx, taskId, event, out, reason);
      if (!updated) return;
      if (this.worker) release = await this.worker.cancelRuns(tx, taskId);
      // Ein offener Plan ist veraltet (die Arbeit steht schon im Branch): Eine spätere Freigabe würde sie ein zweites Mal bauen.
      for (const plan of await tx.plans.list({ taskId })) {
        if (plan.approval !== undefined) continue;
        const comment = `veraltet: Pull Request #${prNumber} wurde ${merged ? "gemergt" : "geschlossen"}`;
        await tx.plans.update(plan.id, { approval: { by: "system", at: new Date().toISOString(), decision: "rejected", comment } });
      }
    });
    release();
    if (merged) await this.deps.stats?.noteMerged(taskId, prNumber);
    if (merged && this.deps.quality) {
      const task = await this.deps.uow.read.tasks.get(taskId);
      if (task) await this.deps.quality.onMerged(taskId, task.projectId, mergedHead);
    }
  }
}
