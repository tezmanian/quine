import { AgentSecretsBoard } from "@/components/agent-secrets-board";
import { AgentDefaultsForm } from "@/components/agent-defaults-form";
import { SettingsNav } from "@/components/settings-nav";
import { Alert } from "@/components/ui/alert";
import { getAgentDefaults, getAgentSecrets, getProjectAgents, getSettings, listPlugins, listProjects } from "@/lib/api";
import { getT } from "@/i18n/server";
import { agentPluginNames, capabilitiesOf, disabledAgentPlugins, inheritingCount } from "@/lib/agents";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { canViewAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

/** Seite „Agenten-Standards“ (Entscheidung 0036, Baustein B): nur mit der UI-Aktion `configureAgents`; der Server prüft trotzdem. */
export default async function AgentDefaultsPage() {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (!me || !can(me, "configureAgents")) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("agents.standards.title")}</h1>
        <Alert variant="warning" data-testid="forbidden">
          {authState === "unknown" ? t("agents.standards.unreachable") : t("agents.standards.forbidden")}
        </Alert>
      </div>
    );
  }
  const [view, plugins, projects] = await Promise.all([getAgentDefaults(), listPlugins().catch(() => []), listProjects().catch(() => [])]);
  // Wie viele Projekte haben keine eigene Liste (erben also alles)? Abfrage je Projekt; schlägt eine fehl, wird nichts behauptet.
  const views = await Promise.all(projects.map((p) => getProjectAgents(p.id).catch(() => undefined)));
  const inheriting = views.every((v) => v !== undefined) ? inheritingCount(views.filter((v) => v !== undefined)) : undefined;
  const disabled = disabledAgentPlugins(await getSettings().catch(() => undefined));
  const names = agentPluginNames(plugins, Object.values(view.defaults).map((d) => d.plugin), disabled);
  const capabilities = Object.fromEntries(names.map((n) => [n, capabilitiesOf(plugins, n)]));
  // Zugangsdaten (Entscheidung 0048): nur mit dem Recht; ein Ladefehler zeigt einen Hinweis statt die Seite zu stören
  const secrets = can(me, "configureAgentSecrets") ? await getAgentSecrets().catch(() => null) : undefined;
  return (
    <div className="space-y-6">
      <SettingsNav current="agents" showUsers={authState === "active" && can(me, "manageUsers")} showTransfer={can(me, "transferData")} showAgents showSkills={can(me, "manageSkills")} showSecrets={can(me, "configureMcp")} showAudit={canViewAudit(me)} />
      <h1 className="text-2xl font-semibold">{t("agents.standards.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("agents.standards.intro")}</p>
      <AgentDefaultsForm defaults={view.defaults} pluginNames={names} capabilities={capabilities} inheriting={inheriting} version={view.version} lastModels={view.lastModels} />
      {secrets === null && (
        <Alert variant="warning" data-testid="agent-secrets-error">
          {t("agentSecrets.loadError")}
        </Alert>
      )}
      {secrets && <AgentSecretsBoard view={secrets} />}
    </div>
  );
}
