import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, isHostAllowed, parseManifest } from "@quine/core";
import type { Logger, TrackerProvider } from "@quine/plugin-sdk";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const NAME = "@quine/plugin-tracker-github-issues";

describe("quine-plugin.json", () => {
  it("Erweiterungspunkt tracker mit genau den Rechten api.github.com und GITHUB_TOKEN", () => {
    expect(manifest).toMatchObject({ name: NAME, extensionPoint: "tracker" });
    expect(manifest.permissions).toEqual({ network: ["api.github.com"], secrets: ["GITHUB_TOKEN"] });
  });

  it("leere Konfiguration: Unbekanntes wird abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({});
    expect(() => v.validate(manifest, { token: "x" })).toThrow(ConfigError);
  });
});

describe("Laden über den Plugin-Host", () => {
  async function load(env: Record<string, string>) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === NAME);
    if (!ours) throw new Error("Plugin nicht gefunden");
    return { host, loaded: await host.load(ours, {}) };
  }

  it("liefert einen TrackerProvider mit Kennung github-issues, ohne parseWebhook", async () => {
    const { host, loaded } = await load({ GITHUB_TOKEN: "t" });
    const tracker = loaded.instance as TrackerProvider;
    expect(tracker.id).toBe("github-issues");
    expect(tracker.parseWebhook).toBeUndefined();
    const granted = host.permissionsOf(NAME);
    if (!granted) throw new Error("keine Rechte");
    expect(isHostAllowed(granted, "api.github.com")).toBe(true);
    expect(isHostAllowed(granted, "github.com")).toBe(false);
  });

  it("ohne Token lädt das Plugin trotzdem; erst der Aufruf scheitert mit klarer Meldung", async () => {
    const { loaded } = await load({});
    await expect((loaded.instance as TrackerProvider).comment("a/b#1", "x")).rejects.toThrow(/GITHUB_TOKEN/);
  });
});
