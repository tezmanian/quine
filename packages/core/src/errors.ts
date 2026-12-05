/** Fehlerklassen des Kerns. Jede Klasse hat einen stabilen `code` für API und UI. */

export class FactoryError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** factory-plugin.json fehlt, ist kein JSON oder passt nicht zu `PluginManifest`. */
export class ManifestError extends FactoryError {
  readonly issues: string[];
  constructor(message: string, issues: string[] = [], options?: { cause?: unknown }) {
    super("manifest_invalid", issues.length > 0 ? `${message}: ${issues.join("; ")}` : message, options);
    this.issues = issues;
  }
}

/** Plugin-Konfiguration passt nicht zu `configSchema`. */
export class ConfigError extends FactoryError {
  readonly plugin: string;
  readonly issues: string[];
  constructor(plugin: string, issues: string[]) {
    super("config_invalid", `Konfiguration von ${plugin} ist ungültig: ${issues.join("; ")}`);
    this.plugin = plugin;
    this.issues = issues;
  }
}

/** Ein Plugin fordert etwas an, das nicht in seinem Manifest freigegeben ist. */
export class PermissionDeniedError extends FactoryError {
  readonly plugin: string;
  readonly permission: string;
  constructor(plugin: string, permission: string) {
    super("permission_denied", `${plugin} hat keine Berechtigung für ${permission}`);
    this.plugin = plugin;
    this.permission = permission;
  }
}

/** Modul nicht ladbar, kein Default-Export oder Fabrik schlägt fehl. */
export class PluginLoadError extends FactoryError {
  readonly plugin: string;
  constructor(plugin: string, message: string, options?: { cause?: unknown }) {
    super("plugin_load_failed", `${plugin}: ${message}`, options);
    this.plugin = plugin;
  }
}

/** Ein Ereignis ist im aktuellen Zustand nicht erlaubt. */
export class InvalidTransitionError extends FactoryError {
  readonly from: string;
  readonly event: string;
  constructor(from: string, event: string) {
    super("invalid_transition", `Ereignis "${event}" ist im Zustand "${from}" nicht erlaubt`);
    this.from = from;
    this.event = event;
  }
}
