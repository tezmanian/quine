import type { PluginHost, GrantedPermissions } from "@quine/core";
import { ConfigValidator } from "@quine/core";
import type { PluginManifest } from "@quine/plugin-sdk";
import type { PluginCapabilities } from "./agents.js";
import { ApiError } from "./errors.js";
import { checkPluginConnection, isSupportedCheckPlugin, type PluginCheckDeps, type PluginCheckResult } from "./plugin-check.js";
import type { PluginsConfigStore } from "./plugins-config.js";

export interface PluginEntry {
  /** Ordnername, falls das Manifest ungültig ist */
  dir: string;
  manifest?: PluginManifest;
  status: "loaded" | "failed" | "skipped";
  error?: { code: string; message: string };
}

export interface PluginSummary {
  name: string;
  version?: string;
  extensionPoint?: string;
  displayName?: string;
  status: PluginEntry["status"];
  error?: { code: string; message: string };
  /** Namen der Rechte, nie Werte: Secrets stehen nicht in der API. */
  permissions?: GrantedPermissions;
  /** JSON-Schema der Konfiguration (für das Formular der Web-UI) */
  configSchema?: Record<string, unknown>;
  /** Fähigkeiten eines Agent-Plugins (Entscheidung 0036, Abschnitt 8); fehlt = nicht angegeben */
  capabilities?: PluginCapabilities;
  /** Secrets, die das Plugin lesen darf, und ob sie gesetzt sind: nur Name und `set`, nie der Wert */
  secrets?: { name: string; set: boolean }[];
  /** Nur bei auth-Plugins: eingeschaltet, wirksam, gibt es einen Admin (Aussperr-Schutz) */
  authStatus?: AuthStatus;
  /** Eingeschaltet laut `plugins.json`; nur, wenn das Schema ein Feld `enabled` kennt (sonst fehlt es: keine Aussage) */
  enabled?: boolean;
  /** Die gespeicherte Konfiguration weicht von der aktiven ab: gilt erst nach einem Neustart */
  restartRequired?: boolean;
  /** Anzahl der Secrets, die das Plugin lesen darf und die nicht gesetzt sind (nur Zahl, nie Werte) */
  secretsMissing?: number;
}

/** Zustand der auth-Plugins (Aussperr-Schutz); `hasAdmin` wird nach dem Anlegen des ersten Admins nachgeführt. */
export interface AuthSetup {
  /** auth-Plugins, die eingeschaltet sind, aber mangels Admin nicht wirksam wurden */
  pending: string[];
  /** auth-Plugins, die wirksam sind */
  effective: string[];
  hasAdmin: boolean;
  bootstrapAdmin: boolean;
}

export interface AuthStatus {
  enabled: boolean;
  effective: boolean;
  hasAdmin: boolean;
  bootstrapAdmin: boolean;
}

export interface PluginConfigView {
  name: string;
  /** Eingestellte Werte (ohne vom Server verwaltete Schlüssel), Defaults aus `configSchema` eingesetzt */
  config: Record<string, unknown>;
  /** Was das geladene Plugin gerade benutzt; `null`, wenn es nicht geladen ist */
  active: Record<string, unknown> | null;
  /** Die Einstellung weicht von der aktiven ab: gilt erst nach einem Neustart */
  restartRequired: boolean;
}

/** Schlüssel, die der Server selbst bestimmt und die sich nicht über die API setzen lassen. */
const SERVER_MANAGED: Record<string, readonly string[]> = {
  "@quine/plugin-storage-sqlite": ["path"],
};

/** Liste der Plugins und ihre Konfiguration (`plugins.json`). Neue Werte gelten ab dem nächsten Start. */
export class PluginAdmin {
  private readonly validator = new ConfigValidator();

  constructor(
    private readonly entries: PluginEntry[],
    private readonly store: PluginsConfigStore,
    private readonly host: PluginHost,
    private readonly isSecretSet: (name: string) => boolean = () => false,
    private readonly authSetup?: AuthSetup,
    private readonly connectionTest?: { deps: PluginCheckDeps; enabled: () => boolean },
  ) {}

  /**
   * Verbindungstest (Entscheidung 0041, Baustein E): nur der Name des Plugins kommt von außen; `baseUrl` und `caFile` stammen aus der
   * gespeicherten Konfiguration, das Token aus dem Secret des Plugins. 404 bei unbekanntem, 400 bei nicht unterstütztem Plugin.
   */
  async checkPlugin(name: string): Promise<PluginCheckResult> {
    const manifest = this.manifest(name);
    if (!isSupportedCheckPlugin(name) || !this.connectionTest) throw new ApiError(400, "unsupported_plugin", `Für ${name} gibt es keinen Verbindungstest`);
    return checkPluginConnection(this.connectionTest.deps, {
      name,
      config: this.store.get(name) ?? {},
      secretNames: manifest.permissions.secrets ?? [],
      enabled: this.connectionTest.enabled(),
    });
  }

  /** Nur lesend (Export, Entscheidung 0024): der Inhalt von `plugins.json` (Konfiguration je Plugin, ohne Secrets). */
  exportConfigs(): Record<string, Record<string, unknown>> {
    return this.store.all();
  }

