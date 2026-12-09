export type NavIcon = "board" | "archive" | "send" | "projects" | "plugins" | "settings";

export interface NavItem {
  href: string;
  label: string;
  icon: NavIcon;
}

/** Hauptmenü wie bisher. */
export const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "Board", icon: "board" },
  { href: "/tasks", label: "Archiv", icon: "archive" },
  { href: "/chat", label: "Aufgabe senden", icon: "send" },
  { href: "/projects", label: "Projekte", icon: "projects" },
  { href: "/plugins", label: "Plugins", icon: "plugins" },
  { href: "/settings", label: "Einstellungen", icon: "settings" },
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
