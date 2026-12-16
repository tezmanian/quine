/**
 * Verbindung zum Discord Gateway (WebSocket, Version 10, JSON) über das globale `WebSocket` von Node 22; keine Abhängigkeit, keine
 * öffentliche Adresse. Aufgaben: Hello → Heartbeat (mit Jitter, ACK-Überwachung) → Identify oder Resume, Weiterreichen der Dispatch-Ereignisse,
 * Reconnect mit Backoff. WebSocket-Fabrik, Uhr für den Heartbeat und Pausen sind austauschbar (Tests).
 */
import type { Logger } from "@quine/plugin-sdk";
import { DiscordError, scrub } from "./client.js";

/** Intents: GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES und der privilegierte MESSAGE_CONTENT (Developer Portal) */
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
export const GATEWAY_QUERY = "/?v=10&encoding=json";
/** Pause nach einem Fehler, der sich nicht von selbst behebt (Token, Intents): kein Schleifenlauf gegen Discord */
export const FATAL_PAUSE_MS = 10 * 60 * 1000;
/** Close-Codes, nach denen weder Resume noch eine neue Sitzung helfen, bis jemand etwas ändert */
export const FATAL_CLOSE_CODES: ReadonlyMap<number, string> = new Map([
  [4004, "Das Token wurde von Discord abgelehnt (DISCORD_BOT_TOKEN ungültig)"],
  [4010, "Discord lehnt die Shard-Angabe ab"],
  [4011, "Der Bot braucht Sharding (zu viele Server)"],
  [4012, "Discord lehnt die Version der Gateway-API ab"],
  [4013, "Discord lehnt die Intents ab (ungültig)"],
  [4014, "Discord erlaubt die privilegierten Intents nicht: Im Developer Portal unter „Bot“ den „Message Content Intent“ einschalten"],
]);

/** Der Teil des WebSocket, den das Plugin braucht (das globale `WebSocket` erfüllt ihn) */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: any) => void): void; // eslint: any – Ereignistypen des globalen WebSocket
}

export type SocketFactory = (url: string) => SocketLike;

export interface GatewayDeps {
  /** Token des Bots (liest das Secret bei jedem Aufruf) */
  token: () => Promise<string>;
  /** Adresse des Gateways (`GET /gateway/bot`) */
  gatewayUrl: (signal: AbortSignal) => Promise<string>;
  /** Wird für jedes Dispatch-Ereignis (Opcode 0) gerufen, außer READY/RESUMED */
  onDispatch: (type: string, data: unknown) => void;
  /** Wird nach READY gerufen (Identität des Bots) */
  onReady?: (info: { botId: string; }) => void;
  log: Logger;
  maxBackoffSeconds: number;
  createSocket?: SocketFactory;
  /** Pause zwischen Verbindungen; endet früher, wenn `signal` abbricht */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Uhr für den Heartbeat (eigene Funktion, damit Tests ihn getrennt steuern) */
  timer?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

interface Payload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

type Outcome = { kind: "stop" } | { kind: "closed"; code: number | undefined; resume: boolean; zombie?: boolean };

export const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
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

/** Nur Hosts von Discord: Die `resume_gateway_url` kommt aus Fremddaten und darf das Plugin nicht zu einem anderen Ziel schicken. */
export function allowedGatewayUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "wss:") return undefined;
    if (url.hostname === "gateway.discord.gg" || url.hostname.endsWith(".discord.gg")) return url;
  } catch {
    /* ungültig */
  }
  return undefined;
}

export class Gateway {
  private sessionId: string | undefined;
  private resumeUrl: string | undefined;
  private seq: number | null = null;
  private failures = 0;
  private fatalLogged = false;
  /** zuletzt gelesenes Token, nur um es aus Meldungen zu entfernen */
  private knownToken: string | undefined;
  private abort: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly timer: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly createSocket: SocketFactory;

  constructor(private readonly deps: GatewayDeps) {
    this.sleep = deps.sleep ?? defaultSleep;
    this.timer = deps.timer ?? defaultSleep;
    this.random = deps.random ?? Math.random;
    this.createSocket = deps.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
  }

