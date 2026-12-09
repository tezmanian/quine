import { DEFAULT_LOCALE, LOCALES, isLocale, type Locale } from "./locales";

/** Sprachen aus `Accept-Language`, nach q-Wert absteigend (stabil); `en-GB` → `en`, `*` und Unbekanntes entfallen. */
export function parseAcceptLanguage(header: string | null | undefined): Locale[] {
  if (!header) return [];
  const entries = header
    .split(",")
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p)?.[1]).find((v) => v !== undefined);
      const quality = q === undefined ? 1 : Number(q);
      return { base: tag.trim().toLowerCase().split("-")[0] ?? "", quality: Number.isFinite(quality) ? quality : 0, index };
    })
    .filter((e) => e.quality > 0 && (LOCALES as readonly string[]).includes(e.base))
    .sort((a, b) => b.quality - a.quality || a.index - b.index);
  return entries.map((e) => e.base as Locale);
}

/** Sprachwahl: ausdrücklicher Cookie vor `Accept-Language` vor Standard (Deutsch). Ungültige Cookie-Werte zählen nicht. */
export function resolveLocale(input: { cookie?: string | null | undefined; acceptLanguage?: string | null | undefined }): Locale {
  if (isLocale(input.cookie)) return input.cookie;
  return parseAcceptLanguage(input.acceptLanguage)[0] ?? DEFAULT_LOCALE;
}
