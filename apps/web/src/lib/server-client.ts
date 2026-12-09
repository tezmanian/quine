import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { AUTH_COOKIE } from "./auth";
import { getAuthState } from "./auth-mode";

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

/** Das UI-Token und das Sitzungstoken stehen in keiner Meldung. */
function scrub(text: string, session?: string): string {
  let out = text;
  const token = process.env["QUINE_UI_TOKEN"];
  if (token && token.length >= 4) out = out.split(token).join("***");
  if (session && session.length >= 4) out = out.split(session).join("***");
  return out;
}

/** Sitzungstoken aus dem Cookie der aktuellen Anfrage; außerhalb einer Anfrage (z. B. Tests) keins. */
export async function sessionToken(): Promise<string | undefined> {
  try {
    const value = (await cookies()).get(AUTH_COOKIE)?.value;
    return value === undefined || value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/** Gilt die Sitzung nicht mehr (401 trotz Cookie), geht es über `/auth/expired` (löscht das Cookie) zur Anmeldung. */
async function expired(): Promise<never> {
  let path = "/";
  try {
    path = (await headers()).get("x-quine-path") ?? "/";
  } catch {
    // außerhalb einer Anfrage
  }
  return redirect(`/auth/expired?next=${encodeURIComponent(path)}`);
}

/**
 * 403 `password_change_required` (Entscheidung 0023): zur Seite „Passwort ändern“. Auf dieser Seite selbst nicht (Schleife);
 * dort sind die nötigen Aufrufe erlaubt.
 */
async function passwordChangeRequired(): Promise<void> {
  let path = "/";
  try {
    path = (await headers()).get("x-quine-path") ?? "/";
  } catch {
    // außerhalb einer Anfrage
  }
  if (path === "/password" || path.startsWith("/password?")) return;
  redirect("/password");
}

/**
 * `X-Forwarded-For` der Anfrage an die Web-UI, nur wenn `QUINE_TRUST_PROXY=1` gesetzt ist (wie beim Server); sonst `undefined`.
 * Ohne die Variable könnte jeder Browser die Quelle seiner Fehlversuche fälschen.
 */
export function forwardedForOf(h: { get(name: string): string | null }, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  if (env["QUINE_TRUST_PROXY"]?.trim() !== "1") return undefined;
  const value = h.get("x-forwarded-for")?.trim();
  return value === undefined || value === "" ? undefined : value.slice(0, 500);
}

function authHeaders(session: string | undefined): Record<string, string> {
  const token = process.env["QUINE_UI_TOKEN"];
  return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(session ? { "x-quine-session": session } : {}) };
}

/**
 * Sitzungstoken für Aufrufe, die Rechte brauchen. Bei aktiver Anmeldung (`authState` ≠ `inactive`) und fehlendem Cookie wird
 * verweigert, bevor ein Aufruf an den Server geht: Ohne Sitzung gälte dort das UI-Token als Betreiber. Ohne auth-Plugin gibt es
 * keine Sitzung (`undefined`), das UI-Token gilt wie bisher als Betreiber.
 */
export async function requireSession(): Promise<string | undefined> {
  const session = await sessionToken();
  if (session !== undefined) return session;
  if ((await getAuthState()) === "inactive") return undefined;
  throw new ServerError(401, "unauthenticated", "Nicht angemeldet");
}

export interface StreamInit {
  method?: string;
  /** Als Strom gesendet (Upload) oder als Text; Ströme brauchen `duplex: "half"`, das setzt diese Funktion */
  body?: ReadableStream<Uint8Array> | string;
  headers?: Record<string, string>;
  /** Zeitlimit bis die Antwort beginnt (Standard 30 s); beim Upload kann die Vorschau länger dauern */
  timeoutMs?: number;
  /** Ohne Sitzung bei aktiver Anmeldung gar nicht erst aufrufen (siehe `requireSession`) */
  requireSession?: boolean;
}

/**
 * Wie `serverFetch`, gibt aber die Antwort als Strom zurück (Downloads) und nimmt optional einen Strom als Body (Uploads). Das
 * Zeitlimit gilt nur bis die Antwort beginnt, nicht für die Übertragung. Fehlerstatus werden zu `ServerError`.
 */
export async function serverFetchStream(path: string, init: StreamInit = {}): Promise<Response> {
  const session = init.requireSession === true ? await requireSession() : await sessionToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 30_000);
  let res: Response;
  try {
    res = await fetch(`${serverUrl()}${path}`, {
      method: init.method ?? "GET",
      cache: "no-store",
      headers: { ...(init.headers ?? {}), ...authHeaders(session) },
      signal: controller.signal,
      ...(init.body === undefined ? {} : { body: init.body }),
      // Node verlangt für einen Strom als Body `duplex: "half"`
      ...(init.body !== undefined && typeof init.body !== "string" ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch (error) {
    throw new ServerError(0, "unreachable", `Der Server ist nicht erreichbar (${serverUrl()}): ${scrub(error instanceof Error ? error.message : String(error), session)}`, { address: serverUrl() });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    if (res.status === 401 && session) await expired();
    let json: unknown;
    try {
      json = JSON.parse(await res.text());
    } catch {
      json = undefined;
    }
    const e = (json as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    if (res.status === 403 && e?.code === "password_change_required") await passwordChangeRequired();
    throw new ServerError(res.status, e?.code ?? "error", scrub(e?.message ?? `HTTP ${res.status}`, session), e?.details);
  }
  return res;
}

export async function serverFetch<T>(path: string, init: { method?: string; body?: unknown; session?: string | null; redirectOn401?: boolean; forwardedFor?: string } = {}): Promise<T> {
  // `session: null`: bewusst ohne Sitzung (Anmeldung selbst); sonst das Cookie der Anfrage
  const session = init.session === null ? undefined : (init.session ?? (await sessionToken()));
  let res: Response;
  try {
    res = await fetch(`${serverUrl()}${path}`, {
      method: init.method ?? "GET",
      cache: "no-store",
      headers: {
        ...authHeaders(session),
        ...(init.forwardedFor === undefined ? {} : { "x-forwarded-for": init.forwardedFor }),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new ServerError(0, "unreachable", `Der Server ist nicht erreichbar (${serverUrl()}): ${scrub(error instanceof Error ? error.message : String(error), session)}`, { address: serverUrl() });
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    if (res.status === 401 && session && init.redirectOn401 !== false) await expired();
    const e = (json as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    if (res.status === 403 && e?.code === "password_change_required") await passwordChangeRequired();
    throw new ServerError(res.status, e?.code ?? "error", scrub(e?.message ?? `HTTP ${res.status}`, session), e?.details);
  }
  return json as T;
}
