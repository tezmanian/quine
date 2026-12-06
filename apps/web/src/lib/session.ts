import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Einfache Anmeldung der Web-UI (Entscheidung 0014, Punkt 2): ein gemeinsames Passwort (`QUINE_WEB_PASSWORD`) und ein
 * Sitzungs-Cookie. Eine Benutzerverwaltung ist das nicht. Ohne Passwort läuft die UI offen, aber nur auf `127.0.0.1`.
 */
export const SESSION_COOKIE = "quine_session";
export const SESSION_TTL_MS = 7 * 24 * 3600_000;

type Env = Readonly<Record<string, string | undefined>>;

/** Adressen, auf denen die Web-UI nur vom eigenen Rechner aus erreichbar ist. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export type AccessMode = { mode: "open" } | { mode: "password" } | { mode: "refuse"; reason: string };

/**
 * Wie die Web-UI Zugriffe behandelt: mit Passwort immer mit Anmeldung; ohne Passwort offen, aber nur auf einer lokalen
 * Adresse. Alles andere (`QUINE_WEB_HOST` nicht lokal, kein Passwort) ist ein Fehler: Die UI startet dann nicht.
 */
export function accessMode(env: Env): AccessMode {
  const password = (env["QUINE_WEB_PASSWORD"] ?? "").trim() === "" ? undefined : env["QUINE_WEB_PASSWORD"];
  if (password !== undefined) return { mode: "password" };
  const host = env["QUINE_WEB_HOST"] ?? "127.0.0.1";
  if (isLoopbackHost(host)) return { mode: "open" };
  return { mode: "refuse", reason: `QUINE_WEB_HOST=${host} ist von außen erreichbar: Die Web-UI verlangt dafür QUINE_WEB_PASSWORD` };
}

const key = (password: string): Buffer => createHash("sha256").update(`quine-web-session|${password}`).digest();
const b64 = (buf: Buffer): string => buf.toString("base64url");

/** Passwort prüfen, in konstanter Zeit. */
export function checkPassword(given: string, password: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(password).digest();
  return timingSafeEqual(a, b);
}

/** Sitzungstoken: Ablaufzeit plus HMAC darüber. Ändert sich das Passwort, sind alle Sitzungen ungültig. */
export function createSessionToken(password: string, now: number = Date.now()): string {
  const expires = String(now + SESSION_TTL_MS);
  return `${expires}.${b64(createHmac("sha256", key(password)).update(expires).digest())}`;
}

export function verifySessionToken(token: string | undefined, password: string, now: number = Date.now()): boolean {
  if (token === undefined) return false;
  const dot = token.indexOf(".");
  if (dot < 1) return false;
  const expires = token.slice(0, dot);
  if (!/^\d{10,16}$/.test(expires) || Number(expires) <= now) return false;
  const expected = createHmac("sha256", key(password)).update(expires).digest();
  let given: Buffer;
  try {
    given = Buffer.from(token.slice(dot + 1), "base64url");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Nur Pfade innerhalb der UI sind als Ziel nach der Anmeldung erlaubt (kein `//host`, kein Schema). */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\") || next.includes("://")) return "/";
  return next;
}
