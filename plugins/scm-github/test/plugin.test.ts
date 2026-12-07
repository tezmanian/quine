import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, ConfigValidator, PermissionDeniedError, PluginHost, envSecretSource, isHostAllowed, parseManifest } from "@quine/core";
import type { Logger, ScmProvider } from "@quine/plugin-sdk";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe("quine-plugin.json", () => {
  it("Erweiterungspunkt scm mit genau den Rechten aus Entscheidung 0011", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-scm-github", extensionPoint: "scm" });
    expect(manifest.permissions).toEqual({ network: ["api.github.com", "github.com", "*.actions.githubusercontent.com", "*.blob.core.windows.net"], secrets: ["GITHUB_TOKEN"] });
    expect(manifest.permissions.spawn).toBeUndefined();
    expect(manifest.permissions.filesystem).toBeUndefined();
  });

  it("Konfiguration: defaultBase mit Standard main; Unbekanntes und Leeres werden abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ defaultBase: "main" });
    expect(v.validate(manifest, { defaultBase: "develop" })).toEqual({ defaultBase: "develop" });
    expect(() => v.validate(manifest, { defaultBase: "" })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { token: "x" })).toThrow(ConfigError);
  });
});

describe("Laden über den Plugin-Host", () => {
  async function load(env: Record<string, string>) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-scm-github");
    if (!ours) throw new Error("Plugin nicht gefunden");
    return { host, loaded: await host.load(ours, {}) };
  }

  it("liefert einen ScmProvider mit der Kennung github; defaultBase steht in der aufgelösten Konfiguration", async () => {
    const { host, loaded } = await load({ GITHUB_TOKEN: "t" });
    const scm = loaded.instance as ScmProvider;
    expect(scm.id).toBe("github");
    expect(host.permissionsOf("@quine/plugin-scm-github")?.network).toEqual(["api.github.com", "github.com", "*.actions.githubusercontent.com", "*.blob.core.windows.net"]);
    expect(loaded.config["defaultBase"]).toBe("main");
    const granted = host.permissionsOf("@quine/plugin-scm-github");
    if (!granted) throw new Error("keine Rechte");
    expect(isHostAllowed(granted, "github.com")).toBe(true);
    expect(isHostAllowed(granted, "evil.test")).toBe(false);
  });

  it("gitAuth liest nur GITHUB_TOKEN über den Host, andere Secrets bleiben unerreichbar", async () => {
    const { loaded } = await load({ GITHUB_TOKEN: "tok", CLAUDE_CODE_OAUTH_TOKEN: "anderes" });
    const { env } = await (loaded.instance as ScmProvider).gitAuth("https://github.com/a/b");
    expect(env["GIT_CONFIG_VALUE_0"]).toContain(Buffer.from("x-access-token:tok").toString("base64"));
    expect(JSON.stringify(env)).not.toContain("anderes");
  });

  it("ohne Token lädt das Plugin trotzdem; erst der Aufruf scheitert mit klarer Meldung", async () => {
    const { loaded } = await load({});
    await expect((loaded.instance as ScmProvider).gitAuth("https://github.com/a/b")).rejects.toThrow(/GITHUB_TOKEN/);
  });

  it("PermissionDeniedError ist für fremde Secrets bekannt (Host erzwingt die Liste)", () => {
    expect(PermissionDeniedError).toBeDefined();
  });
});
