import type { FactoryEvent, Id, Logger, Project, Task } from "@quine/plugin-sdk";
import { CHECK_DONE_REASON } from "./check-outcome.js";
import { FailureThrottle } from "./failure-throttle.js";
import { isSystemTask } from "./learning-system.js";
import { buildMessage, digestMessage, redact, withMore, type FormatInput, type NotificationMessage } from "./notification-format.js";
import { sendNotification, type MailTransport, type ResolvedTarget, type SendResult, type SmtpConfig } from "./notification-senders.js";
import { secretNameOf, URGENT_EVENTS, type NotificationEvent, type NotificationStore, type NotificationTarget } from "./notification-store.js";
import { inQuiet, NotificationThrottle, QuietBuffer } from "./notification-throttle.js";
import { VaultError, type SecretsVault } from "./secrets-vault.js";

/**
 * Benachrichtigungsdienst: bildet Ereignisse des Event-Bus (und zwei Hooks sowie die Prüfung der Worker) auf die Ziele des Projekts ab
 * und sendet Webhook, ntfy und E-Mail. Geheimnisse werden erst beim Senden aus dem Tresor aufgelöst und stehen nie in einer Nachricht,
 * einem Log oder einem Ergebnis. Fehler werden nie nach außen geworfen.
 */

/** Abbildung eines Bus-Ereignisses auf ein abonnierbares Ereignis (`undefined`: keine Benachrichtigung) */
export function eventOf(event: FactoryEvent): { event: NotificationEvent; detail?: string } | undefined {
  if (event.type !== "task.status") return undefined;
  if (event.via === "run-paused") return { event: "limit-reached", detail: event.reason ?? "Abo-Limit erreicht" };
  // Prüfaufgabe ohne Änderung endet auch über `merged` in `done`, war aber kein Merge: keine „gemergt“-Meldung
  if (event.via === "merged" && event.status === "done" && event.reason !== CHECK_DONE_REASON) return { event: "merged" };
  switch (event.status) {
    case "awaiting-approval":
      return { event: "plan-awaiting" };
    case "waiting-for-info":
      return { event: "question-open" };
    case "failed":
      return { event: "run-failed", ...(event.reason === undefined ? {} : { detail: event.reason }) };
    default:
      return undefined;
  }
}

/** Aktive Ziele mit gewähltem Ereignis */
export function selectTargets(targets: readonly NotificationTarget[], event: NotificationEvent): NotificationTarget[] {
  return targets.filter((t) => t.enabled && t.events.includes(event));
}

export interface WorkerState {
  workerId: string;
  reachable: boolean;
}

export interface NotificationDeps {
  /** Zuständige aus CODEOWNERS (nur `owners.mode = route`): Hinweis für den Detailtext von „Plan wartet“ und „bereit zum Merge“; ohne: nichts */
  ownersNote?: (task: Task) => Promise<string | undefined>;
  store: NotificationStore;
  vault: SecretsVault;
  getTask: (id: Id) => Promise<Task | undefined>;
  getProject: (id: Id) => Promise<Project | undefined>;
  listProjects: () => Promise<Project[]>;
  workers: () => WorkerState[];
  /** Erlaubte Worker des Projekts (leer = jeder) */
  allowedWorkers: (projectId: Id) => string[];
  webPublicUrl: string;
  /** Bekannte Geheimnisse des Servers (Tokens, Schlüssel); die Liste darf später wachsen */
  secrets: () => readonly string[];
  quineHosts: readonly string[];
  smtp?: SmtpConfig | undefined;
  transport?: MailTransport;
  fetch?: typeof fetch;
  retryDelayMs?: number;
  timeoutMs?: number;
  pollMs?: number;
  now: () => Date;
  log: Logger;
  reportError: (error: unknown, source: string) => void;
}

const REPORTED_PR_LIMIT = 1000;

