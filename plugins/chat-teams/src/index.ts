import type { Logger, Notifier, PluginFactory, TriggerSource } from "@quine/plugin-sdk";
import { BUTTON_IDS, BUTTON_KEY, SERVICE, TEAMS_CHANNEL, parseRef, translateActivity, type InboundEvent, type TeamsActivity } from "./activity.js";
import { APP_ID_SECRET, TeamsClient, isAllowedServiceUrl } from "./client.js";
import { createKeyProvider, tokenKid, verifyBearer, type KeyProvider } from "./auth.js";

export { ALLOWED_SERVICE_HOSTS, TeamsClient, TeamsError, scrub } from "./client.js";
export { translateActivity, type InboundEvent, type TeamsActivity } from "./activity.js";
export { createKeyProvider, verifyBearer } from "./auth.js";

/**
 * Chat-Plugin für Microsoft Teams (Entscheidung 0042, Baustein D), Teilstand ohne Netzzugang nach innen. Das Bot Framework liefert
 * Aktivitäten per HTTPS-POST an eine öffentliche Adresse; das Plugin lauscht nirgends. `ingest` ist der einzige Eingang für eine spätere
 * Route des Servers oder ein Relay (Frage: inbox/2026-12-15-chat-teams-oeffentliche-adresse.md). Ausgehend antwortet es über den Connector.
 */

export interface ChatMessage {
  id: string;
  ref: string;
  replyTo?: string;
  sender: { id: string; name: string; bot: boolean };
  text: string;
  at: string;
}

export type InboundHandler = (event: InboundEvent) => Promise<void>;

export interface ChatSettings {
  tenantId: string;
  notifyConversationRef: string;
}

export const DEFAULT_SETTINGS: Readonly<ChatSettings> = { tenantId: "", notifyConversationRef: "" };
export const MAX_RECENT = 500;
export const MAX_SERVICE_URLS = 1000;

export type IngestResult = { status: "ok" } | { status: "ignored" } | { status: "no-handler" } | { status: "unauthorized"; reason: string };

export interface TeamsChatDeps {
  client: TeamsClient;
  log: Logger;
  settings?: Partial<ChatSettings>;
  /** App-ID (Audience des eingehenden Tokens); wird erst beim Aufruf gelesen */
  appId: () => Promise<string | undefined>;
  keys?: KeyProvider;
  /** Sekunden seit 1970 */
  now?: () => number;
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 200) ?? "";

export class TeamsChat implements TriggerSource, Notifier {
  readonly id = "chat-teams";
  readonly service = SERVICE;
  readonly settings: ChatSettings;
  private handler: InboundHandler | undefined;
  private readonly recent: ChatMessage[] = [];
  private readonly serviceUrls = new Map<string, string>();
  private readonly keys: KeyProvider;
  private readonly now: () => number;

