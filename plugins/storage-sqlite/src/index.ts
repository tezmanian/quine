import type { PluginFactory } from "@quine/plugin-sdk";
import { DEFAULT_PATH, createSqliteStorage, type SqliteStorage } from "./storage.js";

export { createSqliteStorage, DEFAULT_PATH, MIGRATIONS_FOLDER, type SqliteStorage, type SqliteStorageOptions } from "./storage.js";
export { LockLostError, NotFoundError } from "./repo.js";
export * as schema from "./schema.js";

/** Konfiguration laut `configSchema` in quine-plugin.json */
export interface SqliteStorageConfig {
  path?: string;
}

/**
 * Plugin-Fabrik. Öffnet die Datenbank, führt aber keine Migration aus:
 * der Server ruft `migrate()` beim Start auf.
 */
const factory: PluginFactory<SqliteStorage> = (ctx) => {
  const config = ctx.config as SqliteStorageConfig;
  const path = config.path ?? DEFAULT_PATH;
  ctx.log.info("SQLite-Speicher wird geöffnet", { path });
  return createSqliteStorage({ path });
};

export default factory;
