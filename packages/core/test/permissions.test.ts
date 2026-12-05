import { describe, expect, it, vi } from "vitest";
import type { PluginManifest } from "@factory/plugin-sdk";
import {
  PermissionDeniedError,
  envSecretSource,
  grantedPermissions,
  isHostAllowed,
  isSpawnAllowed,
  scopedSecrets,
} from "../src/index.js";

const manifest: PluginManifest = {
  name: "p",
  version: "0.1.0",
  extensionPoint: "agent",
  displayName: "P",
  permissions: { network: ["api.example.test", "*.cdn.test", "api.example.test"], spawn: ["claude"], secrets: ["A"] },
};

describe("Rechte", () => {
  it("normalisiert Rechte mit Standardwerten und ohne Duplikate", () => {
    const p = grantedPermissions(manifest);
    expect(p).toEqual({ network: ["api.example.test", "*.cdn.test"], spawn: ["claude"], filesystem: "none", secrets: ["A"] });
    expect(Object.isFrozen(p)).toBe(true);
    expect(grantedPermissions({ ...manifest, permissions: {} })).toEqual({
      network: [],
      spawn: [],
      filesystem: "none",
      secrets: [],
    });
  });

  it("prüft Hosts exakt und mit *.domain", () => {
    const p = grantedPermissions(manifest);
    expect(isHostAllowed(p, "api.example.test")).toBe(true);
    expect(isHostAllowed(p, "API.example.test")).toBe(true);
    expect(isHostAllowed(p, "evil.example.test")).toBe(false);
    expect(isHostAllowed(p, "a.cdn.test")).toBe(true);
    expect(isHostAllowed(p, "cdn.test")).toBe(false);
    expect(isHostAllowed(p, "xcdn.test")).toBe(false);
  });

  it("prüft Programme", () => {
    const p = grantedPermissions(manifest);
    expect(isSpawnAllowed(p, "claude")).toBe(true);
    expect(isSpawnAllowed(p, "bash")).toBe(false);
  });

  it("gibt nur freigegebene Secrets heraus und fragt die Quelle sonst gar nicht", async () => {
    const source = vi.fn(envSecretSource({ A: "wert-a", B: "wert-b" }));
    const onDenied = vi.fn();
    const secrets = scopedSecrets("p", grantedPermissions(manifest), source, onDenied);

    await expect(secrets("A")).resolves.toBe("wert-a");
    await expect(secrets("B")).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(secrets("B")).rejects.toMatchObject({ code: "permission_denied", plugin: "p", permission: "secret:B" });
    expect(source).toHaveBeenCalledTimes(1);
    expect(source).toHaveBeenCalledWith("A");
    expect(onDenied).toHaveBeenCalledWith("B");
  });

  it("liefert undefined für freigegebene, aber nicht gesetzte Secrets", async () => {
    const secrets = scopedSecrets("p", grantedPermissions(manifest), envSecretSource({}));
    await expect(secrets("A")).resolves.toBeUndefined();
  });
});
