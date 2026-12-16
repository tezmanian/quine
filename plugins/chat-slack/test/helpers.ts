import { vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import type { SocketLike } from "../src/socket.js";

/** Beispiel-Tokens nur zur Laufzeit zusammensetzen: kein Token-Muster im Quelltext. */
export const botToken = (): string => ["xoxb", "1234567890", "0987654321", "ExampleBotTokenValue01"].join("-");
export const appToken = (): string => ["xapp", "1", "A0123EXAMPLE", "1234567890", "exampleapptokenvalue0123456789abcdef"].join("-");
export const secrets = async (name: string): Promise<string | undefined> => (name === "SLACK_BOT_TOKEN" ? botToken() : name === "SLACK_APP_TOKEN" ? appToken() : undefined);

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  raw: string;
}

export interface FakeApi {
  fetch: typeof fetch;
  calls: Call[];
  /** Antworten je Methode, in der Reihenfolge der Aufrufe; die letzte gilt weiter */
  queue: Record<string, (Response | Error)[]>;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
export const ok = (result: Record<string, unknown> = {}): Response => json({ ok: true, ...result });
export const fail = (error: string, status = 200): Response => json({ ok: false, error }, status);

export const DEFAULT_ANSWERS: Record<string, Response> = {
  "apps.connections.open": ok({ url: "wss://wss-primary.slack.com/link/?ticket=abc" }),
  "auth.test": ok({ user_id: "UBOT", bot_id: "BBOT" }),
  "chat.postMessage": ok({ channel: "C1", ts: "1786000500.000100" }),
  "conversations.replies": ok({ messages: [] }),
};

/** Ersetzt `fetch`: Aufrufe an die Web API werden festgehalten und aus `queue` (sonst `DEFAULT_ANSWERS`) beantwortet. */
export function fakeApi(queue: FakeApi["queue"] = {}): FakeApi {
  const calls: Call[] = [];
  const state: FakeApi = {
    calls,
    queue,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = url.split("/").at(-1) ?? "";
      await new Promise((resolve) => setImmediate(resolve));
      const raw = init?.body ? String(init.body) : "";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const isJson = (headers["content-type"] ?? "").startsWith("application/json");
      calls.push({ method, url, headers, raw, body: isJson ? (JSON.parse(raw) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(raw)) });
      const list = state.queue[method] ?? [];
      const next = list.length > 1 ? list.shift() : list[0];
      const value = next instanceof Response ? next.clone() : next;
      if (value instanceof Error) throw value;
      return value ?? (DEFAULT_ANSWERS[method] as Response).clone();
    }) as typeof fetch,
  };
  return state;
}

export const silentLog = (): Logger & { lines: string[] } => {
  const lines: string[] = [];
  const add = (level: string) => (msg: string, data?: unknown): void => void lines.push(`${level} ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);
  return { debug: add("debug"), info: add("info"), warn: add("warn"), error: add("error"), lines };
};

export const noSleep = () => vi.fn(async (_ms: number, _signal: AbortSignal): Promise<void> => undefined);

/** Gefälschter WebSocket: Tests schicken Umschläge mit `receive` und lesen Bestätigungen aus `sent`. */
export class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  private readonly listeners: Record<string, ((event: { data?: unknown }) => void)[]> = {};

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data?: unknown): void {
    for (const l of this.listeners[type] ?? []) l({ data });
  }

  receive(envelope: Record<string, unknown>): void {
    this.emit("message", JSON.stringify(envelope));
  }

  hello(): void {
    this.receive({ type: "hello", num_connections: 1 });
  }
}

export const factory = (): ((url: string) => FakeSocket) => (url) => new FakeSocket(url);

export const eventsApi = (id: string, event: Record<string, unknown>, eventId = `Ev${id}`): { type: string; envelope_id: string; payload: unknown } & Record<string, unknown> => ({
  type: "events_api",
  envelope_id: id,
  payload: { event_id: eventId, event },
});

export const message = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "message",
  channel: "C1",
  channel_type: "channel",
  user: "U42",
  text: "<@UBOT> Baue X",
  ts: "1786000000.000100",
  ...over,
});
