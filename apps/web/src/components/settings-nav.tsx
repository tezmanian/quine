import { Tabs, type TabItem } from "@/components/tabs";
import { getT } from "@/i18n/server";
import type { TFunction } from "@/i18n/translate";

type Key = "settings" | "agents" | "skills" | "users" | "transfer" | "audit";

/** Reiter der globalen Einstellungen; reine Liste, damit die Sichtbarkeit ohne Browser testbar ist. */
export function settingsTabs(showUsers: boolean, showTransfer: boolean, t: TFunction, showAgents = false, showSkills = false, showAudit = false): TabItem[] {
  return [
    { id: "settings", label: t("settings.tabs.general"), href: "/settings" },
    ...(showAgents ? [{ id: "agents", label: t("agents.settingsTab"), href: "/admin/agents" }] : []),
    ...(showSkills ? [{ id: "skills", label: t("skills.tab"), href: "/admin/skills" }] : []),
    ...(showUsers ? [{ id: "users", label: t("settings.tabs.users"), href: "/admin/users" }] : []),
    ...(showTransfer ? [{ id: "transfer", label: t("settings.tabs.transfer"), href: "/admin/transfer" }] : []),
    ...(showAudit ? [{ id: "audit", label: t("audit.tab"), href: "/admin/audit" }] : []),
  ];
}

/**
 * Unterpunkte der Einstellungen: „Benutzer“ nur für Admins (Entscheidung 0017), „Import/Export“ nur mit der UI-Aktion
 * `transferData` (Entscheidung 0024); der Server prüft trotzdem. Ohne beide Rechte gibt es keine Navigation.
 */
export async function SettingsNav({ current, showUsers, showTransfer = false, showAgents = false, showSkills = false, showAudit = false }: { current: Key; showUsers: boolean; showTransfer?: boolean; showAgents?: boolean; showSkills?: boolean; showAudit?: boolean }) {
  if (!showUsers && !showTransfer && !showAgents && !showSkills && !showAudit) return null;
  const { t } = await getT();
  return <Tabs items={settingsTabs(showUsers, showTransfer, t, showAgents, showSkills, showAudit)} current={current} label={t("settings.title")} testId="settings-nav" />;
}
