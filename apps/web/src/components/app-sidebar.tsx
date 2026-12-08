"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { logoutAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { Logo, NavIconSvg } from "@/components/nav-icons";
import { ProjectSelect } from "@/components/project-select";
import { UserMenu } from "@/components/user-menu";
import { useEvents } from "@/components/events-provider";
import { NAV_ITEMS, isActive } from "@/lib/nav";
import type { ProjectOption } from "@/lib/project-select";
import type { UserRoleName } from "@/lib/types";
import { workerUsageText, type WorkerUsage } from "@/lib/worker-usage";

export interface SidebarUser {
  name: string;
  role: UserRoleName;
  avatarUrl?: string | undefined;
}

export interface AppSidebarProps {
  projects: ProjectOption[];
  /** `undefined`: Server nicht erreichbar */
  workers: WorkerUsage | undefined;
  user?: SidebarUser | undefined;
  /** `auth`: Benutzermenü (auth-Plugin), `password`: nur „Abmelden“ (Passwort-Modus), `none`: offen */
  login: "auth" | "password" | "none";
}

function PasswordLogout({ user }: { user: SidebarUser | undefined }) {
  const { disconnect } = useEvents();
  if (user) return <UserMenu name={user.name} role={user.role} avatarUrl={user.avatarUrl} withTestIds={false} />;
  return (
    <form action={logoutAction} onSubmit={() => disconnect()}>
      <Button type="submit" variant="outline" size="sm" className="w-full">
        Abmelden
      </Button>
    </form>
  );
}

/**
 * Seitenleiste (ab 768 px feste Spalte links, darunter eine Kopfzeile mit Menüknopf). Bekommt nur Namen und Zahlen, die der angemeldete
 * Benutzer ohnehin sieht. Das Menü schließt mit Escape und bei jeder Navigation; alles bleibt per Tastatur bedienbar.
 */
export function AppSidebar({ projects, workers, user, login }: AppSidebarProps) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      toggle.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <aside className="border-b border-sidebar-border bg-sidebar md:sticky md:top-0 md:h-screen md:w-60 md:shrink-0 md:border-b-0 md:border-r" data-testid="sidebar">
      <a href="#inhalt" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-card focus:px-3 focus:py-2 focus:text-sm focus:shadow">
        Zum Inhalt
      </a>
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between gap-2 px-4 py-3">
          <Link href="/" className="flex items-center gap-2 rounded-md text-lg font-semibold">
            <Logo />
            Quine
          </Link>
          <button
            ref={toggle}
            type="button"
            className="inline-flex h-10 items-center rounded-md border border-input bg-card px-3 text-sm font-medium md:hidden"
            aria-expanded={open}
            aria-controls="sidebar-panel"
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "Menü schließen" : "Menü"}
          </button>
        </div>
        <div id="sidebar-panel" className={`${open ? "flex" : "hidden"} min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 pb-4 md:flex`}>
          <Suspense fallback={null}>
            <ProjectSelect projects={projects} />
          </Suspense>
          <nav aria-label="Hauptmenü" className="flex-1">
            <ul className="space-y-1">
              {NAV_ITEMS.map((item) => {
                const active = isActive(item.href, pathname);
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      className={`flex h-10 items-center gap-3 rounded-md px-3 text-sm ${active ? "bg-border font-medium text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
                    >
                      <NavIconSvg icon={item.icon} />
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div className="space-y-3 border-t border-sidebar-border pt-3">
            <p className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="worker-usage">
              <span aria-hidden="true" className={`h-2 w-2 rounded-full ${workers && workers.total > 0 ? "bg-status-done" : "bg-status-plan"}`} />
              {workerUsageText(workers)}
            </p>
            {login === "auth" && user && <UserMenu name={user.name} role={user.role} avatarUrl={user.avatarUrl} />}
            {login === "password" && <PasswordLogout user={user} />}
          </div>
        </div>
      </div>
    </aside>
  );
}
