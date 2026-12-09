import { Tabs, type TabItem } from "@/components/tabs";

type Key = "settings" | "users" | "transfer";

/** Reiter der globalen Einstellungen; reine Liste, damit die Sichtbarkeit ohne Browser testbar ist. */
export function settingsTabs(showUsers: boolean, showTransfer: boolean): TabItem[] {
  return [
    { id: "settings", label: "Allgemein", href: "/settings" },
    ...(showUsers ? [{ id: "users", label: "Benutzer", href: "/admin/users" }] : []),
    ...(showTransfer ? [{ id: "transfer", label: "Import/Export", href: "/admin/transfer" }] : []),
  ];
}

/**
 * Unterpunkte der Einstellungen: „Benutzer“ nur für Admins (Entscheidung 0017), „Import/Export“ nur mit der UI-Aktion
 * `transferData` (Entscheidung 0024); der Server prüft trotzdem. Ohne beide Rechte gibt es keine Navigation.
 */
export function SettingsNav({ current, showUsers, showTransfer = false }: { current: Key; showUsers: boolean; showTransfer?: boolean }) {
  if (!showUsers && !showTransfer) return null;
  return <Tabs items={settingsTabs(showUsers, showTransfer)} current={current} label="Einstellungen" testId="settings-nav" />;
}
