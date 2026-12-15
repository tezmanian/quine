import type { Logger, Notifier, PluginFactory, TriggerSource } from "@quine/plugin-sdk";
import { MatrixClient, MatrixError, TOKEN_SECRET, type MatrixEvent, type SyncResponse } from "./client.js";

export { MatrixClient, MatrixError, SYNC_FILTER, TOKEN_SECRET, scrub, type SyncResponse } from "./client.js";

/**
 * Chat-Plugin für Matrix (Entscheidung 0042, Baustein E): Das Bot-Konto fragt die Client-Server-API per `/sync` ab (long polling), braucht
 * also keine öffentliche Adresse. Das Plugin setzt `Notifier` und `TriggerSource` um und bietet die Gesprächs-Erweiterung des Servers an
 * (`service`, `capabilities`, `reply`, `listReplies`, `onMessage`; Typen: `apps/server/src/chat-extensions.ts`, nicht im SDK).
 *
 * Es entscheidet nichts: Es übersetzt Ereignisse und reicht sie an den Server, der Konten, Kanäle und Rechte prüft. Der Text der Nachrichten
 * wird nicht gelesen, nur durchgereicht (Daten). Das Token kommt nur aus dem Secret `MATRIX_ACCESS_TOKEN`. Einladungen nimmt das Plugin nie
 * an: Der Betreiber nimmt sie mit dem Bot-Konto selbst an. Verschlüsselte Räume (E2EE) kann es nicht lesen.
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
  homeserverUrl: string;
  syncTimeoutSeconds: number;
  maxBackoffSeconds: number;
  /** Matrix-ID des Bots; leer: per whoami */
  botUserId: string;
  /** Raum für Benachrichtigungen (`Notifier`); leer: keine */
  notifyRoomId: string;
}

export const DEFAULT_SETTINGS: Readonly<ChatSettings> = { homeserverUrl: "", syncTimeoutSeconds: 30, maxBackoffSeconds: 60, botUserId: "", notifyRoomId: "" };
/** Mindestzahl der Fehlversuche für dasselbe Ereignis, bevor es (als unbrauchbar) übersprungen werden darf */
export const MAX_ATTEMPTS = 10;
/** Mindestdauer seit dem ersten Fehlversuch, bevor ein Ereignis übersprungen werden darf (1 Stunde); beide Grenzen müssen erreicht sein */
export const SKIP_AFTER_MS = 60 * 60 * 1000;
/** Wie viele Nachrichten `listReplies` im Speicher hält */
export const MAX_RECENT = 500;
/** Verweis auf eine Nachricht: `<raum>|<ereignis>` (`|` kommt in Matrix-Kennungen nicht vor; Raum-IDs enthalten `:`) */
const REF = /^(![^\s|]{1,255})\|(\$[^\s|]{1,255})$/;

