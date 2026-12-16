import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, parseManifest } from "@quine/core";
import type { AgentAdapter, Logger } from "@quine/plugin-sdk";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe("quine-plugin.json", () => {
  it("Erweiterungspunkt agent, Rechte: Netz, gemini, nur die beiden Anmelde-Secrets", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-agent-gemini", extensionPoint: "agent", displayName: "Google Gemini" });
    expect(manifest.permissions).toMatchObject({ spawn: ["gemini"], secrets: ["GEMINI_API_KEY", "GEMINI_OAUTH_CREDS_JSON"] });
  });

  it("capabilities: keine Skills, keine Subagents, kein HTTP-MCP", () => {
    const caps = (manifest as { capabilities?: { models?: string[]; skills?: boolean; subagents?: boolean; mcpHttp?: boolean } }).capabilities;
    expect(caps).toMatchObject({ skills: false, subagents: false, mcpHttp: false });
    const pattern = new RegExp(caps?.models?.[0] ?? "(?!)");
    expect(pattern.test("gemini-2.5-pro")).toBe(true);
    expect(pattern.test("has space")).toBe(false);
  });

  it("Konfiguration: Standardwerte und Ablehnung", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ imageVersion: "0.20.0", timeoutMs: 14_400_000 });
    expect(v.validate(manifest, { imageVersion: "0.21.1", timeoutMs: 120_000 })).toEqual({ imageVersion: "0.21.1", timeoutMs: 120_000 });
    expect(() => v.validate(manifest, { imageVersion: "latest" })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { timeoutMs: 10 })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { token: "x" })).toThrow(ConfigError);
  });
});

describe("Laden über den Plugin-Host", () => {
  async function load(env: Record<string, string>) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-agent-gemini");
    if (!ours) throw new Error("Plugin nicht gefunden");
    return (await host.load(ours, {})).instance as AgentAdapter;
  }

  it("Factory liefert den Adapter `gemini`; detect je nach Secret", async () => {
    expect((await load({ GEMINI_API_KEY: "x" })).id).toBe("gemini");
    expect(await (await load({ GEMINI_OAUTH_CREDS_JSON: "{}" })).detect()).toEqual({ installed: true, version: "0.20.0", auth: "subscription" });
    expect(await (await load({ GEMINI_API_KEY: "x" })).detect()).toEqual({ installed: true, version: "0.20.0", auth: "apikey" });
    expect(await (await load({})).detect()).toEqual({ installed: false, auth: "none" });
  });

  it("jeder Anmeldeweg trägt allein; mit beiden gilt das Konto", async () => {
    const creds = "{}";
    expect((await (await load({ GEMINI_OAUTH_CREDS_JSON: creds })).detect()).auth).toBe("subscription");
    expect((await (await load({ GEMINI_API_KEY: "k" })).detect()).auth).toBe("apikey");
    expect((await (await load({ GEMINI_API_KEY: "k", GEMINI_OAUTH_CREDS_JSON: creds })).detect()).auth).toBe("subscription");
  });

  it("andere Secrets bleiben unsichtbar", async () => {
    const a = await load({ CODEX_AUTH_JSON: "x", CLAUDE_CODE_OAUTH_TOKEN: "x" });
    expect((await a.detect()).installed).toBe(false);
  });
});
