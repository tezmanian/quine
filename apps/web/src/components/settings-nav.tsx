import { Tabs, type TabItem } from "@/components/tabs";
import { getT } from "@/i18n/server";
import type { TFunction } from "@/i18n/translate";

type Key = "settings" | "users" | "transfer";

/** Reiter der globalen Einstellungen; reine Liste, damit die Sichtbarkeit ohne Browser testbar ist. */
export function settingsTabs(showUsers: boolean, showTransfer: boolean, t: TFunction): TabItem[] {
  return [
    { id: "settings", label: t("settings.tabs.general"), href: "/settings" },
    ...(showUsers ? [{ id: "users", label: t("settings.tabs.users"), href: "/admin/users" }] : []),
    ...(showTransfer ? [{ id: "transfer", label: t("settings.tabs.transfer"), href: "/admin/transfer" }] : []),
  ];
}

/**
 * Unterpunkte der Einstellungen: „Benutzer“ nur für Admins (Entscheidung 0017), „Import/Export“ nur mit der UI-Aktion
 * `transferData` (Entscheidung 0024); der Server prüft trotzdem. Ohne beide Rechte gibt es keine Navigation.
 */
export async function SettingsNav({ current, showUsers, showTransfer = false }: { current: Key; showUsers: boolean; showTransfer?: boolean }) {
  if (!showUsers && !showTransfer) return null;
  const { t } = await getT();
  return <Tabs items={settingsTabs(showUsers, showTransfer, t)} current={current} label={t("settings.title")} testId="settings-nav" />;
}
