import type { Logger } from "@quine/plugin-sdk";
import { REGISTRY, type SettingDef, type SettingsService } from "./settings.js";

/** Name des OIDC-Plugins (Entscheidung 0044) */
export const OIDC_PLUGIN = "@quine/plugin-auth-oidc";

/** Einstellung (Register) → Schlüssel der Plugin-Konfiguration */
const OIDC_KEYS: readonly (readonly [string, string])[] = [
  ["auth.oidc.groupsClaim", "groupsClaim"],
  ["auth.oidc.groupsScope", "groupsScope"],
  ["auth.oidc.issuer", "issuer"],
  ["auth.oidc.usernameClaim", "usernameClaim"],
];

/**
 * Speist die Einstellungen `auth.oidc.*` in die Konfiguration des Plugins `auth-oidc` ein (Entscheidung 0044, Baustein B).
 * Die Einstellungen werden vor dem Laden der Plugins gelesen und gelten bis zum nächsten Start. Ein in der UI gesetzter Wert
 * geht dem gleichen Schlüssel in plugins.json vor (Warnung bei Abweichung, ohne die Werte zu nennen, wenn sie Secrets sein könnten:
 * es sind nur Adressen und Claim-Namen); ohne UI-Wert gilt plugins.json, sonst der Standard des Plugins. Ein leerer Issuer
 * überschreibt nie: leer heißt „nicht eingerichtet“.
 */
export function withOidcSettings(
  base: Record<string, unknown>,
  settings: Pick<SettingsService, "resolve">,
  log: Logger,
  registry: readonly SettingDef[] = REGISTRY,
): Record<string, unknown> {
  const out = { ...base };
  for (const [settingKey, configKey] of OIDC_KEYS) {
    const def = registry.find((d) => d.key === settingKey);
    if (def?.type !== "string") continue;
    const resolved = settings.resolve(def);
    if (resolved.source !== "global" || resolved.value === "") continue;
    if (out[configKey] !== undefined && out[configKey] !== resolved.value) {
      log.warn(`${settingKey} (Einstellung) geht ${configKey} in plugins.json vor`, { plugin: OIDC_PLUGIN, schluessel: configKey });
    }
    out[configKey] = resolved.value;
  }
  return out;
}
