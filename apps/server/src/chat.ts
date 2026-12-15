import type { FactoryEvent, Id, Logger, Plan, Project, StorageProvider, Task } from "@quine/plugin-sdk";
import { chatActor, type AuditActor, type AuditInput, type AuditResult } from "./audit-log.js";
import type { ChatAccounts, ChatIdentity } from "./chat-accounts.js";
import { MAX_INBOUND, inboundText, outboundText, parseChatCommand, readChatCapabilities, titleOf, type ChatButton, type ChatExtensions, type ChatInbound } from "./chat-extensions.js";
import type { ChatProgress, ChatStore } from "./chat-store.js";
import type { ClarificationView } from "./clarifications.js";
import { DEFAULT_PRIORITY } from "./dependencies.js";
import { ApiError } from "./errors.js";
import type { Right } from "./roles.js";
import { MAX_REASON } from "./ticket-decision.js";
import { auditedTrackerExtensions, hasTrackerMethod, sanitizeLine, type CapabilityCache } from "./tracker-extensions.js";
import type { EventQueue } from "./workflow.js";

/**
 * Aufgaben aus dem Chat (Entscheidung 0042, Baustein A). Der Dienst (ein Chat-Plugin mit Gesprächs-Erweiterung) liefert Ereignisse
 * (`ChatInbound`); dieser Dienst entscheidet, ob und was daraus wird:
 *
 *  - nur aus freigeschalteten Kanälen (`chat.channels`) des Projekts mit `chat.enabled`; Direktnachrichten nur mit `chat.directMessages`;
 *  - nur von Chat-Konten, die an einen Quine-Benutzer gebunden sind; es gelten dessen Rechte im Projekt (wie in der Web-UI);
 *    Absender und Kanal werden getrennt geprüft (in einer Gruppe darf nur ein gebundener Absender etwas auslösen);
 *  - Nachrichten von Bots (auch von Quine selbst) lösen nie etwas aus; Chat-Text ist Fremdtext (gekürzt, entschärft, nur als Daten);
 *  - kein Merge, kein Push, keine Einstellungen: Es gibt nur Anlegen, Antworten, Freigeben und Ablehnen;
 *  - jede Aktion steht im Audit-Log (`chat.task.create`, `chat.answer`, `chat.plan.approve`, `chat.plan.reject`, `chat.bind`).
 */

export type ChatEventsMode = "all" | "needs-you" | "off";

export interface ChatProvider {
  service: string;
  ext: ChatExtensions;
}

export interface ChatTrackerRef {
  provider: unknown;
  pluginId: string;
  /** Tracker-Projekt (`owner/name`) */
  project: string;
}

export interface ChatDeps {
  log: Logger;
  now: () => Date;
  reportError: (error: unknown, source: string) => void;
  webPublicUrl: string;
  store: ChatStore;
  accounts: ChatAccounts;
  /** Die geladenen Chat-Plugins */
  providers: () => ChatProvider[];
  settings: {
    enabled: (projectId: Id) => boolean;
    channels: (projectId: Id) => string[];
    directMessages: (projectId: Id) => boolean;
    events: (projectId: Id) => ChatEventsMode;
  };
  listProjects: () => Promise<Project[]>;
  getProject: (id: Id) => Promise<Project | undefined>;
  getTask: (id: Id) => Promise<Task | undefined>;
  listPlans: (taskId: Id) => Promise<Plan[]>;
  clarificationView: (task: Task) => Promise<ClarificationView | undefined>;
  uow: { run<R>(fn: (tx: StorageProvider, out: EventQueue) => Promise<R>): Promise<R> };
  tasks: {
    createTaskFrom: (tx: StorageProvider, out: EventQueue, input: { projectId: Id; title: string; body: string; priority: number; dependsOn: Id[]; createdBy?: string }, source: Task["source"]) => Promise<Task>;
    approvePlan: (planId: Id, decision: { by: string; comment?: string }) => Promise<unknown>;
    rejectPlan: (planId: Id, decision: { by: string; comment: string }) => Promise<unknown>;
  };
  clarifications: { answerFromChat: (taskId: Id, input: { text: string; by: string }) => Promise<{ resolved: boolean }> };
  audit: { record(input: AuditInput): Promise<void> };
  /** Der Tracker des Projekts, falls es einen mit dem Plugin hat */
  tracker: (project: Project) => ChatTrackerRef | undefined;
  cache: CapabilityCache;
}

