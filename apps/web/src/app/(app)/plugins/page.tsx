import { getT } from "@/i18n/server";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PluginConfigForm } from "@/components/plugin-config-form";
import { fieldsFromSchema } from "@/lib/config-form";
import { tOr } from "@/i18n/translate";
import { getPluginConfig, listPlugins } from "@/lib/api";
import { lacksAdmin } from "@/lib/types";

export const dynamic = "force-dynamic";

const STATUS: Record<string, "success" | "destructive" | "secondary"> = { loaded: "success", failed: "destructive", skipped: "secondary" };

export default async function PluginsPage() {
  const { t } = await getT();
  const plugins = await listPlugins();
  const configs = new Map(
    await Promise.all(plugins.filter((p) => p.status !== "failed" && p.configSchema !== undefined).map(async (p) => [p.name, await getPluginConfig(p.name)] as const)),
  );

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">{t("plugins.title")}</h1>
      <div className="space-y-4" data-testid="plugin-list">
        {plugins.map((plugin) => {
          const variant = STATUS[plugin.status] ?? "secondary";
          const statusLabel = tOr(t, `plugins.status.${plugin.status}`, plugin.status);
          const fields = fieldsFromSchema(plugin.configSchema);
          const config = configs.get(plugin.name);
          return (
            <Card key={plugin.name}>
              <CardHeader>
                <CardTitle>
                  {plugin.displayName ?? plugin.name} <Badge variant={variant}>{statusLabel}</Badge>
                  {plugin.authStatus?.enabled && !plugin.authStatus.effective && lacksAdmin(plugin.authStatus) && (
                    <>
                      {" "}
                      <Badge variant="warning" data-testid="no-admin-badge">
                        {t("plugins.noAdminBadge")}
                      </Badge>
                    </>
                  )}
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
                    {t("plugins.loadError", { code: plugin.error.code, message: plugin.error.message })}
                  </p>
                )}
                {plugin.permissions?.network && plugin.permissions.network.length > 0 && (
                  <p className="text-sm">
                    <span className="text-muted-foreground">{t("plugins.network")}</span> {plugin.permissions.network.join(", ")}
                  </p>
                )}
                {plugin.secrets && plugin.secrets.length > 0 && (
                  <ul className="text-sm" data-testid="plugin-secrets">
                    {plugin.secrets.map((s) => (
                      <li key={s.name}>
                        <span className="font-mono">{s.name}</span>: <Badge variant={s.set ? "success" : "warning"}>{s.set ? t("plugins.secretSet") : t("plugins.secretNotSet")}</Badge>
                      </li>
                    ))}
                    <li className="text-xs text-muted-foreground">
                      {t("plugins.secretsNote", { env: "\u0000" })
                        .split("\u0000")
                        .flatMap((part, i) => [part, i === 0 ? <code key="env">QUINE_DATA_DIR/.env</code> : null])}
                    </li>
                  </ul>
                )}
                {plugin.authStatus?.enabled && !plugin.authStatus.effective && lacksAdmin(plugin.authStatus) && (
                  <p className="text-sm text-amber-800" data-testid="no-admin-hint">
                    <strong>{t("plugins.noAdminTitle")}.</strong> {t("plugins.noAdminHint")}
                  </p>
                )}
                {config?.restartRequired && <p className="text-sm text-amber-800">{t("plugins.restartRequired")}</p>}
                {fields.length > 0 && config && <PluginConfigForm plugin={plugin.name} fields={fields} values={config.config} {...(plugin.authStatus ? { authStatus: plugin.authStatus } : {})} />}
                {fields.length === 0 && plugin.status === "loaded" && <p className="text-sm text-muted-foreground">{t("plugins.noSettings")}</p>}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
