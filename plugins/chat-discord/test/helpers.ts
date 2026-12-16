import { vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import type { SocketFactory, SocketLike } from "../src/gateway.js";

/** Das Token nur zur Laufzeit zusammensetzen: kein Token-Muster im Quelltext. */
export const token = (): string => [["QUJD", "REVGR0hJ"].join(""), ["Smtl", "eGFtcGxl"].join(""), ["dG9r", "ZW4tdmFsdWU"].join("")].join(".");

export interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface FakeApi {
  fetch: typeof fetch;
  calls: Call[];
  /** Antworten je `METHODE /pfad`, in der Reihenfolge der Aufrufe; die letzte gilt weiter */
  queue: Record<string, (Response | Error | (() => Response | Error))[]>;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Ersetzt `fetch`: Aufrufe an die REST-API werden festgehalten und aus `queue` beantwortet (Standard: `{}`). */
export function fakeApi(queue: FakeApi["queue"] = {}): FakeApi {
  const calls: Call[] = [];
  const state: FakeApi = {
    calls,
    queue,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace(/^\/api\/v10/, "");
      const method = init?.method ?? "GET";
      await new Promise((resolve) => setImmediate(resolve));
      calls.push({ method, path, headers: { ...(init?.headers as Record<string, string> | undefined) }, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
      const list = state.queue[`${method} ${path}`] ?? [];
      const next = list.length > 1 ? list.shift() : list[0];
      const value = typeof next === "function" ? next() : next instanceof Response ? next.clone() : next;
      if (value instanceof Error) throw value;
      return value ?? json({});
    }) as typeof fetch,
  };
  return state;
}

export const silentLog = (): Logger & { lines: string[] } => {
  const lines: string[] = [];
  const add = (level: string) => (msg: string, data?: unknown): void => void lines.push(`${level} ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);
  return { debug: add("debug"), info: add("info"), warn: add("warn"), error: add("error"), lines };
};

/** Zwei Hände voll Mikrotasks und ein Durchlauf der Ereignisschleife: lässt alles ablaufen, was ohne Uhr weiterkommt. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** Eine Uhr, die nur auf `release()` (oder Abbruch) weiterläuft: Tests steuern Heartbeat und Pausen selbst. */
export function manualClock() {
  const pending: { ms: number; resolve: () => void }[] = [];
  const waited: number[] = [];
  const fn = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      waited.push(ms);
      if (signal.aborted) return resolve();
      const entry = { ms, resolve: () => resolve() };
      pending.push(entry);
      signal.addEventListener("abort", () => {
        const i = pending.indexOf(entry);
        if (i >= 0) pending.splice(i, 1);
        resolve();
      });
    });
  return {
    fn,
    waited,
    pending,
    /** Lässt die älteste wartende Pause enden und wartet, bis alles Weitere abgelaufen ist */
    async release(): Promise<void> {
      pending.shift()?.resolve();
      await settle();
    },
  };
}

export class FakeSocket implements SocketLike {
  readonly sent: Record<string, unknown>[] = [];
  closedWith: number | undefined;
  private readonly listeners: Record<string, ((event: unknown) => void)[]> = {};
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number): void {
    this.closedWith = code;
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  /** Nachricht vom Server */
  serverSend(payload: Record<string, unknown>): void {
    for (const l of this.listeners["message"] ?? []) l({ data: JSON.stringify(payload) });
  }
  /** Der Server (oder das Netz) beendet die Verbindung */
  serverClose(code: number): void {
    for (const l of this.listeners["close"] ?? []) l({ code });
  }
  hello(interval = 1000): void {
    this.serverSend({ op: 10, d: { heartbeat_interval: interval } });
  }
}

export function fakeSockets(): { factory: SocketFactory; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    factory: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
  };
}

export const noSleep = () => vi.fn(async (_ms: number, _signal: AbortSignal): Promise<void> => undefined);

export const ready = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  op: 0,
  t: "READY",
  s: 1,
  d: { session_id: "sess-1", resume_gateway_url: "wss://gateway-test.discord.gg", user: { id: "900000000000000001", bot: true }, ...over },
});

export const dispatch = (t: string, d: Record<string, unknown>, s: number): Record<string, unknown> => ({ op: 0, t, s, d });

export const message = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "800000000000000010",
  channel_id: "700000000000000001",
  guild_id: "600000000000000001",
  author: { id: "500000000000000042", username: "bobby", global_name: "Bob" },
  content: "<@900000000000000001> Baue X",
  timestamp: "2026-08-06T07:06:40.000Z",
  ...over,
});

export const interaction = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "400000000000000001",
  token: ["inter", "action", "tokenvalue"].join("-"),
  type: 3,
  channel_id: "700000000000000001",
  guild_id: "600000000000000001",
  member: { user: { id: "500000000000000042", username: "bobby" } },
  message: { id: "800000000000000020", channel_id: "700000000000000001" },
  data: { custom_id: "qn:approve", component_type: 2 },
  ...over,
});