/** Wie oft ein Hinweis an dasselbe Chat-Konto höchstens kommt (Arbeitsspeicher) */
export const HINT_INTERVAL_MS = 60 * 60_000;
export const SYNC_INTERVAL_MS = 60_000;

/** Status, zu denen im Thread berichtet wird, und ob sie „dich brauchen“ */
const STATUS_NOTES: Readonly<Record<string, { needsYou: boolean; text: string }>> = {
  "in-review": { needsYou: false, text: "Der Pull Request ist bereit zur Prüfung." },
  done: { needsYou: false, text: "Die Aufgabe ist erledigt." },
  failed: { needsYou: false, text: "Die Aufgabe ist gescheitert." },
  cancelled: { needsYou: false, text: "Die Aufgabe wurde abgebrochen." },
};

const UNBOUND_HINT = "Dein Chat-Konto ist nicht mit einem Quine-Benutzer verbunden, deshalb tue ich nichts. In Quine (Profil) einen Einmalcode anfordern und ihn mir als Direktnachricht schicken.";
const DENIED_HINT = "Dazu fehlt dir das Recht im Projekt.";

export class ChatService {
  private readonly hints = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private registered = new Set<string>();
  private outbound: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly deps: ChatDeps) {}

  /** Herkunft einer Aufgabe aus dem Chat für die Anzeige: Dienst, Kanal (nur bei Kanälen, nie die Kennung einer Direktnachricht) und `direct`. Nie Nutzer oder Text. */
  async originOf(taskId: Id): Promise<{ service: string; channel?: string; direct: boolean } | undefined> {
    const info = await this.deps.store.infoOf(taskId);
    if (!info) return undefined;
    return info.direct ? { service: info.service, direct: true } : { service: info.service, channel: info.channel, direct: false };
  }

  // ---- Anmeldung der Dienste -----------------------------------------------------------

  /** Meldet die Chat-Plugins an oder ab, je nachdem, ob `chat.enabled` für irgendein Projekt gilt; wiederholt alle 60 Sekunden. */
  start(intervalMs: number = SYNC_INTERVAL_MS): void {
    void this.sync();
    this.timer = setInterval(() => void this.sync(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const p of this.deps.providers()) p.ext.onMessage?.(undefined);
    this.registered.clear();
  }

  /** Ist `chat.enabled` für irgendein Projekt an? */
  async anyEnabled(): Promise<boolean> {
    return (await this.deps.listProjects()).some((p) => this.deps.settings.enabled(p.id));
  }

  async sync(): Promise<void> {
    if (this.closed) return;
    try {
      const on = await this.anyEnabled();
      for (const p of this.deps.providers()) {
        if (on && !this.registered.has(p.service)) {
          p.ext.onMessage?.((event) => this.handle({ ...event, service: p.service }));
          this.registered.add(p.service);
        } else if (!on && this.registered.has(p.service)) {
          p.ext.onMessage?.(undefined);
          this.registered.delete(p.service);
        }
      }
    } catch (error) {
      this.deps.reportError(error, "chat");
    }
  }

  // ---- Eingehend -----------------------------------------------------------------------

  /**
   * Verarbeitet ein Ereignis aus dem Chat. Ein Fehler geht an `reportError` und wird weitergereicht: Der Dienst bestätigt das Ereignis dann nicht
   * und liefert es noch einmal. Als verarbeitet gilt es erst nach Erfolg; was bis zum Fehler schon entstand (Ticket, Aufgabe), setzt die Wiederholung fort.
   */
  async handle(event: ChatInbound): Promise<void> {
    try {
      await this.process(event);
    } catch (error) {
      this.deps.reportError(error, "chat");
      throw error;
    }
  }

  private provider(service: string): ChatProvider | undefined {
    return this.deps.providers().find((p) => p.service === service);
  }

  private async process(ev: ChatInbound): Promise<void> {
    const provider = this.provider(ev.service);
    if (!provider) return;
    if (ev.sender.bot) return; // nie Nachrichten von Bots (auch nicht von Quine selbst): keine Befehle aus Agent-Ausgaben
    const projects = await this.deps.listProjects();
    if (!projects.some((p) => this.deps.settings.enabled(p.id))) return; // `chat.enabled` für kein Projekt an: nichts passiert
    const key = `${ev.service}:${ev.id}`;
    if (!(await this.deps.store.begin(key))) return; // schon verarbeitet oder in Arbeit
    try {
      await this.dispatch(provider, ev, projects, key);
    } catch (error) {
      this.deps.store.release(key);
      throw error;
    }
    await this.deps.store.done(key);
  }

  private async dispatch(provider: ChatProvider, ev: ChatInbound, projects: Project[], key: string): Promise<void> {
    const text = ev.text.slice(0, MAX_INBOUND);
    const threadRef = ev.button !== undefined ? ev.ref : ev.replyTo;
    const taskId = threadRef === undefined ? undefined : await this.deps.store.taskOf(ev.service, threadRef);
    if (taskId !== undefined) return this.thread(provider, ev, text, taskId);
    if (ev.button !== undefined) return;
    const command = parseChatCommand(text, { inThread: false, direct: ev.direct });
    if (command.kind === "bind") return this.bind(provider, ev, command.code);
    if (command.kind === "new") return this.create(provider, ev, projects, command.text, key);
  }

  // ---- Binden --------------------------------------------------------------------------

  private async bind(provider: ChatProvider, ev: ChatInbound, code: string): Promise<void> {
    const result = await this.deps.accounts.redeem(ev.service, ev.sender.id, ev.sender.name, code);
    const base = { action: "chat.bind", target: { type: "chat-account", id: `${ev.service}:${ev.sender.id}` } };
    switch (result.status) {
      case "bound":
        await this.audit(chatActor(ev.service, ev.sender.id, result.userName, result.userId), { ...base, result: "ok", detail: "Chat-Konto gebunden" });
        return this.say(provider, ev.ref, `Dein Chat-Konto ist jetzt mit dem Quine-Benutzer ${sanitizeLine(result.userName, 100)} verbunden. Den Code bitte aus dem Chat löschen.`);
      case "locked":
        if (this.once(`locked:${ev.service}:${ev.sender.id}`)) {
          await this.audit(this.unbound(ev), { ...base, result: "denied", code: "locked", detail: "zu viele Versuche" });
          await this.say(provider, ev.ref, "Zu viele falsche Versuche. Bitte später noch einmal.");
        }
        return;
      case "conflict":
        await this.audit(this.unbound(ev), { ...base, result: "denied", code: "conflict", detail: "Chat-Konto schon gebunden" });
        return this.say(provider, ev.ref, "Dieses Chat-Konto ist schon gebunden. Es muss zuerst in Quine gelöst werden.");
      case "refused":
        await this.audit(this.unbound(ev), { ...base, result: "denied", code: "refused", detail: "Benutzer gesperrt oder zu viele Konten" });
        return this.say(provider, ev.ref, "Das Konto lässt sich nicht verbinden.");
      default:
        await this.audit(this.unbound(ev), { ...base, result: "denied", code: "invalid_code", detail: "Code ungültig oder abgelaufen" });
        return this.say(provider, ev.ref, "Der Code ist ungültig oder abgelaufen.");
    }
  }

  // ---- Aufgabe anlegen -----------------------------------------------------------------

  private async create(provider: ChatProvider, ev: ChatInbound, projects: Project[], rawText: string, key: string): Promise<void> {
    const channel = `${ev.service}:${ev.channel}`;
    let candidates = projects.filter((p) => this.deps.settings.enabled(p.id) && (ev.direct ? this.deps.settings.directMessages(p.id) : this.deps.settings.channels(p.id).includes(channel)));
    if (candidates.length === 0) return; // kein freigeschalteter Kanal (oder Direktnachrichten aus): still ignorieren
    const identity = await this.deps.accounts.resolve(ev.service, ev.sender.id);
    const actor = this.actorOf(ev, identity);
    const base = { action: "chat.task.create", target: { type: "task", id: "" } };
    if (identity.kind === "none") {
      await this.audit(actor, { ...base, result: "denied", code: "unbound", detail: "Chat-Konto nicht gebunden" });
      if (this.once(`hint:${ev.service}:${ev.sender.id}`)) await this.say(provider, ev.ref, UNBOUND_HINT);
      return;
    }
    let text = rawText;
    if (ev.direct && candidates.length > 1) {
      // In Direktnachrichten nennt ein Präfix `<Projekt>: …` das Projekt, wenn es mehrere gibt.
      const named = /^([^:\n]{1,80}):[ \t]*([\s\S]+)$/.exec(rawText);
      const hit = named ? candidates.filter((p) => p.name.toLowerCase() === (named[1] as string).trim().toLowerCase()) : [];
      if (hit.length !== 1) {
        const names = candidates.filter((p) => !identity.disabled && identity.can("task.create", p.id)).map((p) => sanitizeLine(p.name, 60));
        if (names.length === 0) {
          await this.audit(actor, { ...base, result: "denied", code: "forbidden", detail: "kein Recht in einem Projekt" });
          return this.say(provider, ev.ref, DENIED_HINT);
        }
        return this.say(provider, ev.ref, `Für welches Projekt? Schreib „@quine <Projekt>: Text“. Projekte: ${names.join(", ")}`);
      }
      candidates = hit;
      text = (named?.[2] as string).trim();
    }
    if (candidates.length > 1) {
      this.deps.log.warn("Kanal gehört zu mehreren Projekten: nichts wird angelegt", { service: ev.service });
      return;
    }
    const project = candidates[0] as Project;
    const denied = this.denied(identity, "task.create", project.id);
    if (denied) {
      await this.audit(actor, { ...base, projectId: project.id, result: "denied", code: "forbidden", detail: denied });
      return this.say(provider, ev.ref, DENIED_HINT);
    }
    const title = titleOf(text);
    const body = inboundText(text);
    if (title === "") return;
    const detail = `Titel ${title.length} Zeichen, Text ${body.length} Zeichen`;
    // Hat das Projekt einen Tracker mit `createIssue`, entsteht zuerst das Ticket (Quelle der Wahrheit). Scheitert das (auch die Fähigkeitsprobe), entsteht keine Aufgabe.
    // Was für dieses Ereignis schon entstand, steht im Store: Eine Wiederholung nach einem Fehler legt weder ein zweites Ticket noch eine zweite Aufgabe an.
    const progress = await this.deps.store.progressOf(key);
    let task = progress.taskId === undefined ? undefined : await this.deps.getTask(progress.taskId);
    let source: Task["source"] = progress.ticket === undefined ? { kind: "chat" } : { kind: "tracker", externalId: progress.ticket.externalId, url: progress.ticket.url };
    const tracker = this.deps.tracker(project);
    let ticketUnsaved = false; // Ticket existiert, aber der Fortschritt ließ sich nicht speichern: eine Wiederholung würde ein zweites Ticket anlegen
    if (task === undefined && progress.ticket === undefined && tracker !== undefined) {
      try {
        // Nur ein Tracker, der `createIssue` nachweislich nicht anbietet, führt zu einer Aufgabe ohne Ticket; scheitert die Probe, ist das ein Ticket-Fehler.
        let offered = hasTrackerMethod(tracker.provider, "createIssue");
        if (offered) {
          const probe = await this.deps.cache.check(tracker.provider, tracker.pluginId, tracker.project);
          if (probe.failed) throw new Error("Fähigkeiten des Trackers nicht lesbar");
          offered = probe.value.createIssue;
        }
        if (offered) {
          const audited = auditedTrackerExtensions(tracker.provider, { audit: this.deps.audit, projectId: project.id, actor, pluginId: tracker.pluginId, cache: this.deps.cache });
          const outcome = await audited.createIssue(tracker.project, { title, body: `${body}\n\n_Angelegt aus dem Chat._` });
          if (outcome.status === "ok") {
            source = { kind: "tracker", externalId: outcome.value.externalId, url: outcome.value.url };
            ticketUnsaved = !(await this.remember(key, { ticket: { externalId: outcome.value.externalId, url: outcome.value.url } }));
          }
        }
      } catch (error) {
        this.deps.reportError(error, "chat");
        await this.audit(actor, { ...base, projectId: project.id, result: "failed", code: "ticket_failed", detail: `${detail}; Ticket konnte nicht angelegt werden` });
        await this.say(provider, ev.ref, "Das Ticket im Tracker konnte nicht angelegt werden, deshalb gibt es keine Aufgabe. Bitte später noch einmal versuchen.");
        return;
      }
    }
    if (task === undefined) {
      try {
        task = await this.deps.uow.run((tx, out) => this.deps.tasks.createTaskFrom(tx, out, { projectId: project.id, title, body, priority: DEFAULT_PRIORITY, dependsOn: [], createdBy: identity.userId }, source));
      } catch (error) {
        await this.audit(actor, { ...base, projectId: project.id, result: "failed", code: "create_failed", detail });
        await this.say(provider, ev.ref, "Die Aufgabe konnte nicht angelegt werden.");
        if (ticketUnsaved) return; // nicht wiederholen lassen: sonst entstünde ein zweites Ticket
        throw error; // der Dienst liefert das Ereignis noch einmal; ein schon angelegtes Ticket wird dann wiederverwendet
      }
      await this.remember(key, { taskId: task.id });
    } else {
      source = task.source;
    }
    const ticket = source.kind === "tracker" ? source.url : undefined;
    try {
      await this.deps.store.link(ev.service, ev.ref, task.id, { service: ev.service, channel: ev.channel, direct: ev.direct, root: ev.ref });
    } catch (error) {
      this.deps.reportError(error, "chat"); // nach der Anlage nicht werfen: eine Wiederholung legte sonst eine zweite Aufgabe an
    }
    await this.audit(actor, { action: "chat.task.create", projectId: project.id, target: { type: "task", id: task.id }, result: "ok", detail: ticket === undefined ? detail : `${detail}; Ticket ${source.externalId ?? ""}` });
    const lines = [`Aufgabe angelegt: ${title}`, `${this.deps.webPublicUrl}/tasks/${task.id}`];
    if (ticket !== undefined) lines.push(`Ticket: ${ticket}`);
    await this.say(provider, ev.ref, lines.join("\n"), task.id);
  }

  // ---- Thread --------------------------------------------------------------------------

  private async thread(provider: ChatProvider, ev: ChatInbound, text: string, taskId: Id): Promise<void> {
    const task = await this.deps.getTask(taskId);
    const info = await this.deps.store.infoOf(taskId);
    if (!task || !info) return;
    const project = await this.deps.getProject(task.projectId);
    if (!project || !this.deps.settings.enabled(project.id)) return;
    // Kanal (oder Direktnachricht) muss noch freigeschaltet sein und zum Thread passen; der Absender wird getrennt geprüft.
    if (info.service !== ev.service || info.channel !== ev.channel || info.direct !== ev.direct) return;
    if (ev.direct ? !this.deps.settings.directMessages(project.id) : !this.deps.settings.channels(project.id).includes(`${ev.service}:${ev.channel}`)) return;
    const identity = await this.deps.accounts.resolve(ev.service, ev.sender.id);
    const actor = this.actorOf(ev, identity);
    const command = ev.button !== undefined ? (ev.button === "approve" ? ({ kind: "approve", note: "" } as const) : ({ kind: "reject", reason: "" } as const)) : parseChatCommand(text, { inThread: true, direct: ev.direct });
    const action = command.kind === "approve" ? "chat.plan.approve" : command.kind === "reject" ? "chat.plan.reject" : "chat.answer";
    const base = { action, projectId: project.id, target: { type: "task", id: task.id } };
    if (identity.kind === "none") {
      await this.audit(actor, { ...base, result: "denied", code: "unbound", detail: "Chat-Konto nicht gebunden" });
      if (this.once(`hint:${ev.service}:${ev.sender.id}`)) await this.say(provider, ev.ref, UNBOUND_HINT);
      return;
    }
    const right: Right = command.kind === "approve" || command.kind === "reject" ? "plan.approve" : "task.answer";
    const denied = this.denied(identity, right, project.id);
    if (denied) {
      await this.audit(actor, { ...base, result: "denied", code: "forbidden", detail: denied });
      return this.say(provider, ev.ref, DENIED_HINT);
    }
    const reply = async (message: string): Promise<void> => {
      await this.say(provider, ev.ref, message, task.id);
    };
    try {
      if (command.kind === "approve" || command.kind === "reject") {
        const plan = (await this.deps.listPlans(task.id)).at(-1);
        if (task.status !== "awaiting-approval" || !plan || plan.approval) {
          await this.audit(actor, { ...base, result: "failed", code: "invalid_state", detail: `Status ${task.status}` });
          return reply(`Es gibt keinen Plan, der auf Freigabe wartet (Status: ${task.status}).`);
        }
        // Die Entscheidung gilt nur für den Plan der Nachricht, auf die sich Antwort oder Button beziehen (nie blind für den neuesten).
        const planRef = ev.button !== undefined ? ev.ref : ev.replyTo;
        const messagePlan = planRef === undefined ? undefined : await this.deps.store.planOf(ev.service, planRef);
        if (messagePlan !== plan.id) {
          await this.audit(actor, { ...base, result: "failed", code: "invalid_state", detail: "Plan veraltet" });
          return reply("Dieser Plan ist nicht mehr aktuell, bitte auf die neueste Plan-Nachricht antworten.");
        }
        if (command.kind === "reject" && command.reason === "") {
          await this.audit(actor, { ...base, result: "denied", code: "reason_missing", detail: "ohne Grund" });
          return reply("Bitte mit Grund ablehnen: „ablehnen <Grund>“ als Antwort im Thread.");
        }
        if (command.kind === "approve") {
          const note = inboundText(command.note, MAX_REASON);
          await this.deps.tasks.approvePlan(plan.id, { by: identity.userId, ...(note === "" ? {} : { comment: note }) });
          await this.audit(actor, { ...base, result: "ok", detail: note === "" ? "freigegeben" : `freigegeben, Hinweis ${note.length} Zeichen` });
          return reply("Plan freigegeben.");
        }
        const reason = inboundText(command.reason, MAX_REASON);
        await this.deps.tasks.rejectPlan(plan.id, { by: identity.userId, comment: reason });
        await this.audit(actor, { ...base, result: "ok", detail: `abgelehnt, Grund ${reason.length} Zeichen` });
        return reply("Plan abgelehnt. Quine plant neu.");
      }
      if (command.kind !== "answer") return;
      const outcome = await this.deps.clarifications.answerFromChat(task.id, { text: command.text, by: identity.name });
      await this.audit(actor, { ...base, result: "ok", detail: `Antwort ${command.text.length} Zeichen` });
      return reply(outcome.resolved ? "Danke, die Antwort ist angekommen." : "Danke, gespeichert. Es fehlen noch Antworten.");
    } catch (error) {
      if (!(error instanceof ApiError)) {
        await this.audit(actor, { ...base, result: "failed", code: "internal", detail: "Fehler" });
        await reply("Das hat nicht geklappt.");
        throw error; // der Dienst liefert das Ereignis noch einmal
      }
      await this.audit(actor, { ...base, result: "failed", code: error.code, detail: error.code });
      return reply(sanitizeLine(error.message, 300));
    }
  }

  // ---- Ausgehend -----------------------------------------------------------------------

  /** Ereignis des Event-Busses: Rückfragen, Plan, Status und Ergebnis gehen als Antwort in den Thread. Wirft nie; Reihenfolge bleibt erhalten. */
  handleEvent(event: FactoryEvent): Promise<void> {
    if (event.type !== "task.status") return Promise.resolve();
    const run = this.outbound.then(() => this.notify(event.taskId, event.status));
    this.outbound = run.catch(() => undefined);
    return run.catch((error: unknown) => this.deps.reportError(error, "chat"));
  }

  private async notify(taskId: Id, status: string): Promise<void> {
    const needsYou = status === "waiting-for-info" || status === "awaiting-approval";
    const note = STATUS_NOTES[status];
    if (!needsYou && !note) return;
    const info = await this.deps.store.infoOf(taskId);
    if (!info) return;
    const provider = this.provider(info.service);
    const task = await this.deps.getTask(taskId);
    if (!provider || !task) return;
    const project = await this.deps.getProject(task.projectId);
    if (!project || !this.deps.settings.enabled(project.id)) return;
    const mode = this.deps.settings.events(project.id);
    if (mode === "off" || (mode === "needs-you" && !needsYou)) return;
    const link = `${this.deps.webPublicUrl}/tasks/${task.id}`;
    const title = sanitizeLine(task.title, 120);
    let text: string;
    let buttons: ChatButton[] | undefined;
    let planId: Id | undefined;
    if (status === "waiting-for-info") {
      const view = await this.deps.clarificationView(task);
      const questions = view?.round?.questions ?? [];
      if (questions.length === 0) return;
      text = `Rückfrage zu „${title}“:\n\n${questions.map((q) => `${q.number}. ${sanitizeLine(q.text, 300)}`).join("\n")}\n\nAntworte auf diese Nachricht mit „1: …“ je Frage oder frei.\n${link}`;
    } else if (status === "awaiting-approval") {
      const plan = (await this.deps.listPlans(task.id)).at(-1);
      if (!plan || plan.approval) return;
      planId = plan.id;
      text = `Plan zu „${title}“ wartet auf Freigabe:\n\n${sanitizeLine(plan.summary, 600)}\n(${plan.steps.length} Schritte, ${plan.files.length} Dateien)\n\nAntworte mit „freigeben“ oder „ablehnen <Grund>“.\n${link}`;
      if ((await readChatCapabilities(provider.ext)).buttons) buttons = [{ id: "approve", label: "Freigeben" }, { id: "reject", label: "Ablehnen" }];
    } else {
      text = `${title}: ${(note as { text: string }).text}\n${link}`;
    }
    const sent = await this.send(provider, info.root, text, task.id, buttons);
    if (planId !== undefined && sent !== undefined) await this.deps.store.linkPlan(provider.service, sent, planId);
  }

  // ---- Hilfen --------------------------------------------------------------------------

  /** Antwortet auf eine Nachricht; mit `taskId` zählt auch die gesendete Nachricht als Thread der Aufgabe. Fehler blockieren nie (`reportError`). */
  private async say(provider: ChatProvider, ref: string, text: string, taskId?: Id): Promise<void> {
    await this.send(provider, ref, text, taskId);
  }

  /** Wie `say`, liefert aber den Verweis der gesendeten Nachricht (falls der Dienst einen nennt). */
  private async send(provider: ChatProvider, ref: string, text: string, taskId?: Id, buttons?: ChatButton[]): Promise<string | undefined> {
    if (provider.ext.reply === undefined) return undefined;
    try {
      const sent = await provider.ext.reply(ref, outboundText(text), buttons === undefined ? undefined : { buttons });
      if (typeof sent?.ref !== "string" || sent.ref === "") return undefined;
      if (taskId !== undefined) await this.deps.store.link(provider.service, sent.ref, taskId);
      return sent.ref;
    } catch (error) {
      this.deps.reportError(error, "chat");
      return undefined;
    }
  }

  /** Hält den Fortschritt eines Ereignisses fest; ein Fehler dabei bricht nichts ab (es ist dann nur eine Wiederholung nicht mehr sicher). */
  private async remember(key: string, part: ChatProgress): Promise<boolean> {
    try {
      await this.deps.store.setProgress(key, part);
      return true;
    } catch (error) {
      this.deps.reportError(error, "chat");
      return false;
    }
  }

  private actorOf(ev: ChatInbound, identity: ChatIdentity): AuditActor {
    return identity.kind === "user" ? chatActor(ev.service, ev.sender.id, identity.name, identity.userId) : this.unbound(ev);
  }

  private unbound(ev: ChatInbound): AuditActor {
    return chatActor(ev.service, ev.sender.id, sanitizeLine(ev.sender.name, 100));
  }

  /** Grund der Ablehnung (für das Audit-Log) oder `undefined`, wenn der Benutzer darf */
  private denied(identity: ChatIdentity, right: Right, projectId: Id): string | undefined {
    if (identity.kind !== "user") return "nicht gebunden";
    if (identity.disabled) return "Benutzer gesperrt oder Konto mehrdeutig";
    return identity.can(right, projectId) ? undefined : `Recht ${right} fehlt`;
  }

  private async audit(actor: AuditActor, entry: { action: string; projectId?: string; target: { type: string; id: string }; result: AuditResult; code?: string; detail?: string }): Promise<void> {
    try {
      await this.deps.audit.record({ actor, ...entry });
    } catch (error) {
      this.deps.reportError(error, "chat-audit");
    }
  }

  /** `true` höchstens einmal je Intervall und Schlüssel (Hinweise, Sperrmeldungen) */
  private once(key: string): boolean {
    const now = this.deps.now().getTime();
    for (const [k, at] of this.hints) if (at + HINT_INTERVAL_MS <= now) this.hints.delete(k);
    if (this.hints.has(key)) return false;
    this.hints.set(key, now);
    return true;
  }
}
