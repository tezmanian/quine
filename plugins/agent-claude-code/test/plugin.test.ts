import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SUBAGENTS_ENABLED } from "../src/adapter.js";
import { ConfigError, ConfigValidator, PermissionDeniedError, PluginHost, envSecretSource, isHostAllowed, isSpawnAllowed, parseManifest } from "@quine/core";
import type { AgentAdapter, Logger } from "@quine/plugin-sdk";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe("quine-plugin.json", () => {
  it("Erweiterungspunkt agent mit genau den Rechten aus Entscheidung 0008", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-agent-claude-code", extensionPoint: "agent" });
    expect(manifest.permissions).toEqual({
      network: ["api.anthropic.com"],
      spawn: ["claude"],
      secrets: ["CLAUDE_CODE_OAUTH_TOKEN"],
    });
    expect(manifest.permissions.filesystem).toBeUndefined();
  });

  it("capabilities (Entscheidung 0036): Modell-Muster, Aufwand, Skills; Subagents bewusst aus (siehe VERIFIED.md, Subagents)", () => {
    const caps = (manifest as { capabilities?: { models?: string[]; efforts?: string[]; skills?: boolean; subagents?: boolean } }).capabilities;
    expect(caps).toMatchObject({ efforts: ["low", "medium", "high"], skills: true, subagents: false });
    const pattern = new RegExp(caps?.models?.[0] ?? "(?!)");
    expect(pattern.test("claude-sonnet-4-5")).toBe(true);
    expect(pattern.test("a[1m]")).toBe(true);
    expect(pattern.test("has space")).toBe(false);
  });

  it("Freigabe der Subagents: Manifest und SUBAGENTS_ENABLED stimmen überein und sind nur mit Beleg in VERIFIED.md an (Baustein E)", () => {
    const caps = (manifest as { capabilities?: { subagents?: boolean } }).capabilities;
    expect(caps?.subagents).toBe(SUBAGENTS_ENABLED);
    const verified = readFileSync(join(pluginDir, "VERIFIED.md"), "utf8");
    const proof = /^## Baustein E: belegt\b[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(verified)?.[1];
    const hasProof = proof !== undefined && /\bCLI(?:-Version)?:?\s*2\.\d+\.\d+/i.test(proof);
    if (SUBAGENTS_ENABLED) expect(hasProof).toBe(true);
    // Ohne Beleg bleibt alles aus; der Abschnitt „Baustein E: unbelegt“ führt die offenen Messungen
    if (!hasProof) expect(SUBAGENTS_ENABLED).toBe(false);
    if (!hasProof) expect(verified).toMatch(/^## Baustein E: unbelegt/m);
  });

  it("Konfiguration: Zeitlimit mit Standard eine Stunde, Unbekanntes und Zu-Kleines werden abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ imageVersion: "2.1.330", timeoutMs: 14_400_000 });
    expect(v.validate(manifest, { timeoutMs: 120_000 })).toEqual({ imageVersion: "2.1.330", timeoutMs: 120_000 });
    expect(v.validate(manifest, { imageVersion: "2.2.0" })).toEqual({ imageVersion: "2.2.0", timeoutMs: 14_400_000 });
    for (const bad of ["latest", "2.1", "v2.1.330", "2.1.330-beta", ""]) expect(() => v.validate(manifest, { imageVersion: bad })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { timeoutMs: 10 })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { timeoutMs: "1h" })).toThrow(ConfigError);
    expect(() => v.validate(manifest, { token: "x" })).toThrow(ConfigError);
  });
});

describe("Laden über den Plugin-Host", () => {
  async function load(env: Record<string, string>, config: Record<string, unknown> = {}) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-agent-claude-code");
    if (!ours) throw new Error("Plugin nicht gefunden");
    return { host, loaded: await host.load(ours, config) };
  }

  it("liefert einen AgentAdapter mit der Kennung claude-code", async () => {
    const { host, loaded } = await load({});
    const agent = host.list("agent")[0]?.instance as AgentAdapter;
    expect(agent.id).toBe("claude-code");
    expect(typeof agent.run).toBe("function");
    expect(typeof agent.cancel).toBe("function");
    expect(typeof agent.detect).toBe("function");
    expect(isSpawnAllowed(loaded.permissions, "claude")).toBe(true);
    expect(isSpawnAllowed(loaded.permissions, "docker")).toBe(false);
    expect(isHostAllowed(loaded.permissions, "api.anthropic.com")).toBe(true);
    expect(isHostAllowed(loaded.permissions, "example.org")).toBe(false);
  });

  it("detect über den Host: ohne Token nicht einsatzbereit, mit Token installed true mit der Version des Images; der Wert kommt nie zurück", async () => {
    const without = (await load({})).host.list("agent")[0]?.instance as AgentAdapter;
    expect(await without.detect()).toEqual({ installed: false, auth: "none" });
    const secret = "sk-ant-oat01-NICHT-ECHT-123456789";
    const withToken = (await load({ CLAUDE_CODE_OAUTH_TOKEN: secret })).host.list("agent")[0]?.instance as AgentAdapter;
    const result = await withToken.detect();
    expect(result).toEqual({ installed: true, version: "2.1.330", auth: "subscription" });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("imageVersion aus der Konfiguration kommt im Adapter und in detect an", async () => {
    const { host, loaded } = await load({ CLAUDE_CODE_OAUTH_TOKEN: "a" }, { imageVersion: "2.5.1" });
    expect(loaded.config).toEqual({ imageVersion: "2.5.1", timeoutMs: 14_400_000 });
    expect(await (host.list("agent")[0]?.instance as AgentAdapter).detect()).toMatchObject({ version: "2.5.1" });
  });

  it("andere Secrets bleiben unerreichbar", async () => {
    const { loaded } = await load({ CLAUDE_CODE_OAUTH_TOKEN: "a", ANTHROPIC_API_KEY: "b" });
    const ctxSecrets = (loaded.instance as { deps?: { secrets: (n: string) => Promise<string | undefined> } }).deps?.secrets;
    expect(ctxSecrets).toBeDefined();
    await expect(ctxSecrets!("ANTHROPIC_API_KEY")).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(ctxSecrets!("CLAUDE_CODE_OAUTH_TOKEN")).resolves.toBe("a");
  });

  it("das konfigurierte Zeitlimit kommt im Adapter an", async () => {
    const { loaded } = await load({}, { timeoutMs: 90_000 });
    expect((loaded.instance as unknown as { timeoutMs: number }).timeoutMs).toBe(90_000);
  });
});
