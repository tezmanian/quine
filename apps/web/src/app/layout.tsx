import type { Metadata } from "next";
import type { ReactNode } from "react";
import { I18nProvider } from "@/i18n/provider";
import { clientCatalog, getT } from "@/i18n/server";
import { TimeZoneSync } from "@/components/time-zone-sync";
import { inter, jetbrainsMono } from "./fonts";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: "Quine", description: t("meta.description") };
}

/**
 * Wurzel: nur Hülle, keine Daten. Der Rahmen mit Seitenleiste liegt in `(app)/layout.tsx`, damit `/login` nichts davon ausliefert.
 * `<html lang>` und der Sprachkatalog für Client-Komponenten folgen der gewählten Sprache.
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
  const { locale, timeZone, isFallbackUtc } = await getT();
  return (
    <html lang={locale} className={`${inter.variable} ${jetbrainsMono.variable}`}>
      <body className="min-h-screen font-sans antialiased">
        <I18nProvider locale={locale} catalog={clientCatalog(locale)} timeZone={timeZone} isFallbackUtc={isFallbackUtc}>
          <TimeZoneSync current={timeZone} isFallback={isFallbackUtc} />
          {children}
        </I18nProvider>
      </body>
    </html>
  );
}
