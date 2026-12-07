import Link from "next/link";

/** Unterpunkte der Einstellungen: „Benutzer“ nur für Admins (Entscheidung 0017; der Server prüft trotzdem). */
export function SettingsNav({ current, showUsers }: { current: "settings" | "users"; showUsers: boolean }) {
  if (!showUsers) return null;
  const item = (key: "settings" | "users", href: string, label: string) => (
    <Link href={href} aria-current={current === key ? "page" : undefined} className={current === key ? "font-medium" : "text-muted-foreground hover:text-foreground"}>
      {label}
    </Link>
  );
  return (
    <nav className="flex gap-4 border-b pb-2 text-sm" aria-label="Einstellungen" data-testid="settings-nav">
      {item("settings", "/settings", "Allgemein")}
      {item("users", "/admin/users", "Benutzer")}
    </nav>
  );
}
