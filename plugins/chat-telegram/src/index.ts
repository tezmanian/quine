import type { Logger, Notifier, PluginFactory, TriggerSource } from "@quine/plugin-sdk";
import { TelegramClient, TelegramError, TOKEN_SECRET, type InlineButton, type TelegramCallbackQuery, type TelegramMessage, type TelegramUpdate } from "./client.js";

export { API_BASE, TelegramClient, TelegramError, TOKEN_SECRET, scrub, type TelegramUpdate } from "./client.js";

/**
 * Chat-Plugin für Telegram (Entscheidung 0042, Baustein A): Der Bot fragt die Bot API per long polling ab (`getUpdates`), braucht also
 * keine öffentliche Adresse. Das Plugin setzt `Notifier` und `TriggerSource` um und bietet die Gesprächs-Erweiterung des Servers an
 * (`service`, `capabilities`, `reply`, `listReplies`, `onMessage`; Typen: `apps/server/src/chat-extensions.ts`, nicht im SDK).
 *
 * Es entscheidet nichts: Es übersetzt Updates in Ereignisse und reicht sie an den Server, der Konten, Kanäle und Rechte prüft. Der Text
 * der Nachrichten wird nicht gelesen, nur durchgereicht (Daten). Das Token kommt nur aus dem Secret `TELEGRAM_BOT_TOKEN`.
 */

/** Ereignis an den Server (Form von `ChatInbound` aus `apps/server/src/chat-extensions.ts`, ohne `service`: das setzt der Server) */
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
  pollTimeoutSeconds: number;
  maxBackoffSeconds: number;
  /** Chat für Benachrichtigungen (`Notifier`); leer: keine */
  notifyChatId: string;
}

export const DEFAULT_SETTINGS: Readonly<ChatSettings> = { pollTimeoutSeconds: 25, maxBackoffSeconds: 60, notifyChatId: "" };
/** Mindestzahl der Fehlversuche für dasselbe Update, bevor es (als unbrauchbar) übersprungen werden darf */
export const MAX_ATTEMPTS = 10;
/**
 * Mindestdauer seit dem ersten Fehlversuch, bevor ein Update übersprungen werden darf (1 Stunde). Beide Grenzen müssen erreicht sein:
 * Ein vorübergehender Ausfall von Minuten (Datenbank, Speicher) verwirft so kein Update; ein dauerhaft unbrauchbares Update hält die
 * Abfrage höchstens etwa eine Stunde auf. Telegram hält Updates 24 Stunden vor.
 */
export const SKIP_AFTER_MS = 60 * 60 * 1000;
/** Wie viele Nachrichten `listReplies` im Speicher hält */
export const MAX_RECENT = 500;
export const CALLBACK_PREFIX = "qn:";
const REF = /^(-?\d{1,20}):(\d{1,12})$/;

const BUTTON_IDS = ["approve", "reject"] as const;

export interface TelegramChatDeps {
  client: TelegramClient;
  log: Logger;
  settings?: Partial<ChatSettings>;
  /** Wartet `ms` Millisekunden oder bis `signal` abbricht (Tests ersetzen es) */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Uhr in Millisekunden (Tests ersetzen sie) */
  now?: () => number;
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

const nameOf = (u: { id: number; first_name?: string; last_name?: string; username?: string }): string => {
  const full = [u.first_name, u.last_name].filter((p): p is string => p !== undefined && p !== "").join(" ");
  return (full !== "" ? full : (u.username ?? String(u.id))).slice(0, 100);
};

/** Kurzmeldung eines Fehlers fürs Log: Fehler der API sind schon ohne Token; alles andere nur die erste Zeile, gekürzt. */
function describe(error: unknown): string {
  if (error instanceof TelegramError) return error.message;
  return (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 200) ?? "";
}

export class TelegramChat implements TriggerSource, Notifier {
  readonly id = "chat-telegram";
  /** Kennung des Dienstes für den Server (zugleich der Anbieter der Identität) */
  readonly service = "telegram";
  readonly settings: ChatSettings;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private handler: InboundHandler | undefined;
  private abort: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private offset: number | undefined;
  private bot: { id: number; username?: string } | undefined;
  private failures = 0;
  private readonly now: () => number;
  /** Fehlversuche je Update: Anzahl und Zeitpunkt des ersten Fehlschlags */
  private readonly attempts = new Map<number, { count: number; since: number }>();
  private readonly recent: ChatMessage[] = [];
  private fatalLogged = false;

  constructor(private readonly deps: TelegramChatDeps) {
    this.settings = { ...DEFAULT_SETTINGS, ...deps.settings };
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
  }

  // ---- Gesprächs-Erweiterung -----------------------------------------------------------

  capabilities(): { threads: boolean; buttons: boolean; edit: boolean; files: boolean } {
    return { threads: true, buttons: true, edit: false, files: false };
  }

