import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { logoutAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { CurrentUserProvider } from "@/components/current-user";
import { EventsProvider } from "@/components/events-provider";
import { UserMenu } from "@/components/user-menu";
import { currentUser } from "@/lib/current";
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

export default async function RootLayout({ children }: { children: ReactNode }) {
  const { authState, me, avatarUrl } = await currentUser();
  // Das Passwort gilt nur ohne auth-Plugin; mit Plugin zeigt die Kopfzeile den Benutzer.
  const withLogin = authState === "inactive" && accessMode(process.env).mode === "password";
  return (
    <html lang="de">
      <body className="min-h-screen font-sans antialiased">
        <CurrentUserProvider user={me ? { id: me.id, role: me.role, ...(me.actions ? { actions: me.actions } : {}), ...(me.requiredRoles ? { requiredRoles: me.requiredRoles } : {}) } : {}}>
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
              {authState === "active" && me && <UserMenu name={me.displayName} role={me.role} avatarUrl={avatarUrl} />}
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
        </CurrentUserProvider>
      </body>
    </html>
  );
}
