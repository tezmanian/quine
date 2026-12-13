import { Suspense } from "react";
import { getT } from "@/i18n/server";
import { PluginTable } from "@/components/plugin-table";
import { listPlugins } from "@/lib/api";

export const dynamic = "force-dynamic";

/** Kompakte Liste aller Plugins; Konfiguration und Details stehen auf `/plugins/<name>`. */
export default async function PluginsPage() {
  const { t } = await getT();
  const plugins = await listPlugins();
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">{t("plugins.title")}</h1>
      <Suspense>
        <PluginTable plugins={plugins} />
      </Suspense>
    </div>
  );
}
