import type { Logger, Notifier, PluginFactory, TriggerSource } from "@quine/plugin-sdk";
import { SlackClient, SlackError, type SlackButton, type SlackMessage } from "./client.js";
import { defaultSocketFactory, runSocketMode, type Envelope, type SocketFactory } from "./socket.js";

export { API_BASE, APP_TOKEN_SECRET, BOT_TOKEN_SECRET, SlackClient, SlackError, escapeText, scrub } from "./client.js";
export { backoffMs, runSocketMode, type Envelope, type SocketFactory, type SocketLike } from "./socket.js";

/**
 * Chat-Plugin für Slack (Entscheidung 0042, Baustein C): Die App verbindet sich per Socket Mode (WebSocket, die App öffnet die Verbindung),
 * braucht also keine öffentliche Adresse. Das Plugin setzt `Notifier` und `TriggerSource` um und bietet die Gesprächs-Erweiterung des
 * Servers an (`service`, `capabilities`, `reply`, `listReplies`, `onMessage`; Typen: `apps/server/src/chat-extensions.ts`, nicht im SDK).
 *
 * Es entscheidet nichts: Es übersetzt Umschläge in Ereignisse und reicht sie an den Server, der Konten, Kanäle und Rechte prüft. Der Text
 * der Nachrichten ist Fremdtext (Daten): Die Kodierung von Slack (`<@U…>`, `<#C…|name>`, `<url|text>`, `&amp;`) wird in lesbaren Klartext
 * gewandelt, damit nichts als Erwähnung oder Link weiterwirkt; nur die Erwähnung des Bots am Anfang wird zu `@quine`. Die Tokens kommen
 * nur aus den Secrets `SLACK_BOT_TOKEN` und `SLACK_APP_TOKEN`.
 */

/** Ereignis an den Server (Form von `ChatInbound` aus `apps/server/src/chat-extensions.ts`) */
export interface InboundEvent {
  service: string;
  id: string;
  channel: string;
  direct: boolean;
  sender: { id: string; name: string; bot: boolean };
  text: string;
  ref: string;
  replyTo?: string;
  button?: "approve" | "reject";
  at?: string;
}

export type InboundHandler = (event: InboundEvent) => Promise<void>;

export interface ChatMessage {
  id: string;
  ref: string;
  replyTo?: string;
  sender: { id: string; name: string; bot: boolean };
  text: string;
  at: string;
}

export interface ChatSettings {
  maxBackoffSeconds: number;
  /** Kanal für Benachrichtigungen (`Notifier`); leer: keine */
  notifyChannelId: string;
}

export const DEFAULT_SETTINGS: Readonly<ChatSettings> = { maxBackoffSeconds: 60, notifyChannelId: "" };
export const ACTION_PREFIX = "qn:";
/** Wie viele Zuordnungen Nachricht → Wurzel des Threads und Anker von Slash-Befehlen das Plugin im Speicher hält */
export const MAX_REMEMBERED = 500;
const REF = /^([CGD][A-Z0-9]{1,30}):(\d{1,12}\.\d{1,8})$/;
/** Anlege-Befehl wie `NEW_TASK` in `apps/server/src/chat-extensions.ts` (mit nicht leerem Text) */
const NEW_TASK = /^\s*(?:@quine\b|\/quine(?:@[A-Za-z0-9_]+)?[ \t]+neu\b)[ \t]*[:,]?[ \t]*(\S[\s\S]*)$/i;
const BUTTON_IDS = ["approve", "reject"] as const;
/** Nachrichtenarten, die Menschen (und Bots) schreiben; Bearbeitungen, Löschungen, Beitritte usw. gehören nicht dazu */
const MESSAGE_SUBTYPES = new Set<string | undefined>([undefined, "bot_message", "thread_broadcast", "file_share"]);

