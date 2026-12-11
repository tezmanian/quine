/**
 * Unterstützte Sprachen der Web-UI. Eine neue Sprache: `src/messages/<code>/` (Bereichsdateien wie in `de/`, dazu `index.ts`) anlegen und den Code hier eintragen
 * (siehe ARCHITECTURE.md, „Mehrsprachigkeit“). Deutsch ist Standard und Referenz.
 */
export const LOCALES = ["de", "en"] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = "de";
/** Cookie mit der ausdrücklichen Sprachwahl; kein Geheimnis. */
export const LOCALE_COOKIE = "quine-lang";
/** Eigene Bezeichnung jeder Sprache (für den Umschalter) und Kurzzeichen. */
export const LOCALE_NAMES: Record<Locale, { short: string; name: string }> = {
  de: { short: "DE", name: "Deutsch" },
  en: { short: "EN", name: "English" },
};

export const isLocale = (value: unknown): value is Locale => typeof value === "string" && (LOCALES as readonly string[]).includes(value);
