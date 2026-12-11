export type NavIcon = "board" | "queue" | "archive" | "send" | "projects" | "plugins" | "settings";

export interface NavItem {
  href: string;
  /** Schlüssel der Bezeichnung in den Sprachdateien */
  labelKey: string;
  icon: NavIcon;
}

/** Hauptmenü wie bisher. */
export const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", labelKey: "nav.board", icon: "board" },
  { href: "/queue", labelKey: "nav.queue", icon: "queue" },
  { href: "/tasks", labelKey: "nav.archive", icon: "archive" },
  { href: "/chat", labelKey: "nav.send", icon: "send" },
  { href: "/projects", labelKey: "nav.projects", icon: "projects" },
  { href: "/plugins", labelKey: "nav.plugins", icon: "plugins" },
  { href: "/settings", labelKey: "nav.settings", icon: "settings" },
];

/**
 * Ist der Eintrag aktiv? „/“ nur genau, sonst Pfadpräfix. Die Aufgabenseite (`/tasks/<id>`) gehört zum Board, die Liste `/tasks` zum Archiv;
 * `/admin/*` (Benutzer, Import/Export) und `/workers` zu den Einstellungen.
 */
export function isActive(href: string, pathname: string): boolean {
  const path = pathname.split(/[?#]/)[0] ?? "/";
  if (href === "/") return path === "/" || path.startsWith("/tasks/");
  if (href === "/tasks") return path === "/tasks";
  if (href === "/settings") return path === href || path.startsWith(`${href}/`) || path === "/admin" || path.startsWith("/admin/") || path === "/workers";
  return path === href || path.startsWith(`${href}/`);
}
