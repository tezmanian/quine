"use client";

import { useActionState } from "react";
import { checkPluginAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import { CONNECTION_TEST_PLUGINS } from "@/lib/types";

const PART_VARIANT = { ok: "success", failed: "destructive", unknown: "secondary", skipped: "secondary" } as const;

/**
 * Verbindungstest eines Plugins für Gitea oder GitLab (Entscheidung 0041, Baustein E). Nur mit dem Recht `configurePlugins` und nur für
 * Plugins, für die der Server einen Test kennt. Es geht nur der Plugin-Name an den Server; angezeigt werden feste Texte aus den
 * Sprachdateien nach Code, dazu Version und Benutzer der Instanz als reiner Text (React maskiert ihn, nie HTML).
 */
export function PluginConnectionCheck({ plugin, configured }: { plugin: string; configured: boolean }) {
  const t = useT();
  const allowed = useCan("configurePlugins");
  const [state, run, pending] = useActionState(checkPluginAction, undefined);
  if (!allowed || !CONNECTION_TEST_PLUGINS.includes(plugin)) return null;
  const result = state?.pluginCheck;
  return (
    <section className="space-y-3" data-testid="plugin-check">
      <h2 className="text-lg font-semibold">{t("plugins.check.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("plugins.check.intro")}</p>
      {!configured && (
        <Alert variant="warning" data-testid="plugin-check-not-configured">
          {t("plugins.check.notConfigured")}
        </Alert>
      )}
      <p className="text-xs text-muted-foreground" data-testid="plugin-check-rights">
        {t("plugins.check.rights")}
      </p>
      <Alert variant="warning" data-testid="plugin-check-ci-warning">
        {t("plugins.check.ciWarning")}
      </Alert>
      <form action={run}>
        <input type="hidden" name="plugin" value={plugin} />
        <Button type="submit" size="sm" variant="outline" disabled={pending} data-testid="plugin-check-run">
          {pending ? t("plugins.check.running") : t("plugins.check.button")}
        </Button>
      </form>
      {state?.error && (
        <Alert variant="destructive" data-testid="plugin-check-error">
          {state.error}
        </Alert>
      )}
      {result && (
        <div className="space-y-2" data-testid="plugin-check-result" data-ok={result.ok} data-code={result.code}>
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant={result.ok ? "success" : "destructive"}>{result.ok ? t("plugins.check.result.ok") : t("plugins.check.result.failed")}</Badge>
            <span data-testid="plugin-check-code">{t(`plugins.check.code.${result.code}`)}</span>
          </p>
          <ul className="space-y-1 text-sm">
            {result.checks.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-2" data-testid={`plugin-check-part-${c.id}`} data-status={c.status}>
                <span className="w-32">{t(`plugins.check.part.${c.id}`)}</span>
                <Badge variant={PART_VARIANT[c.status]}>{t(`plugins.check.status.${c.status}`)}</Badge>
              </li>
            ))}
          </ul>
          {(result.version !== undefined || result.user !== undefined) && (
            <p className="text-sm text-muted-foreground" data-testid="plugin-check-instance">
              {result.version !== undefined && <span>{t("plugins.check.version", { version: result.version })}</span>}
              {result.version !== undefined && result.user !== undefined && " · "}
              {result.user !== undefined && <span>{t("plugins.check.user", { user: result.user })}</span>}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