  /**
   * Schreibend (Import, Entscheidung 0024): übernimmt die Konfiguration je Plugin aus der Datei (ersetzt die des Plugins, andere
   * Plugins bleiben). Vom Server verwaltete Schlüssel entfallen; bei geladenen Plugins muss die Konfiguration zum Schema passen,
   * sonst wird das Plugin übersprungen (mit Grund). Nicht geladene Plugins werden ungeprüft übernommen (sie werden beim Laden geprüft).
   */
  importConfigs(configs: Record<string, Record<string, unknown>>): { applied: string[]; skipped: { name: string; reason: string }[] } {
    const applied: string[] = [];
    const skipped: { name: string; reason: string }[] = [];
    for (const [name, raw] of Object.entries(configs)) {
      const config = this.withoutManaged(name, raw);
      const manifest = this.entries.find((e) => e.manifest?.name === name)?.manifest;
      try {
        if (manifest) this.validator.validate(manifest, config);
        this.store.set(name, config);
        applied.push(name);
      } catch (error) {
        skipped.push({ name, reason: error instanceof Error ? (error.message.split("\n")[0] ?? "ungültig") : "ungültig" });
      }
    }
    return { applied, skipped };
  }

  /** Fähigkeiten des Agent-Plugins mit dieser Kennung (`claude-code` = `@quine/plugin-agent-claude-code`); `undefined` = unbekannt oder nicht angegeben */
  capabilitiesOf(agentPlugin: string): PluginCapabilities | undefined {
    return this.list().find((p) => p.extensionPoint === "agent" && (p.name === agentPlugin || p.name.endsWith(`plugin-agent-${agentPlugin}`)))?.capabilities;
  }

  list(): PluginSummary[] {
    return this.entries.map((entry) => {
      const base: PluginSummary = { name: entry.manifest?.name ?? entry.dir, status: entry.status };
      if (entry.error) base.error = entry.error;
      const m = entry.manifest;
      if (m) {
        base.version = m.version;
        base.extensionPoint = m.extensionPoint;
        base.displayName = m.displayName;
        const permissions = this.host.permissionsOf(m.name);
        if (permissions) base.permissions = permissions;
        const caps = (m as PluginManifest & { capabilities?: PluginCapabilities }).capabilities;
        if (caps !== undefined) base.capabilities = caps;
        if (m.configSchema !== undefined) base.configSchema = m.configSchema as Record<string, unknown>;
        const wanted = m.permissions.secrets ?? [];
        if (wanted.length > 0) {
          base.secrets = wanted.map((name) => ({ name, set: this.isSecretSet(name) }));
          base.secretsMissing = base.secrets.filter((s) => !s.set).length;
        }
        if (entry.status !== "failed") {
          try {
            const view = this.getConfig(m.name);
            base.restartRequired = view.restartRequired;
            const props = (m.configSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
            if (props && "enabled" in props) base.enabled = view.config["enabled"] === true;
          } catch {
            // Konfiguration nicht lesbar: keine Aussage
          }
        }
        if (m.extensionPoint === "auth" && this.authSetup) {
          const local = m.name === "@quine/plugin-auth-local";
          const enabled = local ? this.store.get(m.name)?.["enabled"] === true : wanted.every((name) => this.isSecretSet(name));
          base.authStatus = {
            enabled,
            effective: this.authSetup.effective.includes(m.name),
            hasAdmin: this.authSetup.hasAdmin,
            bootstrapAdmin: this.authSetup.bootstrapAdmin,
          };
        }
      }
      return base;
    });
  }

  getConfig(name: string): PluginConfigView {
    const manifest = this.manifest(name);
    const stored = this.withoutManaged(name, this.store.get(name) ?? {});
    let config = stored;
    try {
      config = this.withoutManaged(name, this.validator.validate(manifest, stored));
    } catch {
      // Gespeicherte Werte passen nicht (mehr) zum Schema: wie gespeichert anzeigen.
    }
    const active = this.host.get(name)?.config ?? null;
    const restartRequired = active !== null && stableJson(this.withoutManaged(name, active)) !== stableJson(config);
    return { name, config, active, restartRequired };
  }

  setConfig(name: string, body: Record<string, unknown>): PluginConfigView {
    const manifest = this.manifest(name);
    const managed = (SERVER_MANAGED[name] ?? []).filter((key) => key in body);
    if (managed.length > 0) {
      throw new ApiError(400, "managed_by_server", `${managed.join(", ")} wird vom Server bestimmt und lässt sich nicht setzen`);
    }
    this.validator.validate(manifest, body); // wirft ConfigError (HTTP 400)
    this.store.set(name, body);
    return this.getConfig(name);
  }

  private manifest(name: string): PluginManifest {
    const manifest = this.entries.find((e) => e.manifest?.name === name)?.manifest;
    if (!manifest) throw new ApiError(404, "not_found", `Plugin ${name} nicht gefunden`);
    return manifest;
  }

  private withoutManaged(name: string, config: Record<string, unknown>): Record<string, unknown> {
    const managed = SERVER_MANAGED[name];
    if (!managed) return config;
    return Object.fromEntries(Object.entries(config).filter(([key]) => !managed.includes(key)));
  }
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

