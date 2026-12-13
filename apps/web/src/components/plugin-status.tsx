import { Badge } from "@/components/ui/badge";
import { tOr, type TFunction } from "@/i18n/translate";
import { pluginHints } from "@/lib/plugin-list";
import type { PluginSummary } from "@/lib/types";

const STATUS: Record<string, "success" | "destructive" | "secondary"> = { loaded: "success", failed: "destructive", skipped: "secondary" };

export function PluginStatusBadge({ status, t }: { status: PluginSummary["status"]; t: TFunction }) {
  return <Badge variant={STATUS[status] ?? "secondary"}>{tOr(t, `plugins.status.${status}`, status)}</Badge>;
}

/** Hinweis-Badges: Neustart nötig, kein Admin, Ladefehler. */
export function PluginHintBadges({ plugin, t }: { plugin: PluginSummary; t: TFunction }) {
  const hints = pluginHints(plugin);
  if (hints.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap gap-1" data-testid="plugin-hints">
      {hints.includes("restart") && <Badge variant="warning" data-testid="restart-badge">{t("plugins.hint.restart")}</Badge>}
      {hints.includes("noAdmin") && <Badge variant="warning" data-testid="no-admin-badge">{t("plugins.noAdminBadge")}</Badge>}
      {hints.includes("loadError") && <Badge variant="destructive" data-testid="load-error-badge">{t("plugins.hint.loadError")}</Badge>}
    </span>
  );
}

/** Geheimnisse des Plugins: nur Name und gesetzt/nicht gesetzt, nie Werte. */
export function PluginSecretsList({ secrets, t }: { secrets: NonNullable<PluginSummary["secrets"]>; t: TFunction }) {
  return (
    <ul className="text-sm" data-testid="plugin-secrets">
      {secrets.map((s) => (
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
  );
}
