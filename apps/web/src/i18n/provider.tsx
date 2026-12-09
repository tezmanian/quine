"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { createFormat, type Format } from "./format";
import type { Locale } from "./locales";
import type { Catalog } from "./messages";
import { createT, type TFunction } from "./translate";

interface I18n {
  locale: Locale;
  t: TFunction;
  format: Format;
}

const Context = createContext<I18n | undefined>(undefined);

/** Reicht Sprache und den Katalog der gewählten Sprache an Client-Komponenten weiter (nur diese eine Sprache geht an den Browser). */
export function I18nProvider({ locale, catalog, children }: { locale: Locale; catalog: Catalog; children: ReactNode }) {
  const value = useMemo(() => ({ locale, t: createT(locale, catalog), format: createFormat(locale) }), [locale, catalog]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useI18n(): I18n {
  const value = useContext(Context);
  if (!value) throw new Error("I18nProvider fehlt");
  return value;
}

export const useT = (): TFunction => useI18n().t;
export const useFormat = (): Format => useI18n().format;
export const useLocale = (): Locale => useI18n().locale;