  constructor(private readonly deps: TeamsChatDeps) {
    this.settings = { ...DEFAULT_SETTINGS, ...deps.settings };
    this.keys = deps.keys ?? createKeyProvider();
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  capabilities(): { threads: boolean; buttons: boolean; edit: boolean; files: boolean } {
    return { threads: true, buttons: true, edit: false, files: false };
  }

  async reply(threadRef: string, text: string, options: { buttons?: readonly { id: string; label: string }[] } = {}): Promise<{ ref: string }> {
    const ref = parseRef(threadRef);
    if (ref === undefined) throw new Error("Ungültiger Verweis auf eine Nachricht");
    const serviceUrl = this.serviceUrls.get(ref.conversation);
    if (serviceUrl === undefined) throw new Error("Konversation unbekannt (noch keine Aktivität gesehen)");
    const buttons = (options.buttons ?? []).filter((b) => (BUTTON_IDS as readonly string[]).includes(b.id));
    const sent = await this.deps.client.send({ serviceUrl, conversation: ref.conversation, text, replyTo: ref.activity, buttons }, BUTTON_KEY);
    return { ref: `${ref.conversation}|${sent.id}` };
  }

  /** Kein Verlauf abrufbar: nur die seit dem Start gesehenen Nachrichten (höchstens `MAX_RECENT`). */
  async listReplies(threadRef: string, since?: string): Promise<ChatMessage[]> {
    const from = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
    return this.recent.filter((m) => m.replyTo === threadRef && Date.parse(m.at) > from).map((m) => ({ ...m }));
  }

  /** Meldet den Empfänger an oder ab. Startet nichts: kein Listener, keine Abfrage. */
  onMessage(handler: InboundHandler | undefined): void {
    this.handler = handler;
  }

  /**
   * Einziger Eingang: prüft das Bearer-Token und den Mandanten, übersetzt die Aktivität und ruft den Empfänger genau einmal. Wirft, wenn
   * der Empfänger wirft (der Aufrufer meldet dem Bot Framework dann einen Fehler und die Aktivität kommt erneut).
   */
  async ingest(activity: TeamsActivity, authorization: string | undefined): Promise<IngestResult> {
    if (activity.channelId !== TEAMS_CHANNEL) return { status: "unauthorized", reason: "Kanal nicht erlaubt" };
    if (typeof activity.serviceUrl !== "string" || !isAllowedServiceUrl(activity.serviceUrl)) return { status: "unauthorized", reason: "serviceUrl nicht erlaubt" };
    const appId = (await this.deps.appId()) ?? "";
    let verdict;
    try {
      verdict = verifyBearer(authorization, { keys: await this.keys(tokenKid(authorization)), appId, serviceUrl: activity.serviceUrl, now: this.now(), channelId: activity.channelId });
    } catch (error) {
      this.deps.log.warn(`Teams: Schlüssel nicht abrufbar: ${describe(error)}`);
      return { status: "unauthorized", reason: "Schlüssel nicht abrufbar" };
    }
    if (!verdict.ok) return { status: "unauthorized", reason: verdict.reason };
    if (this.handler === undefined) return { status: "no-handler" };
    const translated = translateActivity(activity, { tenantId: this.settings.tenantId });
    if (translated === undefined) return { status: "ignored" };
    if (translated.serviceUrl !== undefined) this.rememberUrl(translated.conversation, translated.serviceUrl);
    const { event } = translated;
    if (event.button === undefined) this.remember({ id: event.id, ref: event.ref, ...(event.replyTo === undefined ? {} : { replyTo: event.replyTo }), sender: event.sender, text: event.text, at: event.at ?? new Date().toISOString() });
    await this.handler(event);
    return { status: "ok" };
  }

  async start(_onTrigger: Parameters<TriggerSource["start"]>[0]): Promise<void> {
    // Lauscht bewusst nirgends: Der Eingang ist `ingest`.
  }

  async stop(): Promise<void> {
    this.handler = undefined;
  }

  async notify(input: { title: string; body: string; url?: string; level: "info" | "action" | "error" }): Promise<void> {
    const conversation = this.settings.notifyConversationRef;
    if (conversation === "") {
      this.deps.log.debug("Teams: notifyConversationRef ist nicht gesetzt, keine Benachrichtigung");
      return;
    }
    const serviceUrl = this.serviceUrls.get(conversation);
    if (serviceUrl === undefined) {
      this.deps.log.debug("Teams: Konversation für Benachrichtigungen noch unbekannt, keine Benachrichtigung");
      return;
    }
    const text = [input.title, input.body, input.url].filter((p): p is string => p !== undefined && p !== "").join("\n");
    await this.deps.client.send({ serviceUrl, conversation, text }, BUTTON_KEY);
  }

  private rememberUrl(conversation: string, serviceUrl: string): void {
    // Kanal-Beiträge tragen ";messageid=…": die URL zusätzlich unter der Kanal-ID ohne Anhang merken (Ziel für neue Nachrichten).
    const base = conversation.split(";")[0] ?? conversation;
    for (const key of base === conversation ? [conversation] : [conversation, base]) {
      this.serviceUrls.delete(key);
      this.serviceUrls.set(key, serviceUrl);
    }
    while (this.serviceUrls.size > MAX_SERVICE_URLS) this.serviceUrls.delete(this.serviceUrls.keys().next().value as string);
  }

  private remember(message: ChatMessage): void {
    this.recent.push(message);
    if (this.recent.length > MAX_RECENT) this.recent.splice(0, this.recent.length - MAX_RECENT);
  }
}

export function parseSettings(config: Record<string, unknown>): Partial<ChatSettings> {
  const out: Partial<ChatSettings> = {};
  if (typeof config["tenantId"] === "string") out.tenantId = config["tenantId"];
  if (typeof config["notifyConversationRef"] === "string") out.notifyConversationRef = config["notifyConversationRef"];
  return out;
}

/** Plugin-Fabrik: Secrets erst beim Aufruf, nie beim Laden; kein Listener, keine Abfrage. */
const factory: PluginFactory<TeamsChat> = (ctx) =>
  new TeamsChat({ client: new TeamsClient({ secrets: ctx.secrets }), log: ctx.log, settings: parseSettings(ctx.config), appId: () => ctx.secrets(APP_ID_SECRET) });

export default factory;
