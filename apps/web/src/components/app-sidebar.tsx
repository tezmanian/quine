"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { logoutAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { LanguageSwitch } from "@/components/language-switch";
import { useT } from "@/i18n/provider";
import { Logo, NavIconSvg } from "@/components/nav-icons";
import { ProjectSelect } from "@/components/project-select";
import { UserMenu } from "@/components/user-menu";
import { useShortcuts } from "@/components/shortcuts-provider";
import { useEvents } from "@/components/events-provider";
import { NAV_ITEMS, isActive } from "@/lib/nav";
import type { ProjectOption } from "@/lib/project-select";
import type { UserRoleName } from "@/lib/types";
import { SidebarRefresh } from "@/components/sidebar-refresh";
import { WorkerPanel, type WorkerPanelData } from "@/components/worker-panel";

export interface SidebarUser {
  name: string;
  role: UserRoleName;
  avatarUrl?: string | undefined;
}

export interface AppSidebarProps {
  projects: ProjectOption[];
  /** `undefined`: Server nicht erreichbar */
  workers: WorkerPanelData | undefined;
  user?: SidebarUser | undefined;
  /** `auth`: Benutzermenü (auth-Plugin), `password`: nur „Abmelden“ (Passwort-Modus), `none`: offen */
  login: "auth" | "password" | "none";
}

function PasswordLogout({ user }: { user: SidebarUser | undefined }) {
  const { disconnect } = useEvents();
  const t = useT();
  if (user) return <UserMenu name={user.name} role={user.role} avatarUrl={user.avatarUrl} withTestIds={false} />;
  return (
    <form action={logoutAction} onSubmit={() => disconnect()}>
      <Button type="submit" variant="outline" size="sm" className="w-full">
        {t("common.logout")}
      </Button>
    </form>
  );
}

/**
 * Seitenleiste (ab 768 px feste Spalte links, darunter eine Kopfzeile mit Menüknopf). Bekommt nur Namen und Zahlen, die der angemeldete
 * Benutzer ohnehin sieht. Das Menü schließt mit Escape und bei jeder Navigation; alles bleibt per Tastatur bedienbar.
 */
export function AppSidebar({ projects, workers, user, login }: AppSidebarProps) {
  const t = useT();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const { openPalette } = useShortcuts();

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
        {t("nav.skip")}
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
            {open ? t("nav.menuClose") : t("nav.menu")}
          </button>
        </div>
        <div id="sidebar-panel" className={`${open ? "flex" : "hidden"} min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 pb-4 md:flex`}>
          <Suspense fallback={null}>
            <ProjectSelect projects={projects} />
          </Suspense>
          <button
            type="button"
            onClick={openPalette}
            aria-keyshortcuts="Control+K Meta+K"
            className="flex h-10 items-center justify-between gap-2 rounded-md border border-input bg-card px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            data-testid="palette-open"
          >
            <span>{t("palette.open")}</span>
            <kbd className="rounded border px-1.5 py-0.5 font-mono text-xs">{t("palette.paletteKey")}</kbd>
          </button>
          <nav aria-label={t("nav.main")} className="flex-1">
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
                      {t(item.labelKey)}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div className="space-y-3 border-t border-sidebar-border pt-3">
            <WorkerPanel data={workers} />
            <SidebarRefresh />
            <LanguageSwitch />
            {login === "auth" && user && <UserMenu name={user.name} role={user.role} avatarUrl={user.avatarUrl} />}
            {login === "password" && <PasswordLogout user={user} />}
          </div>
        </div>
      </div>
    </aside>
  );
}
