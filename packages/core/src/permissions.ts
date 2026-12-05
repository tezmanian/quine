import type { PluginManifest } from "@factory/plugin-sdk";
import { PermissionDeniedError } from "./errors.js";

/**
 * Die Rechte eines Plugins in normalisierter Form. Der Kern setzt `secrets`
 * selbst durch; `network`, `spawn` und `filesystem` werden als Listen
 * bereitgestellt, damit Sandbox und Worker sie durchsetzen.
 */
export interface GrantedPermissions {
  network: readonly string[];
  spawn: readonly string[];
  filesystem: "none" | "workspace" | "data-dir";
  secrets: readonly string[];
}

/** Liefert den Wert eines Secrets; `undefined`, wenn es nicht gesetzt ist. */
export type SecretSource = (name: string) => Promise<string | undefined> | string | undefined;

/** Quelle ohne Secrets (Standard, damit nichts ungewollt herausgegeben wird). */
export const noSecrets: SecretSource = () => undefined;

/** Liest Secrets aus Umgebungsvariablen (z. B. `process.env`). */
export function envSecretSource(env: Readonly<Record<string, string | undefined>>): SecretSource {
  return (name) => env[name];
}

export function grantedPermissions(manifest: PluginManifest): GrantedPermissions {
  const p = manifest.permissions;
  return Object.freeze({
    network: Object.freeze([...new Set(p.network ?? [])]),
    spawn: Object.freeze([...new Set(p.spawn ?? [])]),
    filesystem: p.filesystem ?? "none",
    secrets: Object.freeze([...new Set(p.secrets ?? [])]),
  });
}

/**
 * Baut die `secrets`-Funktion für den `PluginContext`: nur Namen aus
 * `permissions.secrets` werden an die Quelle weitergereicht, alles andere
 * wird mit `PermissionDeniedError` abgelehnt.
 */
export function scopedSecrets(
  plugin: string,
  permissions: GrantedPermissions,
  source: SecretSource,
  onDenied?: (name: string) => void,
): (name: string) => Promise<string | undefined> {
  const allowed = new Set(permissions.secrets);
  return async (name: string) => {
    if (!allowed.has(name)) {
      onDenied?.(name);
      throw new PermissionDeniedError(plugin, `secret:${name}`);
    }
    return await source(name);
  };
}

/**
 * Prüft, ob ein Host freigegeben ist: exakt, oder über `*.domain` für jede
 * Subdomain (eine Ebene oder tiefer), nie für die Domain selbst.
 */
export function isHostAllowed(permissions: GrantedPermissions, host: string): boolean {
  const h = host.toLowerCase();
  return permissions.network.some((entry) => {
    const e = entry.toLowerCase();
    if (e.startsWith("*.")) {
      const suffix = e.slice(1); // ".domain"
      return h.endsWith(suffix) && h.length > suffix.length;
    }
    return e === h;
  });
}

/** Prüft, ob ein Programm gestartet werden darf (Name exakt wie im Manifest). */
export function isSpawnAllowed(permissions: GrantedPermissions, program: string): boolean {
  return permissions.spawn.includes(program);
}
