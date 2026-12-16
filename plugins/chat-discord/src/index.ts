import type { Logger, Notifier, PluginFactory, TriggerSource } from "@quine/plugin-sdk";
import { BUTTON_IDS, CUSTOM_ID_PREFIX, DiscordClient, DiscordError, TOKEN_SECRET, type ButtonId, type DiscordInteraction, type DiscordMessage } from "./client.js";
import { Gateway, defaultSleep, type SocketFactory } from "./gateway.js";

export { API_BASE, DiscordClient, DiscordError, TOKEN_SECRET, scrub } from "./client.js";
export { FATAL_CLOSE_CODES, FATAL_PAUSE_MS, INTENTS, Gateway } from "./gateway.js";

/**
 * Chat-Plugin für Discord (Entscheidung 0042, Baustein B): Der Bot hält eine Verbindung zum Discord Gateway (WebSocket), braucht also keine
 * öffentliche Adresse. Das Plugin setzt `Notifier` und `TriggerSource` um und bietet die Gesprächs-Erweiterung des Servers an (`service`,
 * `capabilities`, `reply`, `listReplies`, `onMessage`; Typen: `apps/server/src/chat-extensions.ts`, nicht im SDK).
 *
 * Es entscheidet nichts: Es übersetzt Gateway-Ereignisse in Ereignisse für den Server, der Konten, Kanäle und Rechte prüft. Der Text der
 * Nachrichten wird nicht gelesen, nur durchgereicht (Daten). Das Token kommt nur aus dem Secret `DISCORD_BOT_TOKEN`. Ohne Empfänger
 * (`onMessage`, also bei `chat.enabled` aus) wird weder verbunden noch gesendet.
 *
 * Verarbeitungsfehler (Entscheidung zur Wiederholung, Lernregel retry-safe-event-handling): Das Gateway kennt keine Bestätigung wie der
 * Telegram-Offset und liefert ein Ereignis nie von selbst noch einmal. Das Plugin hält deshalb eine Warteschlange und wiederholt ein
 * Ereignis, dessen Verarbeitung der Server mit einem Fehler beendet, selbst (gleiche Ereignis-Kennung, der Server verarbeitet jede
 * Kennung höchstens einmal erfolgreich) mit Backoff, und überspringt es erst nach mindestens `MAX_ATTEMPTS` Versuchen und frühestens
 * `SKIP_AFTER_MS` nach dem ersten Fehlschlag; jeder Fehlversuch steht im Log, das Überspringen als Fehler. Die Warteschlange ist auf
 * `MAX_QUEUE` begrenzt (ältestes Ereignis fällt mit einer Fehlermeldung heraus). Ein Neustart des Plugins verwirft wartende Ereignisse.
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
  button?: ButtonId;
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
/** Mindestzahl der Fehlversuche für dasselbe Ereignis, bevor es (als unbrauchbar) übersprungen werden darf */
export const MAX_ATTEMPTS = 10;
/** Mindestdauer seit dem ersten Fehlversuch, bevor ein Ereignis übersprungen werden darf (1 Stunde); beide Grenzen müssen erreicht sein */
export const SKIP_AFTER_MS = 60 * 60 * 1000;
/** Wie viele Nachrichten `listReplies` im Speicher hält */
export const MAX_RECENT = 500;
/** Wie viele Ereignisse höchstens auf die Verarbeitung warten */
export const MAX_QUEUE = 1000;
const REF = /^(\d{1,25}):(\d{1,25})$/;

export interface DiscordChatDeps {
  client: DiscordClient;
  log: Logger;
  settings?: Partial<ChatSettings>;
  /** Wartet `ms` Millisekunden oder bis `signal` abbricht (Pausen bei Wiederholungen und Reconnect; Tests ersetzen es) */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Uhr in Millisekunden (Tests ersetzen sie) */
  now?: () => number;
  /** Gateway-Bausteine für Tests */
  gateway?: { createSocket?: SocketFactory; sleep?: (ms: number, signal: AbortSignal) => Promise<void>; timer?: (ms: number, signal: AbortSignal) => Promise<void>; random?: () => number };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Kurzmeldung eines Fehlers fürs Log: Fehler der API sind schon ohne Token; alles andere nur die erste Zeile, gekürzt. */
function describe(error: unknown): string {
  if (error instanceof DiscordError) return error.message;
  return (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 200) ?? "";
}

const nameOf = (u: { id: string; username?: string; global_name?: string | null }): string => (u.global_name ?? u.username ?? u.id).slice(0, 100);

interface Work {
  event: InboundEvent;
}

export class DiscordChat implements TriggerSource, Notifier {
  readonly id = "chat-discord";
  /** Kennung des Dienstes für den Server (zugleich der Anbieter der Identität) */
  readonly service = "discord";
  readonly settings: ChatSettings;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private handler: InboundHandler | undefined;
  private gateway: Gateway | undefined;
  private abort: AbortController | undefined;
  private pump: Promise<void> | undefined;
  private botId: string | undefined;
  private queue: Work[] = [];
  private readonly recent: ChatMessage[] = [];
  /** Fehlversuche je Ereignis: Anzahl und Zeitpunkt des ersten Fehlschlags */
  private readonly attempts = new Map<string, { count: number; since: number }>();

