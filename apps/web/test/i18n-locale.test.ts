import { describe, expect, it } from "vitest";
import { DEFAULT_LOCALE, LOCALE_COOKIE } from "@/i18n/locales";
import { parseAcceptLanguage, resolveLocale } from "@/i18n/resolve-locale";

describe("Sprachwahl", () => {
  it("Standard ist Deutsch, Cookie heißt quine-lang", () => {
    expect(DEFAULT_LOCALE).toBe("de");
    expect(LOCALE_COOKIE).toBe("quine-lang");
    expect(resolveLocale({})).toBe("de");
  });

  it("der Cookie gilt vor Accept-Language", () => {
    expect(resolveLocale({ cookie: "de", acceptLanguage: "en-US,en;q=0.9" })).toBe("de");
    expect(resolveLocale({ cookie: "en", acceptLanguage: "de-DE" })).toBe("en");
  });

  it("Accept-Language gilt vor dem Standard", () => {
    expect(resolveLocale({ acceptLanguage: "en-GB,en;q=0.8" })).toBe("en");
    expect(resolveLocale({ cookie: undefined, acceptLanguage: "en" })).toBe("en");
  });

  it("ungültiger Cookie-Wert wird ignoriert", () => {
    expect(resolveLocale({ cookie: "fr", acceptLanguage: "en" })).toBe("en");
    expect(resolveLocale({ cookie: "EN-us", acceptLanguage: "de" })).toBe("de");
    expect(resolveLocale({ cookie: "", acceptLanguage: null })).toBe("de");
  });

  it("q-Werte und Teilsprachen", () => {
    expect(parseAcceptLanguage("fr;q=0.9, en;q=0.8, de;q=0.7")).toEqual(["en", "de"]);
    expect(parseAcceptLanguage("de;q=0.5, en-GB;q=0.9")).toEqual(["en", "de"]);
    expect(parseAcceptLanguage("en;q=0")).toEqual([]);
    expect(parseAcceptLanguage("*")).toEqual([]);
    expect(resolveLocale({ acceptLanguage: "fr-FR, es;q=0.8" })).toBe("de");
    expect(parseAcceptLanguage(null)).toEqual([]);
  });

  it("bei gleichem q gilt die Reihenfolge", () => {
    expect(parseAcceptLanguage("en, de")).toEqual(["en", "de"]);
  });
});
