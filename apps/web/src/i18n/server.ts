import "server-only";
import { cookies, headers } from "next/headers";
import { createFormat, type Format } from "./format";
import { DEFAULT_LOCALE, LOCALE_COOKIE, type Locale } from "./locales";
import { catalogWithFallback, getCatalog, referenceCatalog, type Catalog } from "./messages";
import { resolveLocale } from "./resolve-locale";
import { resolveTimeZone, TIMEZONE_COOKIE, type ResolvedTimeZone } from "./timezone";
import { createT, type TFunction } from "./translate";

/** Sprache der Anfrage: Cookie, dann `Accept-Language`, dann Deutsch. Macht die Seite dynamisch. Außerhalb einer Anfrage: Deutsch. */
export async function getLocale(): Promise<Locale> {
  try {
    const [c, h] = await Promise.all([cookies(), headers()]);
    return resolveLocale({ cookie: c.get(LOCALE_COOKIE)?.value, acceptLanguage: h.get("accept-language") });
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** Zeitzone der Anfrage: Cookie (Browser), dann `QUINE_TIMEZONE`, dann UTC (gekennzeichnet). Außerhalb einer Anfrage: Umgebung bzw. UTC. */
export async function getTimeZone(): Promise<ResolvedTimeZone> {
  let cookie: string | undefined;
  try {
    cookie = (await cookies()).get(TIMEZONE_COOKIE)?.value;
  } catch {
    cookie = undefined;
  }
  return resolveTimeZone({ cookie, env: process.env.QUINE_TIMEZONE });
}

/** Übersetzung und Formatierung für Server-Komponenten und Server Actions. */
export async function getT(): Promise<{ locale: Locale; t: TFunction; format: Format; timeZone: string; isFallbackUtc: boolean }> {
  const [locale, tz] = await Promise.all([getLocale(), getTimeZone()]);
  return { locale, t: createT(locale, getCatalog(locale), referenceCatalog), format: createFormat(locale, tz.timeZone, tz.isFallbackUtc), timeZone: tz.timeZone, isFallbackUtc: tz.isFallbackUtc };
}

/** Katalog für den Browser (nur die gewählte Sprache, fehlende Schlüssel deutsch aufgefüllt). */
export const clientCatalog = (locale: Locale): Catalog => catalogWithFallback(locale);
