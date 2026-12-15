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
import { ciHeldSection, type CiProposalInput } from "./ci-hold.js";
import { planCheckSection, type PlanCheckView } from "./plan-check.js";
import { neutralize, withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";
import { linkKey, orderMembers, type GroupEntry, type GroupMember, type PrGroupStore } from "./pr-groups.js";
import type { PrRef } from "./review-diff.js";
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
  /**
   * Host (mit Port) der `baseUrl` aus der Plugin-Konfiguration (plugins.json, nur Admins), wenn das Plugin so ein Feld kennt und sie eine
   * https-Adresse ist. Genau dieser Host gilt zusätzlich zu `network` als erlaubt (Gitea: Adresse steht in der Konfiguration, nicht im Manifest).
   */
  configuredHost?: { hostname: string; port: string };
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
    const configuredHost = configuredBaseHost(loaded.manifest.configSchema, loaded.config["baseUrl"]);
    return {
      name,
      scm: loaded.instance as ScmProvider,
      network: loaded.permissions.network,
      ...(configuredHost ? { configuredHost } : {}),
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
    const configured = entry.configuredHost;
    // Nur genau der Host samt Port aus der baseUrl: keine Wildcards, keine Subdomains
    const isConfiguredHost = configured !== undefined && url.hostname.toLowerCase() === configured.hostname && url.port === configured.port;
    if (!isConfiguredHost && !isHostAllowed({ network: entry.network, spawn: [], secrets: [], filesystem: "none" }, url.hostname)) {
      const allowed = [...entry.network, ...(configured ? [`${configured.hostname}${configured.port ? `:${configured.port}` : ""} (baseUrl)`] : [])];
      throw new ApiError(400, "repo_host_not_allowed", `Der Host ${url.hostname} gehört nicht zu den Netzwerk-Hosts von ${scmPlugin} (${allowed.join(", ")})`);
    }
    try {
      await entry.scm.cloneUrl(repoUrl);
    } catch (error) {
      throw new ApiError(400, "invalid_repo_url", firstLine(error instanceof Error ? error.message : String(error)));
    }
  }
}

/** Host der konfigurierten `baseUrl`, nur wenn das `configSchema` des Plugins das Feld kennt und die Adresse `https` (ohne Zugangsdaten) ist. */
function configuredBaseHost(schema: unknown, baseUrl: unknown): { hostname: string; port: string } | undefined {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  if (!props || !Object.hasOwn(props, "baseUrl") || typeof baseUrl !== "string") return undefined;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.hostname === "") return undefined;
    return { hostname: u.hostname.toLowerCase(), port: u.port };
  } catch {
    return undefined;
  }
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);

/** Titel des Pull Requests: erste Zeile des Aufgabentitels, höchstens 120 Zeichen (GitHub erlaubt 256). Auch für ältere Aufgaben mit langem Titel. */
export function pullRequestTitle(taskTitle: string): string {
  const line = firstLine(taskTitle.trim()).replace(/\s+/g, " ").trim();
  return line.length <= 120 ? line : `${line.slice(0, 119).trimEnd()}…`;
}

/** Text des Pull Requests (Entscheidung 0011, Punkt 2): Ziel, Plan, geänderte Dateien, Zusammenfassung des Agents, Hinweis. */
export function pullRequestBody(input: { task: Task; plan: Plan | undefined; files: readonly string[]; summary: string | undefined; warnings?: readonly string[]; ciProposal?: CiProposalInput; planCheck?: PlanCheckView }): string {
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
  // Zurückgehaltene CI-Dateien (Entscheidung 0045): Vorschlag als Diff im Zaun-Block
  if (input.ciProposal) parts.push("", ciHeldSection(input.ciProposal));
  // Plan-Abgleich (`build.planCheck`): Liste des Agenten, bereits entschärft und gekürzt
  if (input.planCheck) parts.push("", planCheckSection(input.planCheck));
  if (summary !== undefined && summary.trim() !== "") parts.push("", "## Zusammenfassung des Agents", "", summary.trim());
  parts.push("", "---", `Erstellt von Quine, Aufgabe ${task.id}`);
  return parts.join("\n");
}

