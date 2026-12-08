import localFont from "next/font/local";

/**
 * Selbst gehostete Schriften (Variable-Fonts, Teilmenge „latin“ inkl. Umlaute und ß; Herkunft und Lizenz: `fonts/README.md`).
 * `next/font/local` liefert sie vom eigenen Server aus; Build und Seite brauchen kein Netz zu Google.
 */
export const inter = localFont({
  src: "./fonts/inter-latin-wght.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-inter",
});

export const jetbrainsMono = localFont({
  src: "./fonts/jetbrains-mono-latin-wght.woff2",
  weight: "100 800",
  style: "normal",
  display: "swap",
  variable: "--font-jetbrains-mono",
});
