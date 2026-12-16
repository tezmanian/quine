import { vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";

/** Das Token nur zur Laufzeit zusammensetzen: kein Token-Muster im Quelltext. */
export const token = (): string => ["sy", "t_", ["ZXhhbXBsZQ", "TokenValue", "0123456789"].join("_")].join("");

export const HOME = "https://matrix.example.org";

export interface Call {
  method: string;
  url: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface FakeApi {
  fetch: typeof fetch;
  calls: Call[];
  /** Antworten je Schlüssel (`GET sync`, `GET whoami`, `PUT send` …), in der Reihenfolge der Aufrufe; die letzte gilt weiter */
  queue: Record<string, (Response | Error | (() => Response | Error))[]>;
}

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Schlüssel einer Anfrage: Methode und Endpunkt (`GET sync`, `GET whoami`, `GET profile`, `PUT send`) */
export function keyOf(method: string, path: string): string {
  const rest = path.replace(/^.*\/_matrix\/client\/v3\//, "");
  const name = rest.startsWith("rooms/") ? "send" : rest.startsWith("account/whoami") ? "whoami" : (rest.split("/")[0] ?? "");
  return `${method} ${name}`;
}

const defaults: Record<string, () => Response> = {
  "GET whoami": () => json({ user_id: "@quine:example.org" }),
  "GET profile": () => json({ displayname: "Quine" }),
  "GET sync": () => json({ next_batch: "s0" }),
  "PUT send": () => json({ event_id: "$sent" }),
};

/** Ersetzt `fetch`: Aufrufe an den Homeserver werden festgehalten und aus `queue` beantwortet. */
export function fakeApi(queue: FakeApi["queue"] = {}): FakeApi {
  const calls: Call[] = [];
  const state: FakeApi = {
    calls,
    queue,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      await new Promise((resolve) => setImmediate(resolve)); // gibt anderen Aufgaben Raum (die Schleife des Plugins wartet sonst nie)
      const key = keyOf(method, decodeURIComponent(url.pathname));
      calls.push({
        method: key,
        url: String(input),
        path: url.pathname,
        query: url.searchParams,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      const list = state.queue[key] ?? [];
      const next = list.length > 1 ? list.shift() : list[0];
      const value = typeof next === "function" ? next() : next instanceof Response ? next.clone() : next;
      if (value instanceof Error) throw value;
      return value ?? defaults[key]?.() ?? json({});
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

export const ROOM = "!room1:example.org";
export const message = (id: string, over: Record<string, unknown> = {}, content: Record<string, unknown> = {}): Record<string, unknown> => ({
  event_id: id,
  type: "m.room.message",
  sender: "@bob:example.org",
  origin_server_ts: 1_786_000_000_000,
  content: { msgtype: "m.text", body: "@quine Baue X", ...content },
  ...over,
});
/** Antwort von /sync mit Ereignissen in einem Raum */
export const syncOf = (next: string, events: unknown[], room = ROOM, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  next_batch: next,
  rooms: { join: { [room]: { timeline: { events }, ...extra } } },
});
