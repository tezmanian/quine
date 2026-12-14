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
  it("Erweiterungspunkt agent, Rechte: Netz, codex, nur das Anmelde-Secret", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-agent-codex", extensionPoint: "agent", displayName: "OpenAI Codex" });
    expect(manifest.permissions).toEqual({ network: ["api.openai.com", "chatgpt.com"], spawn: ["codex"], secrets: ["CODEX_AUTH_JSON"] });
  });

  it("capabilities: keine Skills, keine Subagents", () => {
    const caps = (manifest as { capabilities?: { models?: string[]; efforts?: string[]; skills?: boolean; subagents?: boolean; mcpHttp?: boolean } }).capabilities;
    expect(caps).toMatchObject({ efforts: ["low", "medium", "high"], skills: false, subagents: false, mcpHttp: true });
    const pattern = new RegExp(caps?.models?.[0] ?? "(?!)");
    expect(pattern.test("gpt-5.1-codex")).toBe(true);
    expect(pattern.test("has space")).toBe(false);
  });

  it("Konfiguration: Standardwerte und Ablehnung", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ imageVersion: "0.174.0", timeoutMs: 14_400_000 });
    expect(v.validate(manifest, { imageVersion: "0.175.0", timeoutMs: 120_000 })).toEqual({ imageVersion: "0.175.0", timeoutMs: 120_000 });
    expect(() => v.validate(manifest, { imageVersion: "latest" })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { timeoutMs: 10 })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { token: "x" })).toThrow(ConfigError);
  });
});

describe("Laden über den Plugin-Host", () => {
  async function load(env: Record<string, string>) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-agent-codex");
    if (!ours) throw new Error("Plugin nicht gefunden");
    return (await host.load(ours, {})).instance as AgentAdapter;
  }

  it("Factory liefert den Adapter `codex`; detect je nach Secret", async () => {
    expect((await load({ CODEX_AUTH_JSON: "{}" })).id).toBe("codex");
    expect(await (await load({ CODEX_AUTH_JSON: "{}" })).detect()).toEqual({ installed: true, version: "0.174.0", auth: "subscription" });
    expect(await (await load({})).detect()).toEqual({ installed: false, auth: "none" });
  });

  it("andere Secrets bleiben unsichtbar", async () => {
    const a = await load({ CLAUDE_CODE_OAUTH_TOKEN: "x" });
    expect((await a.detect()).installed).toBe(false);
  });
});
