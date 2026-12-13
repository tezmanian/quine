import { describe, expect, it } from "vitest";
import { ManifestError, parseManifest } from "../src/index.js";

const valid = {
  name: "@quine/plugin-scm-github",
  version: "0.1.0",
  extensionPoint: "scm",
  displayName: "GitHub",
  permissions: { network: ["api.github.com", "github.com"], secrets: ["GITHUB_TOKEN"] },
  configSchema: { type: "object", properties: { defaultBase: { type: "string", default: "main" } } },
};

describe("parseManifest", () => {
  it("akzeptiert das Beispiel aus ARCHITECTURE.md", () => {
    expect(parseManifest(valid)).toEqual(valid);
  });

  it("akzeptiert den Erweiterungspunkt auth", () => {
    const m = parseManifest({ name: "@quine/plugin-auth-x", version: "0.1.0", extensionPoint: "auth", displayName: "X", permissions: {} });
    expect(m.extensionPoint).toBe("auth");
  });

  it("akzeptiert capabilities.multiRepoMounts (Sandbox)", () => {
    const m = parseManifest({ name: "x", version: "0.1.0", extensionPoint: "sandbox", displayName: "X", permissions: {}, capabilities: { multiRepoMounts: true } });
    expect((m as { capabilities?: { multiRepoMounts?: boolean } }).capabilities?.multiRepoMounts).toBe(true);
  });

  it("akzeptiert ein minimales Manifest mit leeren Rechten und optionalem mcp", () => {
    const m = parseManifest({
      name: "x",
      version: "1.2.3-rc.1+build.5",
      extensionPoint: "workflow-step",
      displayName: "X",
      permissions: {},
      mcp: { command: "x-mcp", args: ["--stdio"] },
    });
    expect(m.mcp).toEqual({ command: "x-mcp", args: ["--stdio"] });
  });

  it.each([
    ["fehlender Name", { ...valid, name: undefined }, "name"],
    ["leerer Name", { ...valid, name: "" }, "name"],
    ["keine semver-Version", { ...valid, version: "1.0" }, "version"],
    ["unbekannter Erweiterungspunkt", { ...valid, extensionPoint: "teleporter" }, "extensionPoint"],
    ["fehlende Rechte", { ...valid, permissions: undefined }, "permissions"],
    ["unbekanntes Recht", { ...valid, permissions: { root: true } }, "permissions"],
    ["falsches Dateisystem-Recht", { ...valid, permissions: { filesystem: "everything" } }, "permissions.filesystem"],
    ["Secrets keine Liste", { ...valid, permissions: { secrets: "GITHUB_TOKEN" } }, "permissions.secrets"],
    ["configSchema kein Objekt", { ...valid, configSchema: "nein" }, "configSchema"],
    ["mcp ohne command", { ...valid, mcp: { args: [] } }, "mcp.command"],
    ["unbekanntes Feld", { ...valid, extra: 1 }, "(Wurzel)"],
  ])("lehnt ab: %s", (_label, input, path) => {
    let error: unknown;
    try {
      parseManifest(input);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ManifestError);
    const issues = (error as ManifestError).issues;
    expect(issues.some((i) => i.startsWith(path))).toBe(true);
  });

  it.each(["*.github.com", "*.api.example.test", "api.github.com", "localhost", "registry.npmjs.org"])(
    "Netzwerk-Eintrag erlaubt: %s",
    (host) => {
      expect(parseManifest({ ...valid, permissions: { network: [host] } }).permissions.network).toEqual([host]);
    },
  );

  it.each(["*", "*.com", "**.github.com", "api.*.com", "*github.com", "github.*", "*.", ".github.com", "https://github.com", ""])(
    "Netzwerk-Eintrag verboten: %j",
    (host) => {
      expect(() => parseManifest({ ...valid, permissions: { network: [host] } })).toThrow(/permissions\.network\.0/);
    },
  );

  it("lehnt Nicht-Objekte ab", () => {
    expect(() => parseManifest(null)).toThrow(ManifestError);
    expect(() => parseManifest([])).toThrow(ManifestError);
  });
});
