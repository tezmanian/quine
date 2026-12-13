import Link from "next/link";
import { getT } from "@/i18n/server";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SettingsNav } from "@/components/settings-nav";
import { SettingsForm } from "@/components/settings-form";
import { getSettings } from "@/lib/api";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { canViewAudit } from "@/lib/audit";
import { sectionsFor } from "@/lib/settings-form";
import { globalRows } from "@/lib/settings-page";
import { withoutLegacyAgentSettings } from "@/lib/agents";

export const dynamic = "force-dynamic";

/**
 * Globale Einstellungen der Web-UI (Entscheidung 0019, Baustein B). Die Abschnitte kommen aus dem Register des Servers
 * (Entscheidung 0021, Baustein A); eine neue Einstellung braucht dort nur einen Eintrag. Werte je Projekt stehen auf der Seite des Projekts.
 */
export default async function SettingsPage() {
  const ctx = await getT();
  const { t } = ctx;
  const [full, { authState, me }] = await Promise.all([getSettings(), currentUser()]);
  // Modell, Aufwand, Prompt und Skills je Rolle stehen jetzt bei den Agenten (0036 B); das Register des Servers bleibt unverändert
  const view = { ...full, registry: withoutLegacyAgentSettings(full.registry) };

  return (
    <div className="space-y-6">
      <SettingsNav current="settings" showUsers={authState === "active" && me !== undefined && can(me, "manageUsers")} showTransfer={me !== undefined && can(me, "transferData")} showAgents={can(me, "configureAgents")} showSkills={can(me, "manageSkills")} showSecrets={can(me, "configureMcp")} showAudit={canViewAudit(me)} />
      <h1 className="text-[26px] font-semibold leading-tight">{t("settings.title")}</h1>
      <p className="text-sm text-muted-foreground" data-testid="settings-hint">
        {t("settings.hint", { file: "\u0000" })
          .split("\u0000")
          .flatMap((part, i) => [part, i === 0 ? <code key="file">worker-plugins.json</code> : null])}
      </p>
      <p className="text-sm text-muted-foreground" data-testid="settings-projects-hint">
        {t("settings.projectsHint")}
      </p>
      <p className="text-sm text-muted-foreground" data-testid="settings-agents-hint">
        {t("agents.legacyHint")}{" "}
        <Link href="/admin/agents" className="underline">
          {t("agents.defaultsLink")}
        </Link>
      </p>
      <SettingsForm
        target={{ kind: "global" }}
        sections={sectionsFor(view, "global", t).map((section) => ({ id: section.id, title: section.title, description: section.description, rows: globalRows(view, section.id, ctx) }))}
        afterNav={[{ id: "workers", title: t("settings.workersTitle") }]}
        after={
          <Card id="settings-workers" className="scroll-mt-4" data-testid="settings-workers">
            <CardHeader>
              <CardTitle>{t("settings.workersTitle")}</CardTitle>
              <CardDescription>{t("settings.workersDescription")}</CardDescription>
            </CardHeader>
            <CardContent>
              <Link href="/workers" className="text-sm underline" data-testid="settings-workers-link">
                {t("settings.workersLink")}
              </Link>
            </CardContent>
          </Card>
        }
      />
    </div>
  );
}
