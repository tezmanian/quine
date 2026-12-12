import { SecretsBoard } from "@/components/secrets-board";
import { SettingsNav } from "@/components/settings-nav";
import { Alert } from "@/components/ui/alert";
import { McpTemplates } from "@/components/mcp-templates";
import { listMcpTemplates, listProjects, listSecrets } from "@/lib/api";
import { getT } from "@/i18n/server";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/**
 * Seite „Geheimnisse“ (Entscheidung 0037, Baustein B): Zugangsdaten für externe MCP-Server, nur mit der UI-Aktion `configureMcp` (admin).
 * Die Seite lädt nur Metadaten; Werte liefert der Server nie. Der Server prüft jede Anfrage trotzdem.
 */
export default async function SecretsPage() {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (!me || !can(me, "configureMcp")) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("mcp.secrets.title")}</h1>
        <Alert variant="warning" data-testid="forbidden">
          {authState === "unknown" ? t("mcp.secrets.unreachable") : t("mcp.secrets.forbidden")}
        </Alert>
      </div>
    );
  }
  const [view, projects, templates] = await Promise.all([listSecrets(), listProjects().catch(() => []), listMcpTemplates().then((r) => r.templates).catch(() => undefined)]);
  return (
    <div className="space-y-6">
      <SettingsNav current="secrets" showUsers={authState === "active" && can(me, "manageUsers")} showTransfer={can(me, "transferData")} showAgents={can(me, "configureAgents")} showSkills={can(me, "manageSkills")} showSecrets />
      <h1 className="text-2xl font-semibold">{t("mcp.secrets.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("mcp.secrets.intro")}</p>
      <SecretsBoard secrets={view.secrets} available={view.available} projects={projects.map((p) => ({ id: p.id, name: p.name }))} />
      <McpTemplates templates={templates ?? []} loadFailed={templates === undefined} />
    </div>
  );
}
