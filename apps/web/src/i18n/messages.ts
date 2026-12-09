import de from "../messages/de.json";
import en from "../messages/en.json";
import type { Locale } from "./locales";

/** Nachrichten einer Sprache, flach: `bereich.schluessel` → Text. */
export type Catalog = Readonly<Record<string, string>>;

type Tree = { [key: string]: string | Tree };

/** Verschachtelte Datei zu flachen Schlüsseln. */
export function flatten(tree: Tree, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof value === "string") out[path] = value;
    else Object.assign(out, flatten(value, path));
  }
  return out;
}

type Plural = "zero" | "one" | "two" | "few" | "many" | "other";
type Paths<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Paths<T[K], `${P}${K}.`>;
}[keyof T & string];
type StripPlural<K extends string> = K extends `${infer B}_${Plural}` ? B : K;
/** Alle Schlüssel der Referenzdatei (Mehrzahlendungen entfernt). */
export type MessageKey = StripPlural<Paths<typeof de>>;

const CATALOGS: Record<Locale, Catalog> = { de: flatten(de), en: flatten(en as Tree) };

export const getCatalog = (locale: Locale): Catalog => CATALOGS[locale];
export const referenceCatalog: Catalog = CATALOGS.de;

/** Katalog der Sprache, ergänzt um die deutschen Texte für fehlende Schlüssel (geht so an den Browser; nur eine Sprache). */
export const catalogWithFallback = (locale: Locale): Catalog => ({ ...referenceCatalog, ...getCatalog(locale) });
