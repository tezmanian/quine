import { access, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AgentAdapter,
  AnalyzerProvider,
  AuthProvider,
  CredentialCheck,
  EventBus,
  ExtensionPoint,
  Logger,
  Notifier,
  PluginContext,
  PluginFactory,
  PluginManifest,
  SandboxProvider,
  ScmProvider,
  StorageProvider,
  TrackerProvider,
  TriggerSource,
  WorkflowStep,
} from "@quine/plugin-sdk";
import { ConfigValidator } from "./config.js";
import { FactoryError, ManifestError, PluginLoadError } from "./errors.js";
import { MANIFEST_FILE, isWildcardHost, readManifest } from "./manifest.js";
import { grantedPermissions, noSecrets, scopedSecrets, type GrantedPermissions, type SecretSource } from "./permissions.js";
import { TypedEventBus } from "./event-bus.js";

/** Welcher Typ hinter welchem Erweiterungspunkt steckt. */
export interface ExtensionPointTypes {
  agent: AgentAdapter;
  scm: ScmProvider;
  tracker: TrackerProvider;
  storage: StorageProvider;
  sandbox: SandboxProvider;
  analyzer: AnalyzerProvider;
  notifier: Notifier;
  trigger: TriggerSource;
  "workflow-step": WorkflowStep;
  auth: AuthProvider;
}

export interface DiscoveredPlugin {
  /** Absoluter Pfad des Plugin-Ordners */
  dir: string;
  manifest: PluginManifest;
}

export interface DiscoveryFailure {
  dir: string;
  error: FactoryError;
}

export interface LoadedPlugin<T = unknown> {
  dir: string;
  manifest: PluginManifest;
  /** Geprüfte Konfiguration inklusive Defaults aus `configSchema` */
  config: Record<string, unknown>;
  /** Rechte; Sandbox und Worker setzen `network`, `spawn` und `filesystem` durch. */
  permissions: GrantedPermissions;
  instance: T;
}

export type ModuleImporter = (absolutePath: string) => Promise<unknown>;

export interface PluginHostOptions {
  /** Ordner mit Plugin-Unterordnern, Standard `<cwd>/plugins` */
  pluginsDir?: string;
  /** Woher freigegebene Secrets kommen. Standard: keine Secrets. */
  secrets?: SecretSource;
  /** Bus, den Plugins im Kontext bekommen. Standard: neuer `TypedEventBus`. */
  events?: EventBus;
  /** Logger je Plugin. Standard: Konsole mit Präfix. */
  logger?: (pluginName: string) => Logger;
  /** Lädt das Modul eines Plugins. Standard: dynamisches `import()`. */
  importModule?: ModuleImporter;
  /**
   * Prüf-Schnittstelle für Passwörter (Entscheidung 0023). Wird beim Laden aufgerufen, nicht im Konstruktor,
   * weil das Storage-Plugin zuerst geladen wird. Nur Plugins mit `extensionPoint: "auth"` bekommen das Ergebnis.
   */
  credentials?: () => CredentialCheck | undefined;
}

const defaultImporter: ModuleImporter = (path) => import(pathToFileURL(path).href);

