import type { Metadata } from "next";
import type { ReactNode } from "react";
import { inter, jetbrainsMono } from "./fonts";
import "./globals.css";

export const metadata: Metadata = {
  title: "Quine",
  description: "Aufgaben an Coding-Agenten geben, Pläne freigeben, Ergebnisse prüfen",
};

/** Wurzel: nur Hülle, keine Daten. Der Rahmen mit Seitenleiste liegt in `(app)/layout.tsx`, damit `/login` nichts davon ausliefert. */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="de" className={`${inter.variable} ${jetbrainsMono.variable}`}>
      <body className="min-h-screen font-sans antialiased">{children}</body>
    </html>
  );
}
