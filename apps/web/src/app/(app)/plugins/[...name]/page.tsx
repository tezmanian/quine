import Link from "next/link";
import { notFound } from "next/navigation";
import { getT } from "@/i18n/server";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PluginConnectionCheck } from "@/components/plugin-connection-check";
import { PluginConfigForm } from "@/components/plugin-config-form";
import { PluginHintBadges, PluginSecretsList, PluginStatusBadge } from "@/components/plugin-status";
import { fieldsFromSchema } from "@/lib/config-form";
import { getPluginConfig, getPluginHistory, listPlugins } from "@/lib/api";
import { lacksAdmin } from "@/lib/types";

export const dynamic = "force-dynamic";

/** Bearbeiten-Ansicht eines Plugins. Der Name enthält „/“ (`@scope/name`), deshalb eine Catch-all-Route. */
export default async function PluginPage({ params }: { params: Promise<{ name: string[] }> }) {
  const { name: segments } = await params;
  const name = segments.map((s) => decodeURIComponent(s)).join("/");
  const { t, format } = await getT();
  const plugin = (await listPlugins()).find((p) => p.name === name);
  if (!plugin) notFound();
  const fields = fieldsFromSchema(plugin.configSchema);
  const config = plugin.status !== "failed" && plugin.configSchema !== undefined ? await getPluginConfig(name) : undefined;
  const history = await getPluginHistory(name);
  const noAdmin = plugin.authStatus?.enabled && !plugin.authStatus.effective && lacksAdmin(plugin.authStatus);
  const network = plugin.permissions?.network ?? [];

  return (
    <div className="space-y-6">
      <p className="text-sm">
        <Link href="/plugins" className="underline" data-testid="plugins-back">
          {t("plugins.back")}
        </Link>
      </p>
      <h1 className="text-2xl font-semibold">{plugin.displayName ?? plugin.name}</h1>
      <Card data-testid="plugin-head">
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            <PluginStatusBadge status={plugin.status} t={t} />
            <PluginHintBadges plugin={plugin} t={t} />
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
          {plugin.enabled !== undefined && (
            <p className="text-sm">
              <span className="text-muted-foreground">{t("plugins.col.enabled")}:</span> <Badge variant={plugin.enabled ? "success" : "secondary"}>{plugin.enabled ? t("plugins.yes") : t("plugins.no")}</Badge>
            </p>
          )}
          {network.length > 0 && (
            <p className="text-sm" data-testid="plugin-network">
              <span className="text-muted-foreground">{t("plugins.network")}</span> {network.join(", ")}
            </p>
          )}
          {plugin.secrets && plugin.secrets.length > 0 && <PluginSecretsList secrets={plugin.secrets} t={t} />}
          {noAdmin && (
            <p className="text-sm text-amber-800" data-testid="no-admin-hint">
              <strong>{t("plugins.noAdminTitle")}.</strong> {t("plugins.noAdminHint")}
            </p>
          )}
          {config?.restartRequired && (
            <p className="text-sm text-amber-800" data-testid="restart-hint">
              {t("plugins.restartRequired")}
            </p>
          )}
        </CardContent>
      </Card>
      {fields.length > 0 && config && (
        <Card>
          <CardHeader>
            <CardTitle>{t("plugins.settingsTitle")}</CardTitle>
          </CardHeader>
          <CardContent>
            <PluginConfigForm plugin={plugin.name} fields={fields} values={config.config} {...(plugin.authStatus ? { authStatus: plugin.authStatus } : {})} />
          </CardContent>
        </Card>
      )}
      {plugin.status === "loaded" && (
        <PluginConnectionCheck
          plugin={plugin.name}
          configured={typeof config?.config["baseUrl"] === "string" && config.config["baseUrl"] !== "" && (plugin.secretsMissing ?? 0) === 0}
        />
      )}
      {fields.length === 0 && plugin.status === "loaded" && <p className="text-sm text-muted-foreground">{t("plugins.noSettings")}</p>}
      {history !== null && (
        <Card data-testid="plugin-history">
          <CardHeader>
            <CardTitle>{t("plugins.history.title")}</CardTitle>
          </CardHeader>
          <CardContent>
            {history.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("plugins.history.empty")}</p>
            ) : (
              <ul className="space-y-1 text-sm">
                {history.map((e) => (
                  <li key={e.id} data-testid="plugin-history-entry">
                    <time dateTime={e.at}>{format.dateTime(e.at)}</time> · {e.actor.name} · {t(`plugins.history.action.${e.action === "plugin.first-admin" ? "firstAdmin" : "configure"}`)}
                    {e.result !== "ok" && <> ({e.result})</>}
                    {e.detail ? <span className="text-muted-foreground"> – {e.detail}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
