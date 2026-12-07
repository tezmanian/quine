/**
 * Anmeldung der Web-UI mit auth-Plugin (Entscheidung 0017, Abschnitt 4): reine Funktionen, ohne Next.js-Abhängigkeit.
 * Das Sitzungstoken liegt nur in einem `HttpOnly`-Cookie und wird vom Next.js-Server als `X-Quine-Session` weitergereicht.
 */
export const AUTH_COOKIE = "quine_auth";
/** Kurzlebiges Cookie mit dem Ziel nach der Anmeldung, an den `state` gebunden (Weiterleitung zum Anbieter und zurück). */
export const NEXT_COOKIE = "quine_login_next";
export const NEXT_TTL_SECONDS = 600;
/** Pfad des Rückrufs; als Ziel nach der Anmeldung nie erlaubt (Schleife). */
export const CALLBACK_PREFIX = "/auth/callback";

export interface CookieOptions {
  httpOnly: true;
  sameSite: "lax";
  secure: boolean;
  path: "/";
  maxAge: number;
}

/** `Secure` bei HTTPS: Reverse-Proxy meldet `x-forwarded-proto: https` oder die öffentliche Adresse beginnt mit https. */
export function isSecure(forwardedProto: string | null | undefined, publicUrl?: string): boolean {
  if (forwardedProto?.split(",")[0]?.trim().toLowerCase() === "https") return true;
  if (forwardedProto !== null && forwardedProto !== undefined && forwardedProto !== "") return false;
  return (publicUrl ?? "").trim().toLowerCase().startsWith("https://");
}

/** Lax, weil der Rückruf des Anbieters eine Navigation von außen ist (Strict würde das Cookie dabei nicht mitschicken). */
export function authCookieOptions(expiresAt: string, secure: boolean, now: number = Date.now()): CookieOptions {
  const seconds = Math.floor((Date.parse(expiresAt) - now) / 1000);
  return { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: Number.isFinite(seconds) ? Math.max(0, seconds) : 0 };
}

export const nextCookieOptions = (secure: boolean): CookieOptions => ({ httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: NEXT_TTL_SECONDS });

/**
 * Nur Pfade innerhalb der UI sind als Ziel nach der Anmeldung erlaubt: kein `//host`, kein Schema, kein Backslash, keine
 * Steuerzeichen/Zeilenumbrüche, nicht der Rückruf selbst.
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//")) return "/";
  // eslint-disable-next-line no-control-regex -- Steuerzeichen und Zeilenumbrüche ausdrücklich ablehnen
  if (/[\\\u0000-\u001f\u007f]/.test(next) || next.includes("://")) return "/";
  const path = next.split(/[?#]/)[0] ?? "";
  if (path === CALLBACK_PREFIX || path.startsWith(`${CALLBACK_PREFIX}/`)) return "/";
  return next;
}

/**
 * Rückrufadresse, die beim Anbieter hinterlegt sein muss. `QUINE_WEB_PUBLIC_URL` hat Vorrang (hinter einem Reverse-Proxy ist
 * der Host-Header unzuverlässig); sonst aus Protokoll und Host der Anfrage.
 */
export function callbackUrl(provider: string, env: Readonly<Record<string, string | undefined>>, host: string | null | undefined, proto: string | null | undefined): string {
  const configured = (env["QUINE_WEB_PUBLIC_URL"] ?? "").trim().replace(/\/+$/, "");
  const base = configured !== "" ? configured : `${proto?.split(",")[0]?.trim() === "https" ? "https" : "http"}://${host && host !== "" ? host : "127.0.0.1:3000"}`;
  return `${base}${CALLBACK_PREFIX}/${encodeURIComponent(provider)}`;
}

/** Wert des „Ziel“-Cookies: `<state>|<ziel>`; nur gültig, wenn der `state` des Rückrufs derselbe ist. */
export const packNext = (state: string, next: string): string => `${encodeURIComponent(state)}|${encodeURIComponent(safeNext(next))}`;

export function unpackNext(value: string | undefined, state: string | null | undefined): string {
  if (!value || !state) return "/";
  const bar = value.indexOf("|");
  if (bar < 1) return "/";
  try {
    return decodeURIComponent(value.slice(0, bar)) === state ? safeNext(decodeURIComponent(value.slice(bar + 1))) : "/";
  } catch {
    return "/";
  }
}

/** Zugriffsart der Web-UI, wenn der Server sagt, ob ein auth-Plugin aktiv ist. */
export type AuthState = "active" | "inactive" | "unknown";

/** Entscheidung des Proxys für eine Anfrage. */
export type Gate = { kind: "pass" } | { kind: "refuse"; reason: string } | { kind: "login" };

export interface GateInput {
  pathname: string;
  authState: AuthState;
  hasSessionCookie: boolean;
  /** Ergebnis von `accessMode(env)` plus gültigem Passwort-Cookie (nur ohne auth-Plugin relevant) */
  legacy: { mode: "open" | "password" | "refuse"; reason?: string; passwordOk: boolean };
}

const isPublicPath = (p: string): boolean =>
  p === "/login" || p === CALLBACK_PREFIX || p.startsWith(`${CALLBACK_PREFIX}/`) || p.startsWith("/auth/start/") || p === "/auth/expired";

/**
 * Entscheidung des Proxys. Mit auth-Plugin gilt die Sitzung (die Prüfung selbst macht der Server bei jedem Aufruf; hier nur
 * „gibt es ein Cookie“), `QUINE_WEB_PASSWORD` ist abgeschaltet. Weiß die UI nicht, ob ein Plugin aktiv ist (Server nicht
 * erreichbar), bleibt sie geschlossen (fail closed): nur Anmeldeseite und Rückruf sind erreichbar.
 */
export function gate(input: GateInput): Gate {
  if (input.authState === "inactive") {
    const { mode, reason, passwordOk } = input.legacy;
    if (mode === "open") return { kind: "pass" };
    if (mode === "refuse") return { kind: "refuse", reason: reason ?? "Nicht erreichbar" };
    if (input.pathname === "/login" || passwordOk) return { kind: "pass" };
    return { kind: "login" };
  }
  if (isPublicPath(input.pathname)) return { kind: "pass" };
  if (input.authState === "active" && input.hasSessionCookie) return { kind: "pass" };
  return { kind: "login" };
}
