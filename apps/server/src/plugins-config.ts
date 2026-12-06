import { readFileSync, renameSync, writeFileSync } from "node:fs";

export type PluginConfigs = Record<string, Record<string, unknown>>;

/**
 * `<dataDir>/plugins.json`: Konfiguration je Plugin-Name, ohne Secrets
 * (Secrets kommen aus der Umgebung). Der Server liest die Datei beim Start und
 * schreibt sie nur über die API.
 */
export class PluginsConfigStore {
  private configs: PluginConfigs;

  constructor(private readonly path: string) {
    this.configs = this.read();
  }

  all(): PluginConfigs {
    return structuredClone(this.configs);
  }

  get(name: string): Record<string, unknown> | undefined {
    const value = this.configs[name];
    return value === undefined ? undefined : structuredClone(value);
  }

  /** Setzt die Konfiguration eines Plugins und schreibt die Datei atomar (Temp-Datei, dann umbenennen). */
  set(name: string, config: Record<string, unknown>): void {
    const next = { ...this.configs, [name]: structuredClone(config) };
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(tmp, this.path);
    this.configs = next;
  }

  private read(): PluginConfigs {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (cause) {
      throw new Error(`${this.path} ist kein gültiges JSON`, { cause });
    }
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      throw new Error(`${this.path}: erwartet ein Objekt { "<plugin-name>": { … } }`);
    }
    const result: PluginConfigs = {};
    for (const [name, value] of Object.entries(json)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`${this.path}: Konfiguration von ${name} muss ein Objekt sein`);
      }
      result[name] = value as Record<string, unknown>;
    }
    return result;
  }
}