  constructor(private readonly deps: DiscordChatDeps) {
    this.settings = { ...DEFAULT_SETTINGS, ...deps.settings };
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
  }

  // ---- Gesprächs-Erweiterung -----------------------------------------------------------

  capabilities(): { threads: boolean; buttons: boolean; edit: boolean; files: boolean } {
    return { threads: true, buttons: true, edit: false, files: false };
  }

  /** Antwortet auf die Nachricht `threadRef` (`<kanal>:<nachricht>`); Buttons als Message Components (nur `approve`/`reject`). */
  async reply(threadRef: string, text: string, options: { buttons?: readonly { id: string; label: string }[] } = {}): Promise<{ ref: string }> {
    const m = REF.exec(threadRef);
    if (!m) throw new Error("Ungültiger Verweis auf eine Nachricht");
    const sent = await this.deps.client.sendMessage({ channelId: m[1] as string, text, replyTo: m[2] as string, ...(options.buttons === undefined ? {} : { buttons: options.buttons }) });
    return { ref: `${sent.channel_id}:${sent.id}` };
  }

  /** Das Gateway kennt keine Abfrage des Verlaufs; es gibt nur, was seit dem Start gesehen wurde (höchstens `MAX_RECENT`). */
  async listReplies(threadRef: string, since?: string): Promise<ChatMessage[]> {
    const from = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
    return this.recent.filter((m) => m.replyTo === threadRef && Date.parse(m.at) > from).map((m) => ({ ...m }));
  }

  /** Meldet den Empfänger der Ereignisse an (und verbindet mit dem Gateway) oder ab (`undefined`, trennt). */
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

  /** Sendet nur, solange ein Empfänger angemeldet ist (`chat.enabled` an) und `notifyChannelId` gesetzt ist. */
  async notify(input: { title: string; body: string; url?: string; level: "info" | "action" | "error" }): Promise<void> {
    const channel = this.settings.notifyChannelId;
    if (channel === "" || this.handler === undefined) {
      this.deps.log.debug("Discord: keine Benachrichtigung (notifyChannelId nicht gesetzt oder Chat aus)");
      return;
    }
    const text = [input.title, input.body, input.url].filter((p): p is string => p !== undefined && p !== "").join("\n");
    await this.deps.client.sendMessage({ channelId: channel, text });
  }

  // ---- Gateway -------------------------------------------------------------------------

  get running(): boolean {
    return this.gateway?.running === true;
  }

  private run(): void {
    if (this.gateway !== undefined) return;
    const abort = new AbortController();
    this.abort = abort;
    this.gateway = new Gateway({
      token: () => this.deps.client.token(),
      gatewayUrl: (signal) => this.deps.client.getGatewayUrl(signal),
      onDispatch: (type, data) => this.onDispatch(type, data),
      onReady: ({ botId }) => {
        this.botId = botId;
      },
      log: this.deps.log,
      maxBackoffSeconds: this.settings.maxBackoffSeconds,
      ...this.deps.gateway,
    });
    this.gateway.start();
  }

  private async halt(): Promise<void> {
    const gateway = this.gateway;
    const pump = this.pump;
    this.abort?.abort();
    this.gateway = undefined;
    this.abort = undefined;
    this.queue = [];
    await gateway?.stop();
    await pump?.catch(() => undefined);
  }

  private onDispatch(type: string, data: unknown): void {
    let event: InboundEvent | undefined;
    if (type === "MESSAGE_CREATE") event = this.fromMessage(data);
    else if (type === "INTERACTION_CREATE") event = this.fromInteraction(data);
    if (event === undefined) return;
    if (this.queue.length >= MAX_QUEUE) {
      const dropped = this.queue.shift();
      this.deps.log.error(`Discord: Warteschlange voll (${MAX_QUEUE}), Ereignis ${dropped?.event.id ?? "?"} wird verworfen`);
    }
    this.queue.push({ event });
    this.drain();
  }

  private drain(): void {
    if (this.pump !== undefined) return;
    const signal = this.abort?.signal;
    if (signal === undefined) return;
    this.pump = this.process(signal).finally(() => {
      this.pump = undefined;
      if (this.queue.length > 0 && !signal.aborted) this.drain();
    });
  }

