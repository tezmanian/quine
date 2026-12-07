import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { logoutAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { EventsProvider } from "@/components/events-provider";
import { accessMode } from "@/lib/session";
import { ServerErrorBanner } from "@/components/server-error-banner";
import "./globals.css";

export const metadata: Metadata = {
  title: "Quine",
  description: "Aufgaben an Coding-Agenten geben, Pläne freigeben, Ergebnisse prüfen",
};

const NAV = [
  { href: "/", label: "Board" },
  { href: "/chat", label: "Aufgabe senden" },
  { href: "/projects", label: "Projekte" },
  { href: "/plugins", label: "Plugins" },
  { href: "/settings", label: "Einstellungen" },
];

export default function RootLayout({ children }: { children: ReactNode }) {
  const withLogin = accessMode(process.env).mode === "password";
  return (
    <html lang="de">
      <body className="min-h-screen font-sans antialiased">
        <EventsProvider>
          <header className="border-b">
            <nav className="mx-auto flex max-w-7xl items-center gap-6 px-4 py-3" aria-label="Hauptmenü">
              <Link href="/" className="text-lg font-semibold">
                Quine
              </Link>
              {NAV.map((item) => (
                <Link key={item.href} href={item.href} className="text-sm text-muted-foreground hover:text-foreground">
                  {item.label}
                </Link>
              ))}
              {withLogin && (
                <form action={logoutAction} className="ml-auto">
                  <Button type="submit" variant="ghost" size="sm">
                    Abmelden
                  </Button>
                </form>
              )}
            </nav>
          </header>
          <main className="mx-auto max-w-7xl space-y-4 px-4 py-6">
            <ServerErrorBanner />
            {children}
          </main>
        </EventsProvider>
      </body>
    </html>
  );
}
