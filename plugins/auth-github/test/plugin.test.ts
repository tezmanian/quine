import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, isHostAllowed, parseManifest } from "@quine/core";
import type { AuthProvider, Logger } from "@quine/plugin-sdk";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe("quine-plugin.json", () => {
  it("Erweiterungspunkt auth mit genau den Rechten aus Entscheidung 0017", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-auth-github", extensionPoint: "auth" });
    expect(manifest.permissions).toEqual({
      network: ["github.com", "api.github.com"],
      secrets: ["GITHUB_OAUTH_CLIENT_ID", "GITHUB_OAUTH_CLIENT_SECRET"],
    });
    expect(manifest.permissions.spawn).toBeUndefined();
    expect(manifest.permissions.filesystem).toBeUndefined();
  });

  it("Konfiguration: allowedUsers und allowedGroups mit Standard []; Unbekanntes und Leeres werden abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ allowedUsers: [], allowedGroups: [] });
    expect(v.validate(manifest, { allowedGroups: ["acme"], allowedUsers: ["octocat"] })).toEqual({ allowedGroups: ["acme"], allowedUsers: ["octocat"] });
    expect(() => v.validate(manifest, { allowedGroups: [""] })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { allowedGroups: "acme" })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { clientSecret: "x" })).toThrow(ConfigError);
  });
});

describe("Laden über den Plugin-Host", () => {
  async function load(env: Record<string, string>) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-auth-github");
    if (!ours) throw new Error("Plugin nicht gefunden");
    return { host, loaded: await host.load(ours, {}) };
  }

  it("liefert einen AuthProvider mit der Kennung github; Hosts nur github.com und api.github.com", async () => {
    const { host, loaded } = await load({});
    const auth = loaded.instance as AuthProvider;
    expect(auth.id).toBe("github");
    expect(auth.displayName).toBe("Mit GitHub anmelden");
    const granted = host.permissionsOf("@quine/plugin-auth-github");
    if (!granted) throw new Error("keine Rechte");
    expect(isHostAllowed(granted, "github.com")).toBe(true);
    expect(isHostAllowed(granted, "api.github.com")).toBe(true);
    expect(isHostAllowed(granted, "evil.test")).toBe(false);
  });

  it("ohne Secrets lädt das Plugin; erst start scheitert mit klarer Meldung", async () => {
    const { loaded } = await load({});
    await expect((loaded.instance as AuthProvider).start({ callbackUrl: "http://x/cb" })).rejects.toThrow(/GITHUB_OAUTH_CLIENT_ID/);
  });

  it("start nutzt nur die eigenen Secrets; fremde bleiben unerreichbar", async () => {
    const { loaded } = await load({ GITHUB_OAUTH_CLIENT_ID: "cid", GITHUB_OAUTH_CLIENT_SECRET: "csec", GITHUB_TOKEN: "fremd" });
    const r = await (loaded.instance as AuthProvider).start({ callbackUrl: "http://x/cb" });
    if (r.kind !== "redirect") throw new Error("redirect erwartet");
    expect(r.url).toContain("client_id=cid");
    expect(r.url).not.toContain("csec");
    expect(r.url).not.toContain("fremd");
  });
});