/** Kommentar eines PR der Gruppe: Verweise auf die weiteren PRs dieser Aufgabe (Marker `pr-group`, damit er erkennbar ist) */
export function groupLinksComment(task: Pick<Task, "id">, ownRepoId: string, members: readonly Pick<GroupMember, "repoId" | "number" | "url">[]): string {
  const others = members.filter((m) => m.repoId !== ownRepoId);
  const lines = others.map((m) => `- ${plainName(m.repoId)}: #${m.number} ${m.url}`);
  return withMarker(["## Weitere PRs dieser Aufgabe", "", ...lines, "", "Die PRs gehören zusammen und werden in dieser Reihenfolge gemergt."].join("\n"), "pr-group", task.id);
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
  autoMerge?: Pick<AutoMerge, "evaluate" | "observe"> & Partial<Pick<AutoMerge, "evaluateGroup">>;
  /** Eine PR-Gruppe wurde angehalten (Benachrichtigung „braucht dich“); ohne: nur Kommentare */
  onGroupStopped?: (task: Task, project: Project, reason: string) => void;
  /** PR-Gruppen (Entscheidung 0039, Baustein B); ohne: alle Aufgaben haben einen PR */
  prGroups?: Pick<PrGroupStore, "get" | "interrupted" | "upsertMember" | "markLinked" | "markMerged" | "markStopped" | "setStatus" | "isMerged" | "remaining">;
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
  setAutoMerge(autoMerge: (Pick<AutoMerge, "evaluate" | "observe"> & Partial<Pick<AutoMerge, "evaluateGroup">>) | undefined): void {
    this.deps.autoMerge = autoMerge;
  }

  /** Die Benachrichtigungen entstehen nach den Pull Requests und werden nachgereicht („braucht dich“ beim Stopp einer Gruppe) */
  setGroupStopped(fn: PullRequestDeps["onGroupStopped"]): void {
    if (fn) this.deps.onGroupStopped = fn;
    else delete this.deps.onGroupStopped;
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
    /** Zurückgehaltene CI-Dateien (Entscheidung 0045): Vorschlag im Text des neuen PR bzw. als Kommentar am vorhandenen */
    ciProposal?: CiProposalInput;
    /** Plan-Abgleich (`build.planCheck`, entschärft): Abschnitt im Text des neuen PR bzw. Kommentar am vorhandenen */
    planCheck?: PlanCheckView;
    /** PR eines weiteren Repos der Gruppe (Baustein B): Repo-URL, SCM-Plugin und Basis dieses Repos statt der des Projekts */
    repo?: { repoId: string; repoUrl: string; scmPlugin: string; base: string };
    /** Der Lauf war eine Nachbesserung auf dem PR-Branch (Entscheidung 0022: rote CI, 0027: Konflikt) */
    repair?: { kind: "ci" | "conflict" | "feedback" | "review-agent"; attempt: number; refs?: readonly { author: string; excerpt: string }[]; round?: number; rounds?: number };
  }): Promise<PullRequestRef> {
    const { project: projectOfTask, task, push } = input;
    // Jedes Repo benutzt sein eigenes SCM-Plugin und seine Basis (nie das des Projekts verwechseln: Host-Erlaubnis)
    const project = input.repo === undefined ? projectOfTask : { ...projectOfTask, repoUrl: input.repo.repoUrl, scmPlugin: input.repo.scmPlugin };
    const entry = this.deps.scm.get(project.scmPlugin);
    if (!entry) throw new ApiError(422, "scm_unavailable", `SCM-Plugin ${project.scmPlugin} ist im Server nicht geladen`);
    const base = input.repo !== undefined && input.repo.base.trim() !== "" ? input.repo.base : entry.defaultBase;
    try {
      if (input.previous) {
        const existing = await entry.scm.getPullRequest(project.repoUrl, input.previous.number).catch(() => undefined);
        if (existing?.state === "open") {
          // Zurückgehaltene CI-Dateien (Entscheidung 0045): Der Vorschlag steht in einem eigenen Kommentar am vorhandenen PR
          if (input.ciProposal) await entry.scm.comment(project.repoUrl, existing.number, withMarker(ciHeldSection(input.ciProposal), "ci-held", task.id)).catch(() => undefined);
          if (input.planCheck) await entry.scm.comment(project.repoUrl, existing.number, withMarker(planCheckSection(input.planCheck), "plan-check", task.id)).catch(() => undefined);
          // Die Zusammenfassung schrieb ein Agent, der fremden Text gelesen hat: entschärft und mit Markierung.
          if (input.repair?.kind === "conflict") {
            const text = `Konflikt mit ${neutralize(base).slice(0, 100)} gelöst (Merge-Commit ${push.commit.slice(0, 12)}, Versuch ${input.repair.attempt}).${input.summary ? `\n\n${neutralize(input.summary.trim())}` : ""}`;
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
        base,
        title: pullRequestTitle(task.title),
        body: pullRequestBody({ task, plan: input.plan, files: input.files, summary: input.summary, warnings: input.warnings ?? [], ...(input.ciProposal ? { ciProposal: input.ciProposal } : {}), ...(input.planCheck ? { planCheck: input.planCheck } : {}) }),
      });
      return { number: pr.number, url: pr.url };
    } catch (error) {
      throw new ApiError(422, "pull_request_failed", `Pull Request konnte nicht geöffnet werden: ${firstLine(error instanceof Error ? error.message : String(error))}`);
    }
  }

  /**
   * Öffnet den PR je gepushtem Repo (Entscheidung 0039, Baustein B) und verlinkt sie gegenseitig. Jedes Mitglied wird gleich nach dem
   * Öffnen in `pr-groups.json` gespeichert: Scheitert ein späteres Öffnen (422), bleiben die offenen PRs, und der Wiederholungsversuch
   * benutzt sie weiter (keine Duplikate). Gibt den PR des ersten Repos in `pushes` zurück (Haupt-Repo, sonst das erste geänderte).
   */
  async openGroupFor(input: {
    project: Project;
    task: Task;
    plan: Plan | undefined;
    /** PR eines früheren Laufs (nur für das Haupt-Repo, wenn es noch keine Gruppe gibt) */
    previous: PullRequestRef | undefined;
    pushes: readonly { repoId: string; branch: string; commit: string; files: readonly string[]; warnings: readonly string[] }[];
    repos: readonly { id: string; main: boolean; repoUrl: string; scmPlugin: string; base: string; mergeOrder: number }[];
    summary: string | undefined;
    /** Plan-Abgleich: steht nur im PR des Haupt-Repos */
    planCheck?: PlanCheckView;
    repair?: Parameters<PullRequests["openFor"]>[0]["repair"];
  }): Promise<PullRequestRef> {
    const groups = this.deps.prGroups;
    if (!groups) throw new ApiError(422, "scm_unavailable", "Die PR-Gruppen sind nicht verfügbar");
    const { project, task } = input;
    const known = await groups.get(task);
    let first: PullRequestRef | undefined;
    for (const push of input.pushes) {
      const repo = input.repos.find((r) => r.id === push.repoId);
      if (!repo) throw new ApiError(400, "invalid_request", `result.pushes: unbekanntes Repo ${push.repoId}`);
      const stored = known?.members.find((m) => m.repoId === repo.id);
      const previous = stored ? { number: stored.number, url: stored.url } : known === undefined && repo.main ? input.previous : undefined;
      const pr = await this.openFor({
        project,
        task,
        plan: input.plan,
        previous,
        push: { branch: push.branch, commit: push.commit },
        files: push.files,
        warnings: push.warnings,
        summary: input.summary,
        repo: { repoId: repo.id, repoUrl: repo.repoUrl, scmPlugin: repo.scmPlugin, base: repo.base },
        ...(input.planCheck && repo.main ? { planCheck: input.planCheck } : {}),
        ...(input.repair ? { repair: input.repair } : {}),
      });
      await groups.upsertMember(task, { repoId: repo.id, repoUrl: repo.repoUrl, scmPlugin: repo.scmPlugin, base: repo.base, number: pr.number, url: pr.url, branch: push.branch, headSha: push.commit, mergeOrder: repo.mergeOrder, main: repo.main });
      first ??= pr;
    }
    if (!first) throw new ApiError(400, "invalid_request", "result.pushes ist leer");
    await this.linkGroup(task);
    return first;
  }

  /**
   * Verweist in jedem PR der Gruppe auf die anderen (Kommentar mit Marker `pr-group`; das SCM-SDK kennt kein Ändern des PR-Textes).
   * Nur bei mehr als einem PR und nur, wenn sich die Menge der PRs seit dem letzten Mal geändert hat. Fehler sind nur eine Warnung.
   */
  async linkGroup(task: Task): Promise<void> {
    const groups = this.deps.prGroups;
    const entry = groups ? await groups.get(task) : undefined;
    if (!groups || !entry || entry.members.length < 2) return;
    const key = linkKey(entry.members);
    if (entry.linked === key) return;
    let failed = false;
    for (const member of entry.members) {
      const scm = this.deps.scm.get(member.scmPlugin);
      if (!scm) {
        failed = true;
        continue;
      }
      try {
        await scm.scm.comment(member.repoUrl, member.number, groupLinksComment(task, member.repoId, orderMembers(entry.members)));
      } catch (error) {
        failed = true;
        this.deps.log.warn("Verweis auf die weiteren Pull Requests konnte nicht geschrieben werden", { taskId: task.id, repo: member.repoId, message: firstLine(error instanceof Error ? error.message : String(error)) });
      }
    }
    // Bei einem Fehler bleibt der Schlüssel unverändert: Der nächste Lauf versucht es noch einmal
    if (!failed) await groups.markLinked(task, key);
  }

  // ---- Abfrage -----------------------------------------------------------

  /** Startet die regelmäßige Abfrage (Standard jede Minute); `prPollMs = 0` schaltet sie ab. */
  start(): void {
    void this.recoverGroups().catch((error: unknown) => this.deps.log.warn("PR-Gruppen nach dem Start konnten nicht geprüft werden", { message: firstLine(error instanceof Error ? error.message : String(error)) }));
    const { prPollMs } = this.deps.config;
    if (this.timer || prPollMs <= 0) return;
    this.timer = setInterval(() => void this.pollOnce(), prPollMs);
    this.timer.unref();
  }

  /**
   * Nach einem Neustart: Eine Gruppe im Status `merging` wurde mitten im Merge unterbrochen. Sie wird angehalten (Kommentar in allen PRs, „braucht dich“);
   * ein Mensch setzt über den Merge-Knopf bei den offenen PRs fort. Es wird nichts zurückgerollt.
   */
  async recoverGroups(): Promise<void> {
    const groups = this.deps.prGroups;
    if (!groups || !("interrupted" in groups)) return;
    const store = groups as typeof groups & Pick<PrGroupStore, "interrupted">;
    const projects = await this.deps.uow.read.projects.list();
    for (const hit of await store.interrupted(projects.map((p) => p.id))) {
      const task = await this.deps.uow.read.tasks.get(hit.taskId);
      const project = projects.find((p) => p.id === hit.projectId);
      const entry = task ? await groups.get(task) : undefined;
      if (!task || !project || !entry || task.status === "done") continue;
      const refs = orderMembers(entry.members);
      const open = refs.filter((m) => !entry.merged.some((x) => x.repoId === m.repoId));
      await this.announceStop({ task, project, refs, merged: entry.merged, failed: open[0] ?? refs[0] as GroupMember, reason: "Der Server wurde mitten im Merge der PR-Gruppe beendet", mark: true });
    }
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
    const group = await this.deps.prGroups?.get(task);
    if (group !== undefined && group.members.length > 0) return this.checkGroup(task, group);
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

  /**
   * Abfrage einer PR-Gruppe (Entscheidung 0039, Baustein B): jedes Mitglied mit seinem SCM-Plugin. Gemergte Mitglieder werden vermerkt; die Aufgabe
   * wird erst `done`, wenn **alle** gemergt sind. Wird ein Mitglied ohne Merge geschlossen, hält die Gruppe an (Kommentar in allen PRs,
   * Meldung „braucht dich“). Review, CI, Konflikte und Aktualität laufen für den PR des Haupt-Repos (bzw. des ersten Mitglieds, wenn es
   * kein Haupt-Repo-PR gibt); jedes Mitglied muss vor dem Merge grün und geprüft sein (Vorab-Prüfung des Merges).
   */
  private async checkGroup(task: Task, group: GroupEntry): Promise<void> {
    const groups = this.deps.prGroups;
    const storage: StorageProvider = this.deps.uow.read;
    const project = await storage.projects.get(task.projectId);
    if (!groups || !project) return;
    const members = orderMembers(group.members);
    const states = new Map<string, { info: PullRequest; entry: ScmEntry }>();
    for (const m of members) {
      const entry = this.deps.scm.get(m.scmPlugin);
      if (!entry) continue;
      states.set(m.repoId, { info: await entry.scm.getPullRequest(m.repoUrl, m.number), entry });
    }
    // Von außen gemergte Mitglieder vermerken
    let current: GroupEntry = group;
    for (const m of members) {
      if (states.get(m.repoId)?.info.state === "merged" && !current.merged.some((x) => x.repoId === m.repoId)) current = (await groups.markMerged(task, m.repoId, "extern")) ?? current;
    }
    if (current.members.every((m) => current.merged.some((x) => x.repoId === m.repoId))) {
      // Alle gemergt: erst jetzt gilt die Aufgabe als gemergt (und damit die Abhängigkeit als erfüllt)
      await this.apply(task.id, "merged", members.at(-1)?.number ?? 0);
      return;
    }
    if (task.status === "failed") return;
    const closed = members.find((m) => states.get(m.repoId)?.info.state === "closed");
    if (closed !== undefined) {
      if (current.status !== "stopped") await this.announceStop({ task, project, refs: members, merged: current.merged, failed: closed, reason: `Der Pull Request ${closed.repoId} #${closed.number} wurde ohne Merge geschlossen`, mark: true });
      return;
    }
    const open = members.filter((m) => !current.merged.some((x) => x.repoId === m.repoId));
    const primary = open.find((m) => m.main) ?? open[0];
    const primaryState = primary ? states.get(primary.repoId) : undefined;
    if (!primary || !primaryState) return;
    const prRef = { number: primary.number, url: primary.url };
    const asProject = { ...project, repoUrl: primary.repoUrl, scmPlugin: primary.scmPlugin };
    if (task.status === "queued" || task.status === "running") {
      await this.evaluateReview(task, asProject, primaryState.entry, prRef, primaryState.info.mergeable);
      return;
    }
    if (task.status !== "in-review") return;
    const fresh = await this.evaluateReview(task, asProject, primaryState.entry, prRef, primaryState.info.mergeable);
    // CI, Konflikte und Aktualität je offenem Mitglied (Zustand je `<repoId>:<sha>`); ein Mitglied in Reparatur/Konflikt hält die Gruppe an
    // (die Aufgabe verlässt `in-review`, die weiteren Mitglieder und der Auto-Merge folgen erst danach).
    if (fresh) {
      for (const m of open) {
        const state = states.get(m.repoId);
        if (!state) continue;
        if ((await this.deps.uow.read.tasks.get(task.id))?.status !== "in-review") break;
        const member = { ...project, repoUrl: m.repoUrl, scmPlugin: m.scmPlugin };
        const entry = { ...state.entry, defaultBase: m.base === "" ? state.entry.defaultBase : m.base };
        const ref = { number: m.number, url: m.url };
        await this.evaluateCi(fresh, member, entry, ref, state.info.mergeable, m.repoId);
        await this.evaluateConflicts(fresh, member, entry, ref, state.info.mergeable, m.repoId);
        await this.evaluateStale(fresh, member, entry, ref, state.info.mergeable, m.repoId);
      }
    }
    // Auto-Merge nur bei offener Gruppe (`stopped`/`merging`: ein Mensch bzw. der laufende Merge ist dran)
    const latest = await groups.get(task);
    if (latest?.status !== "open" || !this.deps.autoMerge?.evaluateGroup) return;
    try {
      const again = await this.deps.uow.read.tasks.get(task.id);
      if (again?.status !== "in-review") return;
      await this.deps.autoMerge.evaluateGroup(again, project, open.map((m) => ({ repoId: m.repoId, repoUrl: m.repoUrl, number: m.number, url: m.url, scmPlugin: m.scmPlugin })), this.groupHooks());
    } catch (error) {
      this.deps.log.warn("Auto-Merge der PR-Gruppe konnte nicht ausgewertet werden", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Bausteine für den Merge einer Gruppe: Status in `pr-groups.json` und die Meldung beim Stopp */
  groupHooks(): { groups: NonNullable<PullRequestDeps["prGroups"]>; stopped: (input: { task: Task; project: Project; refs: readonly PrRef[]; merged: readonly { repoId: string; number: number }[]; failed: PrRef; reason: string }) => Promise<void> } {
    const groups = this.deps.prGroups as NonNullable<PullRequestDeps["prGroups"]>;
    return { groups, stopped: (input) => this.announceStop({ ...input, mark: false }) };
  }

  /**
   * Meldet den Stopp einer Gruppe: Kommentar in allen PRs (Gemergtes, Offenes, Grund; Marker `pr-group-stop`) und „braucht dich“. Es wird
   * nichts zurückgerollt. `mark`: Die Gruppe wird hier auf `stopped` gesetzt (sonst hat der Aufrufer das schon getan).
   */
  private async announceStop(input: { task: Task; project: Project; refs: readonly (Pick<GroupMember, "repoId" | "number" | "url"> & { repoUrl: string; scmPlugin?: string | undefined })[]; merged: readonly { repoId: string; number: number }[]; failed: Pick<GroupMember, "repoId" | "number">; reason: string; mark: boolean }): Promise<void> {
    const { task, project, refs, merged } = input;
    const reason = neutralize(input.reason.replace(/\s+/g, " ").trim()).slice(0, 300);
    if (input.mark) await this.deps.prGroups?.markStopped(task, reason);
    const done = new Set(merged.map((m) => m.repoId));
    const text = withMarker(
      [
        "## PR-Gruppe angehalten",
        "",
        reason,
        "",
        `Gemergt: ${refs.filter((r) => done.has(r.repoId)).map((r) => `${plainName(r.repoId)} #${r.number}`).join(", ") || "nichts"}`,
        `Offen: ${refs.filter((r) => !done.has(r.repoId)).map((r) => `${plainName(r.repoId)} #${r.number}`).join(", ") || "nichts"}`,
        "",
        "Es wurde nichts zurückgerollt. Bitte ansehen; ein erneuter Merge setzt bei den offenen Pull Requests fort.",
      ].join("\n"),
      "pr-group-stop",
      task.id,
    );
    for (const ref of refs) {
      const scm = this.deps.scm.get(ref.scmPlugin ?? project.scmPlugin);
      if (!scm) continue;
      try {
        await scm.scm.comment(ref.repoUrl, ref.number, text);
      } catch (error) {
        this.deps.log.warn("Kommentar zum Stopp der PR-Gruppe fehlgeschlagen", { taskId: task.id, repo: ref.repoId, message: firstLine(error instanceof Error ? error.message : String(error)) });
      }
    }
    try {
      this.deps.onGroupStopped?.(task, project, reason);
    } catch {
      /* Zusatz */
    }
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
  private async evaluateCi(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable?: boolean, repoId?: string): Promise<void> {
    if (!this.deps.ci) return;
    try {
      await this.deps.ci.evaluate(task, project, entry, pr, mergeable, repoId);
    } catch (error) {
      this.deps.log.warn("CI des Pull Requests konnte nicht ausgewertet werden", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Konflikte (Entscheidung 0027): ebenfalls Zusatz, Fehler nur warnen. */
  private async evaluateConflicts(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable: boolean | undefined, repoId?: string): Promise<void> {
    if (!this.deps.conflicts) return;
    try {
      await this.deps.conflicts.evaluate(task, project, entry, pr, mergeable, repoId);
    } catch (error) {
      this.deps.log.warn("Konflikte des Pull Requests konnten nicht ausgewertet werden", { taskId: task.id, message: firstLine(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Veraltet (`merge.updateBranch`): main nachziehen, auch ohne `merge.auto`; Zusatz, Fehler nur warnen. */
  private async evaluateStale(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable?: boolean, repoId?: string): Promise<void> {
    if (!this.deps.stale) return;
    try {
      const fresh = await this.deps.uow.read.tasks.get(task.id);
      if (fresh?.status !== "in-review") return;
      await this.deps.stale.evaluate(fresh, project, entry, pr, mergeable, repoId);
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
