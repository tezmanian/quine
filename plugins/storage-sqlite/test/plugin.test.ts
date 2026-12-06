import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Logger, StorageProvider } from "@factory/plugin-sdk";
import { ConfigError, ConfigValidator, PluginHost, parseManifest } from "@factory/core";
import { DEFAULT_PATH, type SqliteStorage } from "../src/index.js";
import { project, tempDir } from "./helpers.js";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "factory-plugin.json"), "utf8")));

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Host über dem echten plugins/-Ordner des Repos (der Host sucht dort wie im Betrieb). */
function realHost(): PluginHost {
  return new PluginHost({ pluginsDir: resolve(pluginDir, ".."), logger: () => quiet });
}

async function discoverOurs(host: PluginHost) {
  const { plugins } = await host.discover();
  const ours = plugins.find((p) => p.manifest.name === "@factory/plugin-storage-sqlite");
  if (!ours) throw new Error("storage-sqlite wurde vom Plugin-Host nicht gefunden");
  return ours;
}

describe("factory-plugin.json", () => {
  it("ist ein gültiges Manifest für den Erweiterungspunkt storage mit Rechten nur auf den Datenordner", () => {
    expect(manifest).toMatchObject({
      name: "@factory/plugin-storage-sqlite",
      extensionPoint: "storage",
      permissions: { filesystem: "data-dir" },
    });
    expect(manifest.permissions.secrets).toBeUndefined();
    expect(manifest.permissions.network).toBeUndefined();
    expect(manifest.permissions.spawn).toBeUndefined();
  });

  it("Konfiguration: path hat den Standard data/factory.db, Unbekanntes und Falsches wird abgelehnt", () => {
    const validator = new ConfigValidator();
    expect(validator.validate(manifest, {})).toEqual({ path: "data/factory.db" });
    expect(DEFAULT_PATH).toBe("data/factory.db");
    expect(validator.validate(manifest, { path: "/var/lib/factory/x.db" })).toEqual({ path: "/var/lib/factory/x.db" });
    expect(() => validator.validate(manifest, { path: "" })).toThrow(ConfigError);
    expect(() => validator.validate(manifest, { path: 5 })).toThrow(ConfigError);
    expect(() => validator.validate(manifest, { pfad: "x" })).toThrow(ConfigError);
  });
});

describe("Laden über den Plugin-Host", () => {
  it("wird gefunden, geladen, als storage registriert und ist als StorageProvider benutzbar", async () => {
    const host = realHost();
    const dbPath = join(tempDir(), "daten", "factory.db");
    const { failures } = await host.discover();
    expect(failures).toEqual([]);

    const loaded = await host.load(await discoverOurs(host), { path: dbPath });
    expect(loaded.config).toEqual({ path: dbPath });
    const storage = host.list("storage")[0]?.instance as SqliteStorage & StorageProvider;
    try {
      expect(storage.id).toBe("sqlite");
      expect(existsSync(dirname(dbPath))).toBe(true);
      await storage.migrate();
      await storage.projects.insert(project());
      expect(await storage.projects.get(project().id)).toEqual(project());
      const job = await storage.jobs.enqueue("plan", { x: 1 });
      expect((await storage.jobs.claim(["plan"], 1_000))?.id).toBe(job.id);
    } finally {
      storage.close();
    }
  });

  it("ohne Konfiguration landet die Datenbank unter data/factory.db relativ zum Arbeitsordner", async () => {
    const host = realHost();
    const cwd = process.cwd();
    const work = tempDir();
    process.chdir(work);
    try {
      await host.load(await discoverOurs(host), {});
      const storage = host.list("storage")[0]!.instance as SqliteStorage;
      try {
        await storage.migrate();
        expect(existsSync(join(work, "data", "factory.db"))).toBe(true);
      } finally {
        storage.close();
      }
    } finally {
      process.chdir(cwd);
    }
  });
});
