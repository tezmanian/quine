"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCan } from "@/components/current-user";
import { PluginHintBadges, PluginStatusBadge } from "@/components/plugin-status";
import { Input, NativeSelect } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useT } from "@/i18n/provider";
import { PLUGIN_SORTS, filterAndSortPlugins, parsePluginParams, pluginHref, pluginParamsQuery, type PluginListParams } from "@/lib/plugin-list";
import type { PluginSummary } from "@/lib/types";

/** Kompakte Plugin-Liste mit Suche, Filtern und Sortierung; der Zustand steht in der URL. */
export function PluginTable({ plugins }: { plugins: PluginSummary[] }) {
  const t = useT();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const canEdit = useCan("configurePlugins");
  const params = parsePluginParams(search);
  const points = [...new Set(plugins.flatMap((p) => (p.extensionPoint ? [p.extensionPoint] : [])))].sort();
  const rows = filterAndSortPlugins(plugins, params);
  const update = (patch: Partial<PluginListParams>): void => router.replace(`${pathname}${pluginParamsQuery({ ...params, ...patch })}`);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3" role="search" aria-label={t("plugins.filter.aria")} data-testid="plugin-filters">
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          {t("plugins.filter.search")}
          <Input type="search" value={params.q} onChange={(e) => update({ q: e.target.value })} placeholder={t("plugins.filter.searchPlaceholder")} className="w-56" data-testid="plugin-q" />
        </label>
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          {t("plugins.col.point")}
          <NativeSelect value={params.point} onChange={(e) => update({ point: e.target.value })} className="w-40" data-testid="plugin-point">
            <option value="">{t("plugins.filter.all")}</option>
            {points.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          {t("plugins.col.status")}
          <NativeSelect value={params.status} onChange={(e) => update({ status: e.target.value })} className="w-40" data-testid="plugin-status">
            <option value="">{t("plugins.filter.all")}</option>
            {(["loaded", "failed", "skipped"] as const).map((s) => (
              <option key={s} value={s}>
                {t(`plugins.status.${s}`)}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          {t("plugins.sort.label")}
          <NativeSelect value={params.sort} onChange={(e) => update({ sort: e.target.value as PluginListParams["sort"] })} className="w-40" data-testid="plugin-sort">
            {PLUGIN_SORTS.map((s) => (
              <option key={s} value={s}>
                {t(`plugins.sort.${s}`)}
              </option>
            ))}
          </NativeSelect>
        </label>
        <button type="button" className="h-10 text-sm underline" onClick={() => update({ dir: params.dir === "asc" ? "desc" : "asc" })} data-testid="plugin-dir">
          {params.dir === "asc" ? t("plugins.sort.asc") : t("plugins.sort.desc")}
        </button>
      </div>
      <table className="w-full text-left text-sm" data-testid="plugin-list">
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            <th className="py-2 pr-3">{t("plugins.col.name")}</th>
            <th className="pr-3">{t("plugins.col.point")}</th>
            <th className="pr-3">{t("plugins.col.version")}</th>
            <th className="pr-3">{t("plugins.col.status")}</th>
            <th className="pr-3">{t("plugins.col.enabled")}</th>
            <th className="pr-3">{t("plugins.col.secrets")}</th>
            <th className="pr-3">{t("plugins.col.hints")}</th>
            <th>
              <span className="sr-only">{t("plugins.col.action")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.name} className="border-b align-top" data-testid="plugin-row" data-plugin={p.name}>
              <td className="py-2 pr-3">
                <div className="font-medium">{p.displayName ?? p.name}</div>
                <div className="font-mono text-xs text-muted-foreground">{p.name}</div>
              </td>
              <td className="pr-3">{p.extensionPoint ?? "–"}</td>
              <td className="pr-3">{p.version ?? "–"}</td>
              <td className="pr-3">
                <PluginStatusBadge status={p.status} t={t} />
              </td>
              <td className="pr-3" data-testid="plugin-enabled">
                {p.enabled === undefined ? "–" : p.enabled ? t("plugins.yes") : t("plugins.no")}
              </td>
              <td className="pr-3" data-testid="plugin-secrets-cell">
                {p.secrets === undefined || p.secrets.length === 0 ? (
                  "–"
                ) : (p.secretsMissing ?? p.secrets.filter((s) => !s.set).length) === 0 ? (
                  <Badge variant="success">{t("plugins.secretsAllSet")}</Badge>
                ) : (
                  <Badge variant="warning">{t("plugins.secretsMissing", { n: p.secretsMissing ?? p.secrets.filter((s) => !s.set).length })}</Badge>
                )}
              </td>
              <td className="pr-3">
                <PluginHintBadges plugin={p} t={t} />
              </td>
              <td className="py-2 text-right">
                <Link href={pluginHref(p.name)} className="underline" data-testid="plugin-action">
                  {canEdit ? t("plugins.edit") : t("plugins.view")}
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">{t("plugins.empty")}</p>}
    </div>
  );
}
