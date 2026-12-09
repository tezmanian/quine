import type { Catalog, MessageKey } from "./messages";
import type { Locale } from "./locales";

export type Params = Readonly<Record<string, string | number>>;
export type TFunction = (key: MessageKey | (string & {}), params?: Params) => string;

const interpolate = (text: string, params: Params | undefined): string => (params ? text.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m)) : text);

/**
 * Übersetzungsfunktion für eine Sprache. `{name}` wird ersetzt; mit Zahl in `count` wählt `Intl.PluralRules` die Endung
 * `_one`/`_other` (u. a.). Fehlt der Schlüssel, gilt `fallback` (Deutsch), dann der Schlüssel selbst.
 */
export function createT(locale: Locale, catalog: Catalog, fallback: Catalog = {}): TFunction {
  const rules = new Intl.PluralRules(locale);
  const find = (cat: Catalog, key: string, params: Params | undefined): string | undefined => {
    if (typeof params?.["count"] === "number") {
      const hit = cat[`${key}_${rules.select(params["count"])}`] ?? cat[`${key}_other`];
      if (hit !== undefined) return hit;
    }
    return cat[key];
  };
  return (key, params) => interpolate(find(catalog, key, params) ?? find(fallback, key, params) ?? key, params);
}

/** Text zu einem Schlüssel, wenn es ihn gibt, sonst `fallback` (Texte des Servers: Einstellungen, Fehlercodes). */
export function tOr(t: TFunction, key: string, fallback: string, params?: Params): string {
  const text = t(key, params);
  return text === key ? fallback : text;
}

/** Platzhalter aus `details` eines Fehlers, wenn das ein einfaches Objekt mit Text- oder Zahlenwerten ist (z. B. `{ address }`). */
function paramsOf(details: unknown): Params | undefined {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return undefined;
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(details)) if (typeof v === "string" || typeof v === "number") out[k] = v;
  return out;
}

/** Fehlertext: `errors.<code>` aus der Sprachdatei (Platzhalter aus `details`), sonst die (deutsche) Meldung des Servers. */
export function errorText(error: unknown, t: TFunction): string {
  const e = error as { code?: unknown; message?: unknown; details?: unknown } | null | undefined;
  const message = typeof e?.message === "string" ? e.message : String(error);
  return typeof e?.code === "string" ? tOr(t, `errors.${e.code}`, message, paramsOf(e.details)) : message;
}
