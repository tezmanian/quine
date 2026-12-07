import "server-only";

/**
 * Zugriff auf den Quine-Server, nur aus dem Next.js-Server heraus (Entscheidung 0013, Punkt 1). `QUINE_SERVER_URL` und das
 * optionale `QUINE_UI_TOKEN` bleiben hier; der Browser sieht beides nie. Das Token steht in keiner Fehlermeldung.
 */
export class ServerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ServerError";
  }
}

export function serverUrl(): string {
  return (process.env["QUINE_SERVER_URL"] ?? "http://127.0.0.1:3001").replace(/\/+$/, "");
}

/** Adresse, unter der der Browser den WebSocket des Servers erreicht (Standard: `QUINE_SERVER_URL`). */
export function publicWsUrl(): string {
  const base = (process.env["QUINE_SERVER_PUBLIC_URL"] ?? serverUrl()).replace(/\/+$/, "");
  return `${base.replace(/^http/, "ws")}/events`;
}

function scrub(text: string): string {
  const token = process.env["QUINE_UI_TOKEN"];
  return token && token.length >= 4 ? text.split(token).join("***") : text;
}

/**
 * Wie `serverFetch`, gibt aber die Antwort als Strom zurück (Downloads). Das Zeitlimit von 30 s gilt nur bis die Antwort
 * beginnt, nicht für die Übertragung. Fehlerstatus werden zu `ServerError`.
 */
export async function serverFetchStream(path: string): Promise<Response> {
  const token = process.env["QUINE_UI_TOKEN"];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let res: Response;
  try {
    res = await fetch(`${serverUrl()}${path}`, { cache: "no-store", headers: token ? { authorization: `Bearer ${token}` } : {}, signal: controller.signal });
  } catch (error) {
    throw new ServerError(0, "unreachable", `Der Server ist nicht erreichbar (${serverUrl()}): ${scrub(error instanceof Error ? error.message : String(error))}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    let json: unknown;
    try {
      json = JSON.parse(await res.text());
    } catch {
      json = undefined;
    }
    const e = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
    throw new ServerError(res.status, e?.code ?? "error", scrub(e?.message ?? `HTTP ${res.status}`));
  }
  return res;
}

export async function serverFetch<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = process.env["QUINE_UI_TOKEN"];
  let res: Response;
  try {
    res = await fetch(`${serverUrl()}${path}`, {
      method: init.method ?? "GET",
      cache: "no-store",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new ServerError(0, "unreachable", `Der Server ist nicht erreichbar (${serverUrl()}): ${scrub(error instanceof Error ? error.message : String(error))}`);
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const e = (json as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    throw new ServerError(res.status, e?.code ?? "error", scrub(e?.message ?? `HTTP ${res.status}`), e?.details);
  }
  return json as T;
}