export interface MatrixChatDeps {
  client: MatrixClient;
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

/** Kurzmeldung eines Fehlers fürs Log: Fehler des Clients sind schon ohne Token; alles andere nur die erste Zeile, gekürzt. */
function describe(error: unknown): string {
  if (error instanceof MatrixError) return error.message;
  return (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 200) ?? "";
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Anzeigename für den Absender: der lokale Teil der Matrix-ID (`@bob:example.org` → `bob`) */
const nameOf = (userId: string): string => (/^@([^:]+):/.exec(userId)?.[1] ?? userId).slice(0, 100);

export class MatrixChat implements TriggerSource, Notifier {
  readonly id = "chat-matrix";
  /** Kennung des Dienstes für den Server (zugleich der Anbieter der Identität) */
  readonly service = "matrix";
  readonly settings: ChatSettings;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private handler: InboundHandler | undefined;
  private abort: AbortController | undefined;
  private loop: Promise<void> | undefined;
  /** `next_batch` der letzten vollständig verarbeiteten Antwort; `undefined` bis zur ersten Synchronisation */
  private since: string | undefined;
  private bot: { id: string; name?: string } | undefined;
  private failures = 0;
  private fatalLogged = false;
  /** Fehlversuche je Ereignis: Anzahl und Zeitpunkt des ersten Fehlschlags */
  private readonly attempts = new Map<string, { count: number; since: number }>();
  /** Ereignisse der laufenden Antwort, die schon erfolgreich verarbeitet sind (eine Wiederholung der Antwort übergeht sie) */
  private done = new Set<string>();
  private readonly joined = new Map<string, number>();
  private direct = new Set<string>();
  private readonly recent: ChatMessage[] = [];

  constructor(private readonly deps: MatrixChatDeps) {
    this.settings = { ...DEFAULT_SETTINGS, ...deps.settings };
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
  }

  // ---- Gesprächs-Erweiterung -----------------------------------------------------------

  /** Matrix kennt in der Standard-API keine Buttons: Freigabe nur per Wort. */
  capabilities(): { threads: boolean; buttons: boolean; edit: boolean; files: boolean } {
    return { threads: true, buttons: false, edit: false, files: false };
  }

  /** Antwortet auf die Nachricht `threadRef` (`<raum>|<ereignis>`) als Reply; Buttons gibt es nicht (der Server verlangt dann das Wort). */
  async reply(threadRef: string, text: string, _options: { buttons?: readonly { id: string; label: string }[] } = {}): Promise<{ ref: string }> {
    const m = REF.exec(threadRef);
    if (!m) throw new Error("Ungültiger Verweis auf eine Nachricht");
    const room = m[1] as string;
    const sent = await this.deps.client.sendMessage({ roomId: room, text, replyTo: m[2] as string });
    return { ref: `${room}|${sent.event_id}` };
  }

  /** Das Plugin hält keinen Verlauf: es gibt nur, was `/sync` seit dem Start gesehen hat (höchstens `MAX_RECENT`). */
  async listReplies(threadRef: string, since?: string): Promise<ChatMessage[]> {
    const from = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
    return this.recent.filter((m) => m.replyTo === threadRef && Date.parse(m.at) > from).map((m) => ({ ...m }));
  }

  /** Meldet den Empfänger der Ereignisse an (und startet die Abfrage) oder ab (`undefined`, stoppt sie). */
  onMessage(handler: InboundHandler | undefined): void {
    this.handler = handler;
    if (handler === undefined) void this.halt();
    else this.run();
  }

  // ---- TriggerSource und Notifier ------------------------------------------------------

  /**
   * Der Server verbindet das Plugin über `onMessage`, nicht über `onTrigger`: Aus welchem Raum und von wem eine Nachricht kommt, prüft er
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
    const room = this.settings.notifyRoomId;
    if (room === "") {
      this.deps.log.debug("Matrix: notifyRoomId ist nicht gesetzt, keine Benachrichtigung");
      return;
    }
    const text = [input.title, input.body, input.url].filter((p): p is string => p !== undefined && p !== "").join("\n");
    await this.deps.client.sendMessage({ roomId: room, text });
  }

  // ---- Abfrage -------------------------------------------------------------------------

  /** Läuft die Abfrage? */
  get running(): boolean {
    return this.loop !== undefined;
  }

  private run(): void {
    if (this.loop !== undefined) return;
    if (!this.deps.client.configured) {
      this.deps.log.warn("Matrix: homeserverUrl ist nicht gesetzt, das Plugin fragt nichts ab");
      return;
    }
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

  /** Pause nach dem n-ten Fehler in Folge: 1, 2, 4 … Sekunden bis `maxBackoffSeconds`; bei Ratenbegrenzung die Angabe des Servers. */
  backoffMs(error: unknown): number {
    const max = this.settings.maxBackoffSeconds * 1000;
    if (error instanceof MatrixError && error.retryAfterMs !== undefined) return Math.min(max, Math.max(1000, error.retryAfterMs));
    if (error instanceof MatrixError && error.fatal) return max;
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
        if (error instanceof MatrixError && error.fatal) {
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
   * Eine Abfrage. Die **erste** Synchronisation liefert nur den Ausgangspunkt (`next_batch`) und wird ohne Ereignisse übergangen: Der Verlauf
   * löst nie Aufgaben aus. Danach rückt `next_batch` erst vor, wenn der Empfänger alle Ereignisse der Antwort ohne Fehler verarbeitet hat;
   * sonst kommt die Antwort mit der nächsten Abfrage erneut (schon verarbeitete Ereignisse werden dabei übergangen). Übersprungen wird ein
   * Ereignis erst, wenn es mindestens `MAX_ATTEMPTS`-mal und seit mindestens `SKIP_AFTER_MS` scheitert. Wirft bei Fehlern des Homeservers
   * und der Verarbeitung.
   */
  async pollOnce(signal?: AbortSignal): Promise<{ processed: number }> {
    if (this.bot === undefined) {
      const id = this.settings.botUserId !== "" ? this.settings.botUserId : (await this.deps.client.whoami(signal)).user_id;
      const name = await this.deps.client.displayName(id, signal);
      this.bot = { id, ...(name === undefined ? {} : { name }) };
    }
    const first = this.since === undefined;
    const response = await this.deps.client.sync({ ...(this.since === undefined ? {} : { since: this.since }), timeoutSeconds: this.settings.syncTimeoutSeconds }, signal);
    if (typeof response.next_batch !== "string" || response.next_batch === "") throw new MatrixError("Matrix: /sync lieferte keinen next_batch");
    this.learn(response);
    if (first) {
      this.since = response.next_batch;
      return { processed: 0 };
    }
    let processed = 0;
    for (const { roomId, event } of this.events(response)) {
      if (this.done.has(event.event_id)) continue;
      const handler = this.handler;
      if (handler === undefined) return { processed }; // abgemeldet: nichts mehr bestätigen
      const translated = this.translate(roomId, event);
      if (translated !== undefined) {
        try {
          await handler(translated);
        } catch (error) {
          const previous = this.attempts.get(event.event_id);
          const entry = { count: (previous?.count ?? 0) + 1, since: previous?.since ?? this.now() };
          this.attempts.set(event.event_id, entry);
          if (entry.count < MAX_ATTEMPTS || this.now() - entry.since < SKIP_AFTER_MS) throw error;
          const minutes = Math.round((this.now() - entry.since) / 60_000);
          this.deps.log.error(`Ereignis ${event.event_id} wird nach ${entry.count} Versuchen in ${minutes} min übersprungen: ${describe(error)}`);
        }
        this.attempts.delete(event.event_id);
        processed++;
      }
      this.done.add(event.event_id);
    }
    if (this.handler === undefined) return { processed };
    this.since = response.next_batch;
    this.done = new Set();
    return { processed };
  }

  /** Merkt sich Direktchats (`m.direct`) und die Zahl der Mitglieder je Raum (nur die Zusammenfassung enthält sie, und nicht in jeder Antwort). */
  private learn(response: SyncResponse): void {
    for (const e of response.account_data?.events ?? []) {
      if (e.type !== "m.direct" || !isRecord(e.content)) continue;
      this.direct = new Set(Object.values(e.content).flatMap((rooms) => (Array.isArray(rooms) ? rooms.filter((r): r is string => typeof r === "string") : [])));
    }
    for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
      const count = room.summary?.["m.joined_member_count"];
      if (typeof count === "number") this.joined.set(roomId, count);
    }
  }

  private *events(response: SyncResponse): Generator<{ roomId: string; event: MatrixEvent }> {
    for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
      for (const event of room.timeline?.events ?? []) {
        if (isRecord(event) && typeof event.event_id === "string" && typeof event.sender === "string") yield { roomId, event };
      }
    }
  }

  /** Ereignis → Ereignis für den Server; `undefined` für alles, was der Server nie sehen soll (andere Arten, Bearbeitungen, ohne Text). */
  translate(roomId: string, event: MatrixEvent): InboundEvent | undefined {
    if (!roomId.startsWith("!") || event.type !== "m.room.message" || !isRecord(event.content)) return undefined;
    const content = event.content;
    const msgtype = content["msgtype"];
    if ((msgtype !== "m.text" && msgtype !== "m.notice") || typeof content["body"] !== "string" || content["body"] === "") return undefined;
    const relates = isRecord(content["m.relates_to"]) ? content["m.relates_to"] : {};
    if (relates["rel_type"] === "m.replace") return undefined; // Bearbeitung: der Server sieht nur die Ursprungsnachricht
    const inReply = isRecord(relates["m.in_reply_to"]) && typeof relates["m.in_reply_to"]["event_id"] === "string" ? relates["m.in_reply_to"]["event_id"] : undefined;
    const root = relates["rel_type"] === "m.thread" && typeof relates["event_id"] === "string" ? relates["event_id"] : undefined;
    // Rückfall-Antwort (`is_falling_back`) in einem Thread zeigt nur auf die letzte Nachricht des Threads: dann gilt die Wurzel.
    const fallback = isRecord(relates["m.in_reply_to"]) && relates["is_falling_back"] === true;
    const target = fallback ? (root ?? inReply) : (inReply ?? root);
    const replyTo = target === undefined || !/^\$[^\s|]{1,255}$/.test(target) ? undefined : `${roomId}|${target}`;
    // Alte Antwort-Rückfallzeilen (`> <@user> …`) gehören nicht zum Text.
    let body = content["body"];
    if (inReply !== undefined) body = body.replace(/^(?:>[^\n]*\n)+\n/, "");
    const text = this.mention(body);
    if (text === "") return undefined;
    const ref = `${roomId}|${event.event_id}`;
    const bot = msgtype === "m.notice" || event.sender === this.bot?.id;
    const sender = { id: event.sender, name: nameOf(event.sender), bot };
    const at = typeof event.origin_server_ts === "number" && Number.isFinite(event.origin_server_ts) ? new Date(event.origin_server_ts).toISOString() : undefined;
    const out: InboundEvent = {
      service: this.service,
      id: event.event_id,
      channel: roomId,
      direct: this.direct.has(roomId), // nur m.direct: ein Projektraum mit zwei Mitgliedern bleibt ein Kanal
      sender,
      text,
      ref,
      ...(replyTo === undefined ? {} : { replyTo }),
      ...(at === undefined ? {} : { at }),
    };
    this.remember({ id: out.id, ref, ...(replyTo === undefined ? {} : { replyTo }), sender, text, at: at ?? new Date(this.now()).toISOString() });
    return out;
  }

  /** `Anzeigename:` oder die Matrix-ID des Bots am Anfang gilt wie `@quine`; der Name des Bots ist Sache des Betreibers. */
  private mention(text: string): string {
    const names = [this.bot?.id, this.bot?.name].filter((n): n is string => n !== undefined && n !== "").map((n) => escapeRe(n.replace(/^@/, "")));
    if (names.length === 0) return text;
    return text.replace(new RegExp(`^\\s*@?(?:${names.join("|")})(?=$|[\\s:,])[:,]?`, "i"), "@quine");
  }

  private remember(message: ChatMessage): void {
    this.recent.push(message);
    if (this.recent.length > MAX_RECENT) this.recent.splice(0, this.recent.length - MAX_RECENT);
  }
}

/** Liest die Konfiguration aus plugins.json (schon vom Host gegen das Schema geprüft; hier nur die Typen). */
export function parseSettings(config: Record<string, unknown>): Partial<ChatSettings> {
  const out: Partial<ChatSettings> = {};
  if (typeof config["homeserverUrl"] === "string") out.homeserverUrl = config["homeserverUrl"];
  if (typeof config["syncTimeoutSeconds"] === "number") out.syncTimeoutSeconds = config["syncTimeoutSeconds"];
  if (typeof config["maxBackoffSeconds"] === "number") out.maxBackoffSeconds = config["maxBackoffSeconds"];
  if (typeof config["botUserId"] === "string") out.botUserId = config["botUserId"];
  if (typeof config["notifyRoomId"] === "string") out.notifyRoomId = config["notifyRoomId"];
  return out;
}

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden; ohne Empfänger (`onMessage`) wird nichts abgefragt. */
const factory: PluginFactory<MatrixChat> = (ctx) => {
  const settings = parseSettings(ctx.config);
  return new MatrixChat({ client: new MatrixClient({ secrets: ctx.secrets, homeserverUrl: settings.homeserverUrl ?? "" }), log: ctx.log, settings });
};

export default factory;