function consoleLogger(prefix: string): Logger {
  const tag = `[${prefix}]`;
  return {
    debug: (msg, data) => (data === undefined ? console.debug(tag, msg) : console.debug(tag, msg, data)),
    info: (msg, data) => (data === undefined ? console.info(tag, msg) : console.info(tag, msg, data)),
    warn: (msg, data) => (data === undefined ? console.warn(tag, msg) : console.warn(tag, msg, data)),
    error: (msg, data) => (data === undefined ? console.error(tag, msg) : console.error(tag, msg, data)),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sucht die Einstiegsdatei eines Plugins: `exports["."].import` bzw. `main`
 * aus package.json, sonst `dist/index.js`, sonst `src/index.ts`.
 */
export async function resolvePluginEntry(dir: string): Promise<string | undefined> {
  const candidates: string[] = [];
  const pkgPath = join(dir, "package.json");
  if (await exists(pkgPath)) {
    try {
      const pkg: unknown = JSON.parse(await readFile(pkgPath, "utf8"));
      if (typeof pkg === "object" && pkg !== null) {
        const p = pkg as { exports?: unknown; main?: unknown };
        const dot =
          typeof p.exports === "object" && p.exports !== null ? (p.exports as Record<string, unknown>)["."] : p.exports;
        if (typeof dot === "string") candidates.push(dot);
        else if (typeof dot === "object" && dot !== null) {
          const d = dot as Record<string, unknown>;
          if (typeof d["import"] === "string") candidates.push(d["import"]);
          if (typeof d["default"] === "string") candidates.push(d["default"]);
        }
        if (typeof p.main === "string") candidates.push(p.main);
      }
    } catch {
      // Defektes package.json: auf die Standardpfade zurückfallen.
    }
  }
  candidates.push("dist/index.js", "src/index.ts");
  for (const c of candidates) {
    const full = resolve(dir, c);
    if (await exists(full)) return full;
  }
  return undefined;
}

/**
 * Plugin-Host: findet Plugins über `quine-plugin.json`, prüft Manifest und
 * Konfiguration, setzt Secret-Rechte durch und registriert die Instanzen je
 * Erweiterungspunkt.
 */
export class PluginHost {
  readonly pluginsDir: string;
  readonly events: EventBus;
  private readonly secretSource: SecretSource;
  private readonly makeLogger: (pluginName: string) => Logger;
  private readonly importModule: ModuleImporter;
  private readonly credentials: (() => CredentialCheck | undefined) | undefined;
  private readonly validator = new ConfigValidator();
  private readonly byName = new Map<string, LoadedPlugin>();

  constructor(options: PluginHostOptions = {}) {
    this.pluginsDir = resolve(options.pluginsDir ?? join(process.cwd(), "plugins"));
    this.events = options.events ?? new TypedEventBus();
    this.secretSource = options.secrets ?? noSecrets;
    this.makeLogger = options.logger ?? consoleLogger;
    this.importModule = options.importModule ?? defaultImporter;
    this.credentials = options.credentials;
  }

  /**
   * Findet alle Unterordner von `pluginsDir` mit `quine-plugin.json`.
   * Ungültige Manifeste und doppelte Namen landen in `failures`, der Rest wird trotzdem gefunden.
   */
  async discover(): Promise<{ plugins: DiscoveredPlugin[]; failures: DiscoveryFailure[] }> {
    const plugins: DiscoveredPlugin[] = [];
    const failures: DiscoveryFailure[] = [];
    let entries;
    try {
      entries = await readdir(this.pluginsDir, { withFileTypes: true });
    } catch {
      return { plugins, failures };
    }
    const seen = new Map<string, string>();
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const dir = join(this.pluginsDir, entry.name);
      const manifestPath = join(dir, MANIFEST_FILE);
      if (!(await exists(manifestPath))) continue;
      try {
        const manifest = await readManifest(manifestPath);
        this.validator.compile(manifest); // configSchema muss gültiges JSON Schema sein
        const other = seen.get(manifest.name);
        if (other !== undefined) {
          throw new ManifestError(`Plugin-Name ${manifest.name} ist doppelt (auch in ${other})`);
        }
        seen.set(manifest.name, dir);
        plugins.push({ dir, manifest });
      } catch (error) {
        failures.push({ dir, error: toFactoryError(entry.name, error) });
      }
    }
    return { plugins, failures };
  }

  /** Prüft die Konfiguration, lädt den Default-Export und registriert die Instanz. */
  async load(plugin: DiscoveredPlugin, config: unknown = {}): Promise<LoadedPlugin> {
    const { manifest, dir } = plugin;
    if (this.byName.has(manifest.name)) {
      throw new PluginLoadError(manifest.name, "ist bereits geladen");
    }
    const validConfig = this.validator.validate(manifest, config);
    const permissions = grantedPermissions(manifest);
    const log = this.makeLogger(manifest.name);
    for (const host of permissions.network.filter(isWildcardHost)) {
      log.warn("Plugin fordert Netzwerkzugriff per Wildcard an", { network: host });
    }

    const entry = await resolvePluginEntry(dir);
    if (entry === undefined) {
      throw new PluginLoadError(manifest.name, `keine Einstiegsdatei in ${dir} gefunden`);
    }
    let mod: unknown;
    try {
      mod = await this.importModule(entry);
    } catch (cause) {
      throw new PluginLoadError(manifest.name, `Modul ${entry} kann nicht geladen werden`, { cause });
    }
    const factory = (mod as { default?: unknown } | null)?.default;
    if (typeof factory !== "function") {
      throw new PluginLoadError(manifest.name, "Default-Export ist keine PluginFactory");
    }

    const ctx: PluginContext = {
      config: validConfig,
      secrets: scopedSecrets(manifest.name, permissions, this.secretSource, (name) =>
        log.warn("Zugriff auf nicht freigegebenes Secret verweigert", { secret: name }),
      ),
      log,
      events: this.events,
    };
    if (manifest.extensionPoint === "auth" && this.credentials !== undefined) {
      const credentials = this.credentials();
      if (credentials !== undefined) ctx.credentials = credentials;
    }

    let instance: unknown;
    try {
      instance = await (factory as PluginFactory<unknown>)(ctx);
    } catch (cause) {
      throw new PluginLoadError(manifest.name, "PluginFactory ist fehlgeschlagen", { cause });
    }
    if (typeof instance !== "object" || instance === null) {
      throw new PluginLoadError(manifest.name, "PluginFactory hat kein Objekt geliefert");
    }

    const loaded: LoadedPlugin = { dir, manifest, config: validConfig, permissions, instance };
    this.byName.set(manifest.name, loaded);
    return loaded;
  }

  /**
   * Findet und lädt alle Plugins. `configs` ordnet Plugin-Namen ihre Konfiguration zu.
   * Fehler einzelner Plugins brechen das Laden der anderen nicht ab.
   */
  async loadAll(
    configs: Readonly<Record<string, unknown>> = {},
  ): Promise<{ loaded: LoadedPlugin[]; failures: DiscoveryFailure[] }> {
    const { plugins, failures } = await this.discover();
    const loaded: LoadedPlugin[] = [];
    for (const plugin of plugins) {
      try {
        loaded.push(await this.load(plugin, configs[plugin.manifest.name] ?? {}));
      } catch (error) {
        failures.push({ dir: plugin.dir, error: toFactoryError(plugin.manifest.name, error) });
      }
    }
    return { loaded, failures };
  }

  /** Alle geladenen Plugins eines Erweiterungspunkts. */
  list<E extends ExtensionPoint>(extensionPoint: E): LoadedPlugin<ExtensionPointTypes[E]>[] {
    // Die Form der Instanz prüft der Kern nicht; der Erweiterungspunkt aus dem Manifest gilt.
    return [...this.byName.values()].filter((p) => p.manifest.extensionPoint === extensionPoint) as LoadedPlugin<
      ExtensionPointTypes[E]
    >[];
  }

  /** Ein geladenes Plugin über seinen Namen. */
  get(name: string): LoadedPlugin | undefined {
    return this.byName.get(name);
  }

  /** Rechte eines geladenen Plugins für Sandbox und Worker. */
  permissionsOf(name: string): GrantedPermissions | undefined {
    return this.byName.get(name)?.permissions;
  }
}

function toFactoryError(plugin: string, error: unknown): FactoryError {
  if (error instanceof FactoryError) return error;
  return new PluginLoadError(plugin, error instanceof Error ? error.message : String(error), { cause: error });
}