  /** Antwortet auf die Nachricht `threadRef` (`<chat>:<nachricht>`); Buttons als Inline-Tastatur. */
  async reply(threadRef: string, text: string, options: { buttons?: readonly { id: string; label: string }[] } = {}): Promise<{ ref: string }> {
    const m = REF.exec(threadRef);
    if (!m) throw new Error("Ungültiger Verweis auf eine Nachricht");
    const buttons: InlineButton[] = (options.buttons ?? []).filter((b) => (BUTTON_IDS as readonly string[]).includes(b.id)).map((b) => ({ text: b.label.slice(0, 40), callback_data: `${CALLBACK_PREFIX}${b.id}` }));
    const sent = await this.deps.client.sendMessage({ chatId: m[1] as string, text, replyTo: Number(m[2]), buttons });
    return { ref: `${sent.chat.id}:${sent.message_id}` };
  }

  /** Telegram kennt keine Abfrage des Verlaufs; es gibt nur, was das Polling seit dem Start gesehen hat (höchstens `MAX_RECENT`). */
  async listReplies(threadRef: string, since?: string): Promise<ChatMessage[]> {
    const from = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
    return this.recent.filter((m) => m.replyTo === threadRef && Date.parse(m.at) > from).map((m) => ({ ...m }));
  }

  /** Meldet den Empfänger der Ereignisse an (und startet das Polling) oder ab (`undefined`, stoppt es). */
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
    const chat = this.settings.notifyChatId;
    if (chat === "") {
      this.deps.log.debug("Telegram: notifyChatId ist nicht gesetzt, keine Benachrichtigung");
      return;
    }
    const text = [input.title, input.body, input.url].filter((p): p is string => p !== undefined && p !== "").join("\n");
    await this.deps.client.sendMessage({ chatId: chat, text });
  }

  // ---- Polling -------------------------------------------------------------------------

  /** Läuft das Polling? */
  get running(): boolean {
    return this.loop !== undefined;
  }

