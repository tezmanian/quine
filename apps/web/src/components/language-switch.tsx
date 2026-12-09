"use client";

import { useTransition } from "react";
import { setLocaleAction } from "@/app/actions";
import { useLocale, useT } from "@/i18n/provider";
import { LOCALES, LOCALE_NAMES } from "@/i18n/locales";

/** Umschalter der Sprache (DE/EN). Setzt nur das Cookie; die Seite rendert neu, ohne Neuladen der Daten. */
export function LanguageSwitch() {
  const locale = useLocale();
  const t = useT();
  const [pending, start] = useTransition();
  return (
    <div role="group" aria-label={t("language.label")} className="flex items-center gap-1 text-xs" data-testid="language-switch">
      {LOCALES.map((code) => (
        <button
          key={code}
          type="button"
          lang={code}
          title={LOCALE_NAMES[code].name}
          aria-pressed={code === locale}
          disabled={pending}
          onClick={() => code !== locale && start(() => setLocaleAction(code))}
          className={`h-8 min-w-9 rounded-md border px-2 font-medium ${code === locale ? "border-foreground bg-border" : "border-input text-muted-foreground hover:bg-accent"}`}
          data-testid={`language-${code}`}
        >
          {LOCALE_NAMES[code].short}
        </button>
      ))}
    </div>
  );
}