export interface SlackChatDeps {
  client: SlackClient;
  log: Logger;
  settings?: Partial<ChatSettings>;
  socketFactory?: SocketFactory;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/**
 * Slack-Kodierung in Klartext: `<@U1|name>` → `@name`, `<#C1|name>` → `#name`, `<!here>` → `here`, `<url|text>` → `text (url)`, `<url>` → `url`,
 * danach `&lt;`, `&gt;`, `&amp;`. Nichts davon bleibt als Steuerzeichen von Slack stehen.
 */
export function decodeText(text: string): string {
  return text
    .replace(/<([^<>]*)>/g, (_all, inner: string) => {
      const [target = "", label] = inner.split("|", 2) as [string, string | undefined];
      if (target.startsWith("@")) return `@${label ?? target.slice(1)}`;
      if (target.startsWith("#")) return `#${label ?? target.slice(1)}`;
      if (target.startsWith("!")) return label ?? target.slice(1).split("^")[0] ?? "";
      return label === undefined || label === target ? target : `${label} (${target})`;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const toIso = (ts: string): string => new Date(Number(ts) * 1000).toISOString();

/** Kurzmeldung eines Fehlers fürs Log: Fehler der API sind schon ohne Token; alles andere nur die erste Zeile, gekürzt. */
function describe(error: unknown): string {
  if (error instanceof SlackError) return error.message;
  return (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 200) ?? "";
}

export class SlackChat implements TriggerSource, Notifier {
  readonly id = "chat-slack";
  /** Kennung des Dienstes für den Server (zugleich der Anbieter der Identität) */
  readonly service = "slack";
  readonly settings: ChatSettings;
  private handler: InboundHandler | undefined;
  private abort: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private bot: { userId: string; botId?: string } | undefined;
  /** Nachricht (`<kanal>:<ts>`) → Wurzel des Threads (`ts`), damit Antworten im richtigen Thread landen */
  private readonly roots = new Map<string, string>();
  /** Thread (`<kanal>:<wurzel>`) → Verweis der letzten eigenen Nachricht mit Buttons (Plan-Nachricht). Slack nennt bei Antworten nur die Wurzel; der Server ordnet die Freigabe aber der Nachricht zu, auf die sich die Antwort bezieht. */
  private readonly planRefs = new Map<string, string>();
  /** Thread (`<kanal>:<wurzel>`) → Verweis der letzten Nachricht, die als Antwort im Thread eine Aufgabe angelegt hat (`@quine neu …`); der Server verknüpft genau diese Nachricht mit der Aufgabe. */
  private readonly triggerRefs = new Map<string, string>();
  /** Anker von Slash-Befehlen je `trigger_id` (eine erneute Zustellung legt keine zweite Nachricht an) */
  private readonly anchors = new Map<string, string>();

  constructor(private readonly deps: SlackChatDeps) {
    this.settings = { ...DEFAULT_SETTINGS, ...deps.settings };
  }

  // ---- Gesprächs-Erweiterung -----------------------------------------------------------

  capabilities(): { threads: boolean; buttons: boolean; edit: boolean; files: boolean } {
    return { threads: true, buttons: true, edit: false, files: false };
  }

  /** Antwortet im Thread der Nachricht `threadRef` (`<kanal>:<ts>`); Buttons (nur freigeben/ablehnen) als Block unter dem Text. */
  async reply(threadRef: string, text: string, options: { buttons?: readonly { id: string; label: string }[] } = {}): Promise<{ ref: string }> {
    const m = REF.exec(threadRef);
    if (!m) throw new Error("Ungültiger Verweis auf eine Nachricht");
    const channel = m[1] as string;
    const root = this.roots.get(threadRef) ?? (m[2] as string);
    const buttons: SlackButton[] = (options.buttons ?? []).filter((b) => (BUTTON_IDS as readonly string[]).includes(b.id)).map((b) => ({ action_id: `${ACTION_PREFIX}${b.id}`, text: b.label }));
    const sent = await this.deps.client.postMessage({ channel, text, threadTs: root, buttons });
    const ref = `${sent.channel}:${sent.ts}`;
    this.remember(ref, root);
    if (buttons.length > 0) {
      const key = `${channel}:${root}`;
      this.planRefs.delete(key);
      this.planRefs.set(key, ref);
      while (this.planRefs.size > MAX_REMEMBERED) this.planRefs.delete(this.planRefs.keys().next().value as string);
    }
    return { ref };
  }

  /** Antworten im Thread seit `since`: Slack kann den Verlauf lesen (`conversations.replies`); die Wurzel selbst gehört nicht dazu. */
  async listReplies(threadRef: string, since?: string): Promise<ChatMessage[]> {
    const m = REF.exec(threadRef);
    if (!m) throw new Error("Ungültiger Verweis auf eine Nachricht");
    const channel = m[1] as string;
    const root = this.roots.get(threadRef) ?? (m[2] as string);
    const from = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
    const oldest = Number.isFinite(from) ? (from / 1000).toFixed(6) : undefined;
    const messages = await this.deps.client.replies({ channel, ts: root, ...(oldest === undefined ? {} : { oldest }) });
    const bot = await this.identity().catch(() => undefined);
    return messages
      .filter((x) => x.ts !== root && Date.parse(toIso(x.ts)) > from)
      .map((x) => ({
        id: `msg:${channel}:${x.ts}`,
        ref: `${channel}:${x.ts}`,
        replyTo: `${channel}:${root}`,
        sender: this.senderOf(x, bot),
        text: decodeText(x.text ?? ""),
        at: toIso(x.ts),
      }));
  }

  /** Meldet den Empfänger der Ereignisse an (und öffnet die Verbindung) oder ab (`undefined`, schließt sie). */
  onMessage(handler: InboundHandler | undefined): void {
    this.handler = handler;
    if (handler === undefined) void this.halt();
    else this.run();
  }

  // ---- TriggerSource und Notifier ------------------------------------------------------

  /**
   * Der Server verbindet das Plugin über `onMessage`, nicht über `onTrigger`: Aus welchem Kanal und von wem eine Nachricht kommt, prüft er
   * (Konten, Rechte, Kanäle); das Plugin kennt keine Projekte und löst deshalb nie selbst eine Aufgabe aus.
   */
  async start(_onTrigger: Parameters<TriggerSource["start"]>[0]): Promise<void> {
    if (this.handler !== undefined) this.run();
  }

  async stop(): Promise<void> {
    this.handler = undefined;
    await this.halt();
  }

  async notify(input: { title: string; body: string; url?: string; level: "info" | "action" | "error" }): Promise<void> {
    const channel = this.settings.notifyChannelId;
    if (channel === "") {
      this.deps.log.debug("Slack: notifyChannelId ist nicht gesetzt, keine Benachrichtigung");
      return;
    }
    const text = [input.title, input.body, input.url].filter((p): p is string => p !== undefined && p !== "").join("\n");
    await this.deps.client.postMessage({ channel, text });
  }

  // ---- Verbindung ----------------------------------------------------------------------

  /** Läuft die Verbindung? */
  get running(): boolean {
    return this.loop !== undefined;
  }

  private run(): void {
    if (this.loop !== undefined) return;
    const abort = new AbortController();
    this.abort = abort;
    this.loop = runSocketMode({
      client: this.deps.client,
      log: this.deps.log,
      signal: abort.signal,
      factory: this.deps.socketFactory ?? defaultSocketFactory,
      sleep: this.deps.sleep ?? defaultSleep,
      maxBackoffSeconds: this.settings.maxBackoffSeconds,
      ...(this.deps.setTimer ? { setTimer: this.deps.setTimer } : {}),
      onEnvelope: (envelope) => this.handle(envelope),
    }).finally(() => {
      if (this.abort === abort) {
        this.loop = undefined;
        this.abort = undefined;
      }
    });
  }

  private async halt(): Promise<void> {
    const loop = this.loop;
    this.abort?.abort();
    this.loop = undefined;
    this.abort = undefined;
    await loop?.catch(() => undefined);
  }

  private async identity(): Promise<{ userId: string; botId?: string }> {
    this.bot ??= await this.deps.client.authTest();
    return this.bot;
  }

  /** Verarbeitet einen Umschlag; wirft bei Fehlern (dann bestätigt `runSocketMode` nicht und Slack stellt erneut zu). */
  async handle(envelope: Envelope): Promise<void> {
    const handler = this.handler;
    if (handler === undefined) throw new Error("Kein Empfänger angemeldet"); // abgemeldet: nichts bestätigen
    const event = await this.translate(envelope);
    if (event !== undefined) await handler(event);
  }

  /** Umschlag → Ereignis; `undefined` für alles, was der Server nie sehen soll (andere Arten, eigene Nachrichten, Bearbeitungen). */
  async translate(envelope: Envelope): Promise<InboundEvent | undefined> {
    const payload = envelope.payload;
    if (!isRecord(payload)) return undefined;
    if (envelope.type === "events_api") {
      const bot = await this.identity();
      const event = this.fromEvent(payload, bot);
      if (event?.replyTo !== undefined) {
        const root = event.replyTo;
        const anchor = await this.anchorOf(root, event.ref, bot);
        event.replyTo = anchor.ref;
        // Nur der erste Anlege-Befehl eines Threads, in dem noch nichts verknüpft ist (kein Plan, kein Auslöser, Wurzel kein Befehl), wird
        // Auslöser. Spätere `@quine …`-Antworten (z. B. `<@BOT> 1: ja`) oder ein zweites `neu` verarbeitet der Server als Antwort.
        if (anchor.known && anchor.ref === root && !this.triggerRefs.has(root) && !event.sender.bot && NEW_TASK.test(event.text)) this.setTrigger(root, event.ref);
      } else if (event !== undefined && !event.sender.bot && NEW_TASK.test(event.text)) {
        this.setTrigger(event.ref, event.ref); // Aufgabe an der Wurzel: der Thread ist verknüpft, Antworten beziehen sich auf die Wurzel
      }
      return event;
    }
    if (envelope.type === "slash_commands") return this.fromCommand(payload, envelope.envelope_id);
    if (envelope.type === "interactive") return this.fromInteractive(payload, envelope.envelope_id);
    return undefined;
  }

  private setTrigger(rootRef: string, ref: string): void {
    this.triggerRefs.delete(rootRef);
    this.triggerRefs.set(rootRef, ref);
    while (this.triggerRefs.size > MAX_REMEMBERED) this.triggerRefs.delete(this.triggerRefs.keys().next().value as string);
  }

  /**
   * Antworten in einem Thread beziehen sich bei Slack nur auf die Wurzel. Als Bezug gilt (Rangfolge):
   * 1. die letzte Nachricht mit Buttons (Plan-Nachricht) dieses Threads: aus dem Speicher, sonst (nach einem Neustart) aus dem Verlauf bei Slack;
   * 2. ohne Plan der Auslöser des Threads: die Wurzel, wenn sie selbst die Aufgabe angelegt hat, sonst die **erste** Antwort, die per
   *    `@quine …` eine Aufgabe angelegt hat (der Server verknüpft genau diese Nachricht). Aus dem Speicher, sonst aus dem Verlauf;
   * 3. sonst die Wurzel. Die Nachricht selbst ist nie ihr eigener Bezug.
   * `known: false`, wenn der Verlauf nicht lesbar war; dann wird auch kein neuer Auslöser gemerkt.
   */
  private async anchorOf(rootRef: string, ref: string, bot: { userId: string; botId?: string }): Promise<{ ref: string; known: boolean }> {
    const known = this.planRefs.get(rootRef);
    if (known !== undefined) return { ref: known, known: true };
    const trigger = this.triggerRefs.get(rootRef);
    const m = REF.exec(rootRef);
    const own = REF.exec(ref);
    if (!m || !own) return { ref: rootRef, known: true };
    if (trigger !== undefined && trigger !== ref) return { ref: trigger, known: true };
    try {
      const messages = await this.deps.client.replies({ channel: m[1] as string, ts: m[2] as string });
      const before = messages.filter((x) => x.ts !== m[2] && Number(x.ts) < Number(own[2]));
      const isOwn = (x: SlackMessage): boolean => x.user === bot.userId || (bot.botId !== undefined && x.bot_id === bot.botId);
      const plan = before
        .filter((x) => isOwn(x) && JSON.stringify(x.blocks ?? []).includes(`"${ACTION_PREFIX}`))
        .sort((a, b) => Number(a.ts) - Number(b.ts))
        .at(-1);
      if (plan !== undefined) return { ref: `${m[1]}:${plan.ts}`, known: true };
      const mention = new RegExp(`^\\s*<@${bot.userId.replace(/[^A-Za-z0-9]/g, "")}(\\|[^<>]*)?>`);
      const isCreate = (x: SlackMessage): boolean => !isOwn(x) && x.bot_id === undefined && typeof x.text === "string" && NEW_TASK.test(decodeText(x.text.replace(mention, "@quine")));
      const rootMessage = messages.find((x) => x.ts === m[2]);
      if (rootMessage !== undefined && isCreate(rootMessage)) {
        this.setTrigger(rootRef, rootRef);
        return { ref: rootRef, known: true };
      }
      const created = before
        .filter(isCreate)
        .sort((a, b) => Number(a.ts) - Number(b.ts))
        .at(0);
      if (created === undefined) return { ref: rootRef, known: true };
      const createdRef = `${m[1]}:${created.ts}`;
      this.setTrigger(rootRef, createdRef);
      return { ref: createdRef, known: true };
    } catch {
      return { ref: rootRef, known: false }; // Verlauf nicht lesbar: Bezug bleibt die Wurzel
    }
  }

  private senderOf(m: Pick<SlackMessage, "user" | "bot_id" | "username" | "subtype">, bot: { userId: string; botId?: string } | undefined): ChatMessage["sender"] {
    const id = m.user ?? m.bot_id ?? "unknown";
    const isBot = m.bot_id !== undefined || m.subtype === "bot_message" || id === bot?.userId;
    return { id, name: (m.username ?? id).slice(0, 100), bot: isBot };
  }

  private fromEvent(payload: Record<string, unknown>, bot: { userId: string; botId?: string }): InboundEvent | undefined {
    const e = payload["event"];
    if (!isRecord(e) || (e["type"] !== "message" && e["type"] !== "app_mention")) return undefined;
    const subtype = str(e["subtype"]);
    if (!MESSAGE_SUBTYPES.has(subtype)) return undefined;
    const channel = str(e["channel"]);
    const ts = str(e["ts"]);
    const raw = e["text"];
    if (channel === undefined || ts === undefined || typeof raw !== "string" || raw === "") return undefined;
    const user = str(e["user"]);
    const botId = str(e["bot_id"]);
    if (user === bot.userId || (botId !== undefined && botId === bot.botId)) return undefined; // eigene Nachrichten
    if (user === undefined && botId === undefined) return undefined; // ohne Absender kein Konto
    const threadTs = str(e["thread_ts"]);
    const ref = `${channel}:${ts}`;
    const root = threadTs !== undefined && threadTs !== ts ? threadTs : undefined;
    if (root !== undefined) this.remember(ref, root);
    // `<@BOT> …` gilt wie `@quine …`; alles andere an der Kodierung wird entschärft (Daten).
    const mention = new RegExp(`^\\s*<@${bot.userId.replace(/[^A-Za-z0-9]/g, "")}(\\|[^<>]*)?>`);
    const text = decodeText(raw.replace(mention, "@quine"));
    const sender = this.senderOf({ ...(user === undefined ? {} : { user }), ...(botId === undefined ? {} : { bot_id: botId }), ...(str(e["username"]) === undefined ? {} : { username: str(e["username"]) as string }), ...(subtype === undefined ? {} : { subtype }) }, bot);
    return {
      service: this.service,
      // Dieselbe Nachricht kann als `message` und als `app_mention` kommen: gleiche Kennung, damit der Server sie nur einmal verarbeitet.
      id: `msg:${ref}`,
      channel,
      direct: e["channel_type"] === "im",
      sender,
      text,
      ref,
      ...(root === undefined ? {} : { replyTo: `${channel}:${root}` }),
      at: toIso(ts),
    };
  }

  /** `/quine neu …` → Text `/quine neu …`. Ein Slash-Befehl hat keine Nachricht; der Anker (eine Nachricht im Kanal) wird zum Thread. */
  private async fromCommand(p: Record<string, unknown>, envelopeId: string | undefined): Promise<InboundEvent | undefined> {
    const channel = str(p["channel_id"]);
    const user = str(p["user_id"]);
    if (channel === undefined || user === undefined) return undefined;
    const key = str(p["trigger_id"]) ?? envelopeId ?? "";
    const args = typeof p["text"] === "string" ? p["text"].trim() : "";
    const text = decodeText(`/quine ${args}`.trim());
    let ref = this.anchors.get(key);
    if (ref === undefined) {
      const name = str(p["user_name"]) ?? user;
      const sent = await this.deps.client.postMessage({ channel, text: `${name}: ${text}`.slice(0, 300) });
      ref = `${sent.channel}:${sent.ts}`;
      this.remember(ref, sent.ts);
      this.anchors.set(key, ref);
      while (this.anchors.size > MAX_REMEMBERED) this.anchors.delete(this.anchors.keys().next().value as string);
    }
    return { service: this.service, id: `cmd:${key}`, channel, direct: channel.startsWith("D"), sender: { id: user, name: (str(p["user_name"]) ?? user).slice(0, 100), bot: false }, text, ref };
  }

  private fromInteractive(p: Record<string, unknown>, envelopeId: string | undefined): InboundEvent | undefined {
    if (p["type"] !== "block_actions") return undefined;
    const action = Array.isArray(p["actions"]) ? p["actions"].find(isRecord) : undefined;
    const actionId = action === undefined ? undefined : str(action["action_id"]);
    if (actionId === undefined || !actionId.startsWith(ACTION_PREFIX)) return undefined;
    const button = actionId.slice(ACTION_PREFIX.length);
    if (!(BUTTON_IDS as readonly string[]).includes(button)) return undefined;
    const container = isRecord(p["container"]) ? p["container"] : {};
    const message = isRecord(p["message"]) ? p["message"] : {};
    const channel = str(isRecord(p["channel"]) ? p["channel"]["id"] : undefined) ?? str(container["channel_id"]);
    const ts = str(message["ts"]) ?? str(container["message_ts"]);
    const user = isRecord(p["user"]) ? p["user"] : {};
    const userId = str(user["id"]);
    if (channel === undefined || ts === undefined || userId === undefined) return undefined;
    const root = str(message["thread_ts"]) ?? str(container["thread_ts"]);
    if (root !== undefined) this.remember(`${channel}:${ts}`, root);
    return {
      service: this.service,
      id: `btn:${str(p["trigger_id"]) ?? envelopeId ?? ts}`,
      channel,
      direct: channel.startsWith("D"),
      sender: { id: userId, name: (str(user["username"]) ?? str(user["name"]) ?? userId).slice(0, 100), bot: false },
      text: "",
      ref: `${channel}:${ts}`,
      button: button as "approve" | "reject",
    };
  }

  private remember(ref: string, root: string): void {
    this.roots.delete(ref);
    this.roots.set(ref, root);
    while (this.roots.size > MAX_REMEMBERED) this.roots.delete(this.roots.keys().next().value as string);
  }
}

/** Liest die Konfiguration aus plugins.json (schon vom Host gegen das Schema geprüft; hier nur die Typen). */
export function parseSettings(config: Record<string, unknown>): Partial<ChatSettings> {
  const out: Partial<ChatSettings> = {};
  if (typeof config["maxBackoffSeconds"] === "number") out.maxBackoffSeconds = config["maxBackoffSeconds"];
  if (typeof config["notifyChannelId"] === "string") out.notifyChannelId = config["notifyChannelId"];
  return out;
}

/** Plugin-Fabrik. Die Tokens werden erst bei einem Aufruf gelesen, nie beim Laden; ohne Empfänger (`onMessage`) wird keine Verbindung geöffnet. */
const factory: PluginFactory<SlackChat> = (ctx) => new SlackChat({ client: new SlackClient({ secrets: ctx.secrets }), log: ctx.log, settings: parseSettings(ctx.config) });

export default factory;