  get running(): boolean {
    return this.loop !== undefined;
  }

  start(): void {
    if (this.loop !== undefined) return;
    const abort = new AbortController();
    this.abort = abort;
    this.loop = this.run(abort.signal).finally(() => {
      if (this.abort === abort) {
        this.loop = undefined;
        this.abort = undefined;
      }
    });
  }

  async stop(): Promise<void> {
    const loop = this.loop;
    this.abort?.abort();
    this.loop = undefined;
    this.abort = undefined;
    await loop?.catch(() => undefined);
  }

  /** Pause nach dem n-ten Fehler in Folge: 1, 2, 4 … Sekunden bis `maxBackoffSeconds`. */
  backoffMs(): number {
    return Math.min(this.deps.maxBackoffSeconds * 1000, 1000 * 2 ** Math.max(0, this.failures - 1));
  }

  private describe(error: unknown): string {
    const text = error instanceof DiscordError ? error.message : ((error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 200) ?? "");
    return scrub(text, this.knownToken);
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let wait = 0;
      try {
        const outcome = await this.connect(signal);
        if (outcome.kind === "stop" || signal.aborted) return;
        wait = this.afterClose(outcome);
      } catch (error) {
        if (signal.aborted) return;
        this.failures++;
        wait = error instanceof DiscordError && error.retryAfter !== undefined ? Math.min(this.deps.maxBackoffSeconds * 1000, Math.max(1, error.retryAfter) * 1000) : this.backoffMs();
        if (error instanceof DiscordError && error.fatal) {
          wait = FATAL_PAUSE_MS;
          if (!this.fatalLogged) this.deps.log.error(`${this.describe(error)}; nächster Versuch in ${Math.round(wait / 1000)} s`);
          this.fatalLogged = true;
        } else {
          this.deps.log.warn(`${this.describe(error)}; nächster Versuch in ${Math.round(wait / 1000)} s`);
        }
      }
      await this.sleep(wait, signal);
    }
  }

  /** Bewertet das Ende einer Verbindung und liefert die Pause vor der nächsten. */
  private afterClose(outcome: Extract<Outcome, { kind: "closed" }>): number {
    const code = outcome.code;
    const fatal = code === undefined ? undefined : FATAL_CLOSE_CODES.get(code);
    if (fatal !== undefined) {
      this.clearSession();
      if (!this.fatalLogged) this.deps.log.error(`Discord Gateway (Code ${code}): ${fatal}; nächster Versuch in ${Math.round(FATAL_PAUSE_MS / 1000)} s`);
      this.fatalLogged = true;
      this.failures++;
      return FATAL_PAUSE_MS;
    }
    // 1000/1001 und 4007 (ungültige Sequenz), 4009 (Sitzung abgelaufen) lassen sich nicht fortsetzen.
    if (!outcome.resume || code === 1000 || code === 1001 || code === 4007 || code === 4009) this.clearSession();
    this.failures++;
    const wait = this.backoffMs();
    this.deps.log.warn(`Discord Gateway: Verbindung beendet${code === undefined ? "" : ` (Code ${code})`}${outcome.zombie === true ? ", kein Heartbeat-ACK" : ""}; ${this.sessionId === undefined ? "neue Sitzung" : "Resume"} in ${Math.round(wait / 1000)} s`);
    return wait;
  }

  private clearSession(): void {
    this.sessionId = undefined;
    this.resumeUrl = undefined;
    this.seq = null;
  }

  /** Eine Verbindung von der Adresse bis zum Schließen. Wirft, wenn Token oder Adresse nicht zu bekommen sind. */
  private async connect(signal: AbortSignal): Promise<Outcome> {
    const token = await this.deps.token();
    this.knownToken = token;
    const resumeUrl = this.resumeUrl === undefined ? undefined : allowedGatewayUrl(this.resumeUrl);
    let base: URL | undefined = this.sessionId !== undefined ? resumeUrl : undefined;
    if (base === undefined) {
      this.clearSession();
      const url = allowedGatewayUrl(await this.deps.gatewayUrl(signal));
      if (url === undefined) throw new DiscordError("Discord: die Adresse des Gateways ist ungültig (nur wss://*.discord.gg)");
      base = url;
    }
    const address = `${base.origin}${GATEWAY_QUERY}`;
    if (signal.aborted) return { kind: "stop" };
    return await new Promise<Outcome>((resolve) => {
      const hb = new AbortController();
      let socket: SocketLike;
      let settled = false;
      let acked = true;
      const finish = (outcome: Outcome, closeWith?: number): void => {
        if (settled) return;
        settled = true;
        hb.abort();
        signal.removeEventListener("abort", onAbort);
        try {
          if (closeWith !== undefined) socket.close(closeWith);
        } catch {
          /* schon geschlossen */
        }
        resolve(outcome);
      };
      const onAbort = (): void => finish({ kind: "stop" }, 1000);
      const send = (op: number, d: unknown): void => {
        try {
          socket.send(JSON.stringify({ op, d }));
        } catch (error) {
          finish({ kind: "closed", code: undefined, resume: true }, 4000);
          this.deps.log.debug(`Discord Gateway: Senden nicht möglich (${this.describe(error)})`);
        }
      };
      const heartbeat = (): void => send(1, this.seq);
      const startHeartbeat = async (interval: number): Promise<void> => {
        await this.timer(Math.floor(interval * this.random()), hb.signal);
        while (!hb.signal.aborted) {
          if (!acked) return finish({ kind: "closed", code: 4000, resume: true, zombie: true }, 4000);
          acked = false;
          heartbeat();
          await this.timer(interval, hb.signal);
        }
      };
      try {
        socket = this.createSocket(address);
      } catch (error) {
        throw new DiscordError(`Discord: Verbindung zum Gateway nicht möglich (${this.describe(error)})`);
      }
      signal.addEventListener("abort", onAbort);
      socket.addEventListener("error", () => finish({ kind: "closed", code: undefined, resume: true }));
      socket.addEventListener("close", (event: { code?: number }) => finish({ kind: "closed", code: typeof event?.code === "number" ? event.code : undefined, resume: true }));
      socket.addEventListener("message", (event: { data?: unknown }) => {
        if (settled || typeof event?.data !== "string") return;
        let payload: Payload;
        try {
          const parsed: unknown = JSON.parse(event.data);
          if (!isRecord(parsed) || typeof parsed["op"] !== "number") return;
          payload = parsed as unknown as Payload;
        } catch {
          return;
        }
        if (typeof payload.s === "number") this.seq = payload.s;
        switch (payload.op) {
          case 10: {
            const interval = isRecord(payload.d) && typeof payload.d["heartbeat_interval"] === "number" ? payload.d["heartbeat_interval"] : 41_250;
            void startHeartbeat(interval);
            if (this.sessionId !== undefined && this.seq !== null) send(6, { token, session_id: this.sessionId, seq: this.seq });
            else send(2, { token, intents: INTENTS, properties: { os: "linux", browser: "quine", device: "quine" } });
            return;
          }
          case 11:
            acked = true;
            return;
          case 1:
            heartbeat();
            return;
          case 7:
            return finish({ kind: "closed", code: undefined, resume: true }, 4000);
          case 9:
            return finish({ kind: "closed", code: undefined, resume: payload.d === true }, 4000);
          case 0:
            this.dispatch(payload);
            return;
          default:
            return;
        }
      });
    });
  }

  private dispatch(payload: Payload): void {
    const type = payload.t;
    if (typeof type !== "string") return;
    if (type === "READY" && isRecord(payload.d)) {
      this.sessionId = typeof payload.d["session_id"] === "string" ? payload.d["session_id"] : undefined;
      this.resumeUrl = typeof payload.d["resume_gateway_url"] === "string" ? payload.d["resume_gateway_url"] : undefined;
      const user = payload.d["user"];
      this.failures = 0;
      this.fatalLogged = false;
      if (isRecord(user) && typeof user["id"] === "string") this.deps.onReady?.({ botId: user["id"], });
      return;
    }
    if (type === "RESUMED") {
      this.failures = 0;
      this.fatalLogged = false;
      return;
    }
    this.deps.onDispatch(type, payload.d);
  }
}
