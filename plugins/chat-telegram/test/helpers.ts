import { vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";

/** Das Token nur zur Laufzeit zusammensetzen: kein Token-Muster im Quelltext. */
export const token = (): string => ["12345678", ["AAE", "xampleTokenValue", "0123456789"].join("")].join(":");

export interface Call {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

export interface FakeApi {
  fetch: typeof fetch;
  calls: Call[];
  /** Antworten je Methode, in der Reihenfolge der Aufrufe; die letzte gilt weiter */
  queue: Record<string, (Response | Error | (() => Response | Error))[]>;
}

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const ok = (result: unknown): Response => json({ ok: true, result });

/** Ersetzt `fetch`: Aufrufe an die Bot API werden festgehalten und aus `queue` beantwortet. */
export function fakeApi(queue: FakeApi["queue"] = {}): FakeApi {
  const calls: Call[] = [];
  const state: FakeApi = {
    calls,
    queue,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = url.split("/").at(-1) ?? "";
      await new Promise((resolve) => setImmediate(resolve)); // gibt anderen Aufgaben Raum (die Schleife des Plugins wartet sonst nie)
      calls.push({ method, url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
      const list = state.queue[method] ?? [];
      const next = list.length > 1 ? list.shift() : list[0];
      const value = typeof next === "function" ? next() : next instanceof Response ? next.clone() : next;
      if (value instanceof Error) throw value;
      return value ?? ok(method === "getUpdates" ? [] : {});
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

export const update = (id: number, message: Record<string, unknown>): Record<string, unknown> => ({ update_id: id, message });
export const msg = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  message_id: 10,
  date: 1_786_000_000,
  chat: { id: -1001, type: "supergroup" },
  from: { id: 42, first_name: "Bob", last_name: "B", username: "bobby" },
  text: "@quine Baue X",
  ...over,
});
