import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PluginConfigForm } from "@/components/plugin-config-form";
import { fieldsFromSchema } from "@/lib/config-form";
import { getPluginConfig, listPlugins } from "@/lib/api";

export const dynamic = "force-dynamic";

const STATUS: Record<string, { label: string; variant: "success" | "destructive" | "secondary" }> = {
  loaded: { label: "geladen", variant: "success" },
  failed: { label: "Ladefehler", variant: "destructive" },
  skipped: { label: "übersprungen", variant: "secondary" },
};

export default async function PluginsPage() {
  const plugins = await listPlugins();
  const configs = new Map(
    await Promise.all(plugins.filter((p) => p.status !== "failed" && p.configSchema !== undefined).map(async (p) => [p.name, await getPluginConfig(p.name)] as const)),
  );

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Plugins</h1>
      <div className="space-y-4" data-testid="plugin-list">
        {plugins.map((plugin) => {
          const status = STATUS[plugin.status] ?? { label: plugin.status, variant: "secondary" as const };
          const fields = fieldsFromSchema(plugin.configSchema);
          const config = configs.get(plugin.name);
          return (
            <Card key={plugin.name}>
              <CardHeader>
                <CardTitle>
                  {plugin.displayName ?? plugin.name} <Badge variant={status.variant}>{status.label}</Badge>
                </CardTitle>
                <CardDescription>
                  {plugin.name}
                  {plugin.version ? ` ${plugin.version}` : ""}
                  {plugin.extensionPoint ? ` · ${plugin.extensionPoint}` : ""}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {plugin.error && (
                  <p className="text-sm text-red-800" data-testid="plugin-error">
                    Ladefehler ({plugin.error.code}): {plugin.error.message}
                  </p>
                )}
                {plugin.permissions?.network && plugin.permissions.network.length > 0 && (
                  <p className="text-sm">
                    <span className="text-muted-foreground">Netzwerk:</span> {plugin.permissions.network.join(", ")}
                  </p>
                )}
                {plugin.secrets && plugin.secrets.length > 0 && (
                  <ul className="text-sm" data-testid="plugin-secrets">
                    {plugin.secrets.map((s) => (
                      <li key={s.name}>
                        <span className="font-mono">{s.name}</span>: <Badge variant={s.set ? "success" : "warning"}>{s.set ? "gesetzt" : "nicht gesetzt"}</Badge>
                      </li>
                    ))}
                    <li className="text-xs text-muted-foreground">Secrets werden nur in <code>QUINE_DATA_DIR/.env</code> oder der Umgebung des Servers gesetzt, nie hier.</li>
                  </ul>
                )}
                {config?.restartRequired && <p className="text-sm text-amber-800">Die gespeicherte Konfiguration gilt erst nach einem Neustart des Servers.</p>}
                {fields.length > 0 && config && <PluginConfigForm plugin={plugin.name} fields={fields} values={config.config} />}
                {fields.length === 0 && plugin.status === "loaded" && <p className="text-sm text-muted-foreground">Keine Einstellungen.</p>}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
