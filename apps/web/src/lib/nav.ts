export type NavIcon = "cockpit" | "board" | "queue" | "archive" | "send" | "projects" | "plugins" | "settings";

export interface NavItem {
  href: string;
  /** Schlüssel der Bezeichnung in den Sprachdateien */
  labelKey: string;
  icon: NavIcon;
}

/** Hauptmenü: Cockpit (Startseite) zuerst, das Board hat eine eigene Seite. */
export const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", labelKey: "nav.cockpit", icon: "cockpit" },
  { href: "/board", labelKey: "nav.board", icon: "board" },
  { href: "/queue", labelKey: "nav.queue", icon: "queue" },
  { href: "/tasks", labelKey: "nav.archive", icon: "archive" },
  { href: "/chat", labelKey: "nav.send", icon: "send" },
  { href: "/projects", labelKey: "nav.projects", icon: "projects" },
  { href: "/plugins", labelKey: "nav.plugins", icon: "plugins" },
  { href: "/settings", labelKey: "nav.settings", icon: "settings" },
];

/**
 * Ist der Eintrag aktiv? „/“ (Cockpit) nur genau, sonst Pfadpräfix. Die Aufgabenseite (`/tasks/<id>`) gehört zum Board (`/board`), die Liste `/tasks` zum Archiv;
 * `/admin/*` (Benutzer, Import/Export) und `/workers` zu den Einstellungen.
 */
export function isActive(href: string, pathname: string): boolean {
  const path = pathname.split(/[?#]/)[0] ?? "/";
  if (href === "/") return path === "/";
  if (href === "/board") return path === "/board" || path.startsWith("/board/") || path.startsWith("/tasks/");
  if (href === "/tasks") return path === "/tasks";
  if (href === "/settings") return path === href || path.startsWith(`${href}/`) || path === "/admin" || path.startsWith("/admin/") || path === "/workers";
  return path === href || path.startsWith(`${href}/`);
}