export class NotificationService {
  private readonly throttle: NotificationThrottle;
  private readonly quiet = new QuietBuffer();
  private readonly failures: FailureThrottle;
  private readonly workerState = new Map<string, boolean>();
  private readonly readyReported = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly deps: NotificationDeps) {
    this.throttle = new NotificationThrottle(deps.now);
    this.failures = new FailureThrottle(deps.now);
  }

  /** Ist E-Mail-Versand eingerichtet (SMTP in der Umgebung)? */
  emailConfigured(): boolean {
    return this.deps.smtp !== undefined;
  }

  start(): void {
    const ms = this.deps.pollMs ?? 60_000;
    if (ms <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Für `bus.onAny`; wirft nie */
  async handle(event: FactoryEvent): Promise<void> {
    try {
      const mapped = eventOf(event);
      if (!mapped || event.type !== "task.status") return;
      const task = await this.deps.getTask(event.taskId);
      if (!task || isSystemTask(task)) return;
      const project = await this.deps.getProject(task.projectId);
      if (!project) return;
      const detail = mapped.event === "plan-awaiting" ? await this.withOwners(task, mapped.detail) : mapped.detail;
      await this.notify({ event: mapped.event, project, task, ...(detail === undefined ? {} : { detail }) }, task.id);
    } catch (error) {
      this.deps.log.warn("Benachrichtigung konnte nicht verarbeitet werden", { message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
    }
  }

  /** Hook der Auto-Merge-Prüfung: der Pull Request ist grün und geprüft, ein Mensch muss mergen; je Aufgabe und Kopf einmal */
  async readyToMerge(task: Task, project: Pick<Project, "id" | "name">, headSha: string, prTitle?: string): Promise<void> {
    try {
      if (isSystemTask(task)) return;
      const key = `${task.id}:${headSha}`;
      if (this.readyReported.has(key)) return;
      if (this.readyReported.size >= REPORTED_PR_LIMIT) this.readyReported.clear();
      this.readyReported.add(key);
      const detail = await this.withOwners(task, prTitle);
      await this.notify({ event: "pr-ready", project, task, ...(detail === undefined ? {} : { detail }) }, task.id);
    } catch (error) {
      this.deps.log.warn("Benachrichtigung „bereit zum Merge“ fehlgeschlagen", { message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
    }
  }

  /** Hängt die Zuständigen (CODEOWNERS, `route`) an den Detailtext; Fehler stören nie */
  private async withOwners(task: Task, detail: string | undefined): Promise<string | undefined> {
    try {
      const note = await this.deps.ownersNote?.(task);
      if (note === undefined) return detail;
      return detail === undefined || detail === "" ? note : `${detail} · ${note}`;
    } catch {
      return detail;
    }
  }

  /** Prüfung der Worker (einmal je Übergang erreichbar → offline) und Versand der Zusammenfassungen nach der Ruhezeit */
  async tick(): Promise<void> {
    if (this.closed) return;
    try {
      await this.checkWorkers();
      await this.flushQuiet();
    } catch (error) {
      this.deps.log.warn("Prüfung der Benachrichtigungen fehlgeschlagen", { message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
    }
  }

  async checkWorkers(): Promise<void> {
    for (const w of this.deps.workers()) {
      const before = this.workerState.get(w.workerId);
      this.workerState.set(w.workerId, w.reachable);
      if (before !== true || w.reachable) continue;
      for (const project of await this.deps.listProjects()) {
        const allowed = this.deps.allowedWorkers(project.id);
        if (allowed.length > 0 && !allowed.includes(w.workerId)) continue;
        await this.notify({ event: "worker-offline", project, worker: w.workerId }, `worker:${w.workerId}`);
      }
    }
  }

  /** Sendet je Ziel die Zusammenfassung der Ruhezeit, sobald diese vorbei ist */
  async flushQuiet(): Promise<void> {
    for (const key of this.quiet.keys()) {
      const [projectId, targetId] = key.split("|") as [string, string];
      const target = await this.deps.store.get(projectId, targetId);
      if (!target || !target.enabled) {
        this.quiet.take(key);
        continue;
      }
      if (inQuiet(target.quiet, this.deps.now())) continue;
      const { messages, overflow } = this.quiet.take(key);
      const project = await this.deps.getProject(projectId);
      if (messages.length === 0 || !project) continue;
      const digest = digestMessage(projectId, project.name, messages, this.deps.secrets(), this.deps.webPublicUrl);
      await this.deliver(project.id, target, { ...digest, more: messages.length + overflow }, target.id);
    }
  }

  private async notify(input: Omit<FormatInput, "task" | "project"> & { project: Pick<Project, "id" | "name">; task?: Pick<Task, "id" | "title"> }, taskKey: string): Promise<void> {
    const targets = selectTargets(await this.deps.store.list(input.project.id), input.event);
    if (targets.length === 0) return;
    const message = buildMessage(
      { event: input.event, project: { id: input.project.id, name: input.project.name }, ...(input.task ? { task: { id: input.task.id, title: input.task.title } } : {}), ...(input.detail === undefined ? {} : { detail: input.detail }), ...(input.worker === undefined ? {} : { worker: input.worker }) },
      { webPublicUrl: this.deps.webPublicUrl, secrets: this.deps.secrets() },
    );
    for (const target of targets) {
      const verdict = this.throttle.attempt(`${input.project.id}|${target.id}|${taskKey}|${input.event}`);
      if (!verdict.send) continue;
      const urgent = URGENT_EVENTS.includes(input.event);
      if (inQuiet(target.quiet, this.deps.now()) && !(target.quiet?.urgent === true && urgent)) {
        this.quiet.add(`${input.project.id}|${target.id}`, message);
        continue;
      }
      await this.deliver(input.project.id, target, withMore(message, verdict.more), taskKey);
    }
  }

  /** Testnachricht an ein Ziel: ohne Drosselung und Ruhezeit, auch bei ausgeschaltetem Ziel */
  async test(projectId: Id, target: NotificationTarget): Promise<SendResult> {
    const project = await this.deps.getProject(projectId);
    const event = target.events[0] ?? "merged";
    const message: NotificationMessage = {
      ...buildMessage({ event, project: { id: projectId, name: project?.name ?? projectId }, detail: "Testnachricht von Quine" }, { webPublicUrl: this.deps.webPublicUrl, secrets: this.deps.secrets() }),
      title: `Test · ${project?.name ?? projectId}`,
    };
    return this.send(projectId, target, { ...message, title: redact(message.title, this.deps.secrets()) });
  }

  private async deliver(projectId: Id, target: NotificationTarget, message: NotificationMessage, taskKey: string): Promise<void> {
    const result = await this.send(projectId, target, message);
    const key = `notify:${projectId}:${target.id}`;
    if (result.ok) {
      this.failures.recovered(key);
      return;
    }
    this.deps.log.warn("Benachrichtigung konnte nicht gesendet werden", { projectId, target: target.id, kind: target.kind, code: result.code, task: taskKey });
    if (this.failures.shouldReport(key, result.code)) this.deps.reportError(new Error(`Benachrichtigung „${target.name.slice(0, 40)}“ (${target.kind}) fehlgeschlagen: ${result.code}`), "notifications");
  }

  private async resolve(projectId: Id, target: NotificationTarget): Promise<{ resolved: ResolvedTarget; values: string[] } | undefined> {
    const names = [target.url, target.topic, target.token].map((v) => secretNameOf(v)).filter((n): n is string => n !== undefined);
    let values: Record<string, string>;
    try {
      values = await this.deps.vault.resolve(projectId, names);
    } catch (error) {
      this.deps.log.warn("Geheimnis für die Benachrichtigung nicht verfügbar", { projectId, target: target.id, code: error instanceof VaultError ? error.code : "error" });
      return undefined;
    }
    const pick = (v: string | undefined): string | undefined => {
      if (v === undefined) return undefined;
      const name = secretNameOf(v);
      return name === undefined ? v : values[name];
    };
    const url = pick(target.url);
    const topic = pick(target.topic);
    const token = pick(target.token);
    return {
      resolved: { kind: target.kind, ...(url === undefined ? {} : { url }), ...(topic === undefined ? {} : { topic }), ...(token === undefined ? {} : { token }), ...(target.to === undefined ? {} : { to: target.to }), internal: target.internal },
      values: Object.values(values),
    };
  }

  private async send(projectId: Id, target: NotificationTarget, message: NotificationMessage): Promise<SendResult> {
    const r = await this.resolve(projectId, target);
    if (!r) return { ok: false, code: "secrets" };
    // Noch einmal schwärzen, jetzt auch mit den Werten dieses Ziels
    const clean: NotificationMessage = { ...message, title: redact(message.title, r.values), text: redact(message.text, r.values) };
    return sendNotification(r.resolved, clean, {
      quineHosts: this.deps.quineHosts,
      smtp: this.deps.smtp,
      ...(this.deps.transport ? { transport: this.deps.transport } : {}),
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      ...(this.deps.retryDelayMs === undefined ? {} : { retryDelayMs: this.deps.retryDelayMs }),
      ...(this.deps.timeoutMs === undefined ? {} : { timeoutMs: this.deps.timeoutMs }),
    });
  }
}