  private run(): void {
    if (this.loop !== undefined) return;
    const abort = new AbortController();
    this.abort = abort;
    this.loop = this.poll(abort.signal).finally(() => {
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

  /** Pause nach dem n-ten Fehler in Folge: 1, 2, 4 … Sekunden bis `maxBackoffSeconds`; bei 429 die Angabe von Telegram. */
  backoffMs(error: unknown): number {
    const max = this.settings.maxBackoffSeconds * 1000;
    if (error instanceof TelegramError && error.retryAfter !== undefined) return Math.min(max, Math.max(1, error.retryAfter) * 1000);
    if (error instanceof TelegramError && error.fatal) return max;
    return Math.min(max, 1000 * 2 ** Math.max(0, this.failures - 1));
  }

  private async poll(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && this.handler !== undefined) {
      try {
        await this.pollOnce(signal);
        this.failures = 0;
        this.fatalLogged = false;
      } catch (error) {
        if (signal.aborted) return;
        this.failures++;
        const wait = this.backoffMs(error);
        if (error instanceof TelegramError && error.fatal) {
          if (!this.fatalLogged) this.deps.log.error(`${describe(error)}; nächster Versuch in ${Math.round(wait / 1000)} s`);
          this.fatalLogged = true;
        } else {
          this.deps.log.warn(`${describe(error)}; nächster Versuch in ${Math.round(wait / 1000)} s`);
        }
        await this.sleep(wait, signal);
      }
    }
  }

  /**
   * Eine Abfrage: holt Updates und reicht sie der Reihe nach an den Empfänger. Der Offset (Bestätigung bei Telegram) rückt erst vor, wenn der
   * Empfänger ein Update ohne Fehler verarbeitet hat; sonst kommt es mit der nächsten Abfrage erneut. Übersprungen wird es erst, wenn es
   * mindestens `MAX_ATTEMPTS`-mal und seit mindestens `SKIP_AFTER_MS` scheitert, damit ein unbrauchbares Update nicht alles blockiert, ein
   * kurzer Ausfall aber kein Update verwirft. Wirft bei Fehlern der API und der Verarbeitung.
   */
  async pollOnce(signal?: AbortSignal): Promise<{ processed: number }> {
    if (this.bot === undefined) {
      const me = await this.deps.client.getMe(signal);
      this.bot = { id: me.id, ...(me.username === undefined ? {} : { username: me.username }) };
    }
    const updates = await this.deps.client.getUpdates({ ...(this.offset === undefined ? {} : { offset: this.offset }), timeoutSeconds: this.settings.pollTimeoutSeconds }, signal);
    let processed = 0;
    for (const update of [...updates].sort((a, b) => a.update_id - b.update_id)) {
      if (this.offset !== undefined && update.update_id < this.offset) continue;
      const handler = this.handler;
      if (handler === undefined) return { processed }; // abgemeldet: nichts mehr bestätigen
      const event = this.translate(update);
      if (event !== undefined) {
        try {
          await handler(event);
        } catch (error) {
          const previous = this.attempts.get(update.update_id);
          const entry = { count: (previous?.count ?? 0) + 1, since: previous?.since ?? this.now() };
          this.attempts.set(update.update_id, entry);
          if (entry.count < MAX_ATTEMPTS || this.now() - entry.since < SKIP_AFTER_MS) throw error;
          const minutes = Math.round((this.now() - entry.since) / 60_000);
          this.deps.log.error(`Update ${update.update_id} wird nach ${entry.count} Versuchen in ${minutes} min übersprungen: ${describe(error)}`);
        }
        this.attempts.delete(update.update_id);
        if (update.callback_query !== undefined) await this.deps.client.answerCallbackQuery(update.callback_query.id).catch((error: unknown) => this.deps.log.warn(describe(error)));
        processed++;
      }
      this.offset = update.update_id + 1;
    }
    return { processed };
  }

  /** Update → Ereignis; `undefined` für alles, was der Server nie sehen soll (andere Update-Arten, Kanalbeiträge, anonyme Absender). */
  translate(update: TelegramUpdate): InboundEvent | undefined {
    if (update.message !== undefined) return this.fromMessage(update.update_id, update.message);
    if (update.callback_query !== undefined) return this.fromCallback(update.update_id, update.callback_query);
    return undefined;
  }

  private sender(from: NonNullable<TelegramMessage["from"]>): InboundEvent["sender"] {
    return { id: String(from.id), name: nameOf(from), bot: from.is_bot === true || from.id === this.bot?.id };
  }

  private fromMessage(updateId: number, message: TelegramMessage): InboundEvent | undefined {
    // Beiträge in Kanälen und anonyme Gruppenadmins haben keinen Absender, den man an ein Konto binden könnte.
    if (message.from === undefined || message.sender_chat !== undefined || message.chat.type === "channel") return undefined;
    if (typeof message.text !== "string" || message.text === "") return undefined;
    const channel = String(message.chat.id);
    const ref = `${channel}:${message.message_id}`;
    const replyTo = message.reply_to_message === undefined ? undefined : `${channel}:${message.reply_to_message.message_id}`;
    // `@meinbot …` gilt wie `@quine …`; der Name des Bots ist Sache des Betreibers.
    const username = this.bot?.username;
    const text = username === undefined ? message.text : message.text.replace(new RegExp(`^\\s*@${username.replace(/[^A-Za-z0-9_]/g, "")}\\b`, "i"), "@quine");
    const event: InboundEvent = {
      service: this.service,
      id: String(updateId),
      channel,
      direct: message.chat.type === "private",
      sender: this.sender(message.from),
      text,
      ref,
      ...(replyTo === undefined ? {} : { replyTo }),
      ...(message.date === undefined ? {} : { at: new Date(message.date * 1000).toISOString() }),
    };
    this.remember({ id: event.id, ref, ...(replyTo === undefined ? {} : { replyTo }), sender: event.sender, text, at: event.at ?? new Date().toISOString() });
    return event;
  }

  private fromCallback(updateId: number, query: TelegramCallbackQuery): InboundEvent | undefined {
    const message = query.message;
    if (message === undefined || typeof query.data !== "string" || !query.data.startsWith(CALLBACK_PREFIX)) return undefined;
    const button = query.data.slice(CALLBACK_PREFIX.length);
    if (!(BUTTON_IDS as readonly string[]).includes(button)) return undefined;
    const channel = String(message.chat.id);
    return {
      service: this.service,
      id: String(updateId),
      channel,
      direct: message.chat.type === "private",
      sender: this.sender(query.from),
      text: "",
      ref: `${channel}:${message.message_id}`,
      button: button as "approve" | "reject",
    };
  }

  private remember(message: ChatMessage): void {
    this.recent.push(message);
    if (this.recent.length > MAX_RECENT) this.recent.splice(0, this.recent.length - MAX_RECENT);
  }
}

/** Liest die Konfiguration aus plugins.json (schon vom Host gegen das Schema geprüft; hier nur die Typen). */
export function parseSettings(config: Record<string, unknown>): Partial<ChatSettings> {
  const out: Partial<ChatSettings> = {};
  if (typeof config["pollTimeoutSeconds"] === "number") out.pollTimeoutSeconds = config["pollTimeoutSeconds"];
  if (typeof config["maxBackoffSeconds"] === "number") out.maxBackoffSeconds = config["maxBackoffSeconds"];
  if (typeof config["notifyChatId"] === "string") out.notifyChatId = config["notifyChatId"];
  return out;
}

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden; ohne Empfänger (`onMessage`) wird nichts abgefragt. */
const factory: PluginFactory<TelegramChat> = (ctx) => new TelegramChat({ client: new TelegramClient({ secrets: ctx.secrets }), log: ctx.log, settings: parseSettings(ctx.config) });

export default factory;