  /**
   * Verarbeitet die Warteschlange der Reihe nach. Scheitert der Empfänger, wird dasselbe Ereignis (gleiche Kennung) nach einer Pause
   * erneut übergeben; übersprungen wird es erst nach `MAX_ATTEMPTS` Versuchen und `SKIP_AFTER_MS` seit dem ersten Fehlschlag.
   */
  private async process(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const work = this.queue[0];
      const handler = this.handler;
      if (work === undefined || handler === undefined) return;
      try {
        await handler(work.event);
      } catch (error) {
        if (signal.aborted) return;
        const previous = this.attempts.get(work.event.id);
        const entry = { count: (previous?.count ?? 0) + 1, since: previous?.since ?? this.now() };
        this.attempts.set(work.event.id, entry);
        if (entry.count < MAX_ATTEMPTS || this.now() - entry.since < SKIP_AFTER_MS) {
          const wait = Math.min(this.settings.maxBackoffSeconds * 1000, 1000 * 2 ** Math.min(entry.count - 1, 20));
          this.deps.log.warn(`Discord: Ereignis ${work.event.id} nicht verarbeitet (Versuch ${entry.count}): ${describe(error)}; nächster Versuch in ${Math.round(wait / 1000)} s`);
          await this.sleep(wait, signal);
          continue;
        }
        const minutes = Math.round((this.now() - entry.since) / 60_000);
        this.deps.log.error(`Discord: Ereignis ${work.event.id} wird nach ${entry.count} Versuchen in ${minutes} min übersprungen: ${describe(error)}`);
      }
      this.attempts.delete(work.event.id);
      if (this.queue[0] === work) this.queue.shift();
    }
  }

  // ---- Übersetzung ---------------------------------------------------------------------

  private isBot(user: { id: string; bot?: boolean }): boolean {
    return user.bot === true || user.id === this.botId;
  }

  /** MESSAGE_CREATE → Ereignis; `undefined` für Webhooks, Nachrichten ohne Text oder Absender und alles Unlesbare. */
  fromMessage(data: unknown): InboundEvent | undefined {
    if (!isRecord(data)) return undefined;
    const message = data as unknown as DiscordMessage;
    const id = str(message.id);
    const channel = str(message.channel_id);
    const author = message.author;
    if (id === undefined || channel === undefined || !isRecord(author) || str(author.id) === undefined) return undefined;
    if (message.webhook_id !== undefined) return undefined; // Webhooks haben keinen Absender, den man an ein Konto binden könnte
    if (typeof message.content !== "string" || message.content === "") return undefined;
    const sender = { id: author.id, name: nameOf(author), bot: this.isBot(author) };
    const ref = `${channel}:${id}`;
    const target = str(message.message_reference?.message_id);
    const replyTo = target === undefined ? undefined : `${str(message.message_reference?.channel_id) ?? channel}:${target}`;
    // `<@bot> …` gilt wie `@quine …`.
    const text = this.botId === undefined ? message.content : message.content.replace(new RegExp(`^\\s*<@!?${this.botId.replace(/\D/g, "")}>`), "@quine");
    const at = typeof message.timestamp === "string" && !Number.isNaN(Date.parse(message.timestamp)) ? new Date(message.timestamp).toISOString() : undefined;
    const event: InboundEvent = { service: this.service, id, channel, direct: message.guild_id === undefined, sender, text, ref, ...(replyTo === undefined ? {} : { replyTo }), ...(at === undefined ? {} : { at }) };
    this.remember({ id, ref, ...(replyTo === undefined ? {} : { replyTo }), sender, text, at: at ?? new Date(this.now()).toISOString() });
    return event;
  }

  /** INTERACTION_CREATE (Button) → Ereignis; antwortet sofort mit „Deferred Update“ (Frist 3 Sekunden), unabhängig von der Verarbeitung. */
  fromInteraction(data: unknown): InboundEvent | undefined {
    if (!isRecord(data)) return undefined;
    const interaction = data as unknown as DiscordInteraction;
    const customId = interaction.data?.custom_id;
    if (interaction.type !== 3 || typeof customId !== "string" || !customId.startsWith(CUSTOM_ID_PREFIX)) return undefined;
    const button = customId.slice(CUSTOM_ID_PREFIX.length);
    if (!(BUTTON_IDS as readonly string[]).includes(button)) return undefined;
    const message = interaction.message;
    const user = interaction.member?.user ?? interaction.user;
    const id = str(interaction.id);
    const channel = str(interaction.channel_id) ?? str(message?.channel_id);
    if (id === undefined || channel === undefined || !isRecord(user) || str(user.id) === undefined || str(message?.id) === undefined || str(interaction.token) === undefined) return undefined;
    this.deps.client.acknowledgeInteraction({ id, token: interaction.token }).catch((error: unknown) => this.deps.log.warn(describe(error)));
    return {
      service: this.service,
      id,
      channel,
      direct: interaction.guild_id === undefined,
      sender: { id: user.id, name: nameOf(user), bot: this.isBot(user) },
      text: "",
      ref: `${channel}:${message?.id as string}`,
      button: button as ButtonId,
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
  if (typeof config["maxBackoffSeconds"] === "number") out.maxBackoffSeconds = config["maxBackoffSeconds"];
  if (typeof config["notifyChannelId"] === "string") out.notifyChannelId = config["notifyChannelId"];
  return out;
}

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden; ohne Empfänger (`onMessage`) wird nicht verbunden. */
const factory: PluginFactory<DiscordChat> = (ctx) => new DiscordChat({ client: new DiscordClient({ secrets: ctx.secrets }), log: ctx.log, settings: parseSettings(ctx.config) });

export default factory;
