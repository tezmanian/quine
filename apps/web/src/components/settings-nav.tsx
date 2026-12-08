import Link from "next/link";

type Key = "settings" | "users" | "transfer";

/**
 * Unterpunkte der Einstellungen: „Benutzer“ nur für Admins (Entscheidung 0017), „Import/Export“ nur mit der UI-Aktion
 * `transferData` (Entscheidung 0024); der Server prüft trotzdem. Ohne beide Rechte gibt es keine Navigation.
 */
export function SettingsNav({ current, showUsers, showTransfer = false }: { current: Key; showUsers: boolean; showTransfer?: boolean }) {
  if (!showUsers && !showTransfer) return null;
  const item = (key: Key, href: string, label: string) => (
    <Link href={href} aria-current={current === key ? "page" : undefined} className={current === key ? "font-medium" : "text-muted-foreground hover:text-foreground"}>
      {label}
    </Link>
  );
  return (
    <nav className="flex gap-4 border-b pb-2 text-sm" aria-label="Einstellungen" data-testid="settings-nav">
      {item("settings", "/settings", "Allgemein")}
      {showUsers && item("users", "/admin/users", "Benutzer")}
      {showTransfer && item("transfer", "/admin/transfer", "Import/Export")}
    </nav>
  );
}
