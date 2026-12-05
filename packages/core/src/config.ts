import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import type { PluginManifest } from "@factory/plugin-sdk";
import { ConfigError, ManifestError } from "./errors.js";

/**
 * Prüft Plugin-Konfigurationen gegen `configSchema` (JSON Schema, ajv).
 * Defaults aus dem Schema werden eingesetzt; die Eingabe bleibt unverändert.
 */
export class ConfigValidator {
  private readonly ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false });
  private readonly cache = new Map<string, ValidateFunction>();

  /** Kompiliert das Schema eines Manifests; wirft `ManifestError`, wenn es kein gültiges JSON Schema ist. */
  compile(manifest: PluginManifest): ValidateFunction | undefined {
    if (manifest.configSchema === undefined) return undefined;
    const key = `${manifest.name}@${manifest.version}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    try {
      const fn = this.ajv.compile(manifest.configSchema);
      this.cache.set(key, fn);
      return fn;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new ManifestError(`configSchema von ${manifest.name} ist kein gültiges JSON Schema`, [message], { cause });
    }
  }

  /** Gibt die geprüfte Konfiguration mit eingesetzten Defaults zurück. */
  validate(manifest: PluginManifest, config: unknown = {}): Record<string, unknown> {
    const copy: unknown = structuredClone(config ?? {});
    const fn = this.compile(manifest);
    if (fn === undefined && !isEmptyConfig(copy)) {
      // Entscheidung 0001, Punkt 11: ohne Schema nur leere Konfiguration.
      throw new ConfigError(manifest.name, ["Plugin hat kein configSchema, die Konfiguration muss leer sein"]);
    }
    if (fn && !fn(copy)) {
      throw new ConfigError(manifest.name, formatErrors(fn.errors));
    }
    if (typeof copy !== "object" || copy === null || Array.isArray(copy)) {
      throw new ConfigError(manifest.name, ["Konfiguration muss ein Objekt sein"]);
    }
    return copy as Record<string, unknown>;
  }
}

function isEmptyConfig(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
}

function formatErrors(errors: ErrorObject[] | null | undefined): string[] {
  if (!errors || errors.length === 0) return ["unbekannter Fehler"];
  return errors.map((e) => `${e.instancePath || "(Wurzel)"} ${e.message ?? e.keyword}`.trim());
}
