import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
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

  it("Konfiguration: Zeitlimit mit Standard eine Stunde, Unbekanntes und Zu-Kleines werden abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ timeoutMs: 3_600_000 });
    expect(v.validate(manifest, { timeoutMs: 120_000 })).toEqual({ timeoutMs: 120_000 });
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

  it("detect über den Host: ohne Token auth none, mit Token subscription; der Wert kommt nie zurück", async () => {
    const without = (await load({})).host.list("agent")[0]?.instance as AgentAdapter;
    expect((await without.detect()).auth).toBe("none");
    const secret = "sk-ant-oat01-NICHT-ECHT-123456789";
    const withToken = (await load({ CLAUDE_CODE_OAUTH_TOKEN: secret })).host.list("agent")[0]?.instance as AgentAdapter;
    const result = await withToken.detect(); // `claude` auf dem Rechner kann fehlen: installed ist dann false
    expect(result.auth).toBe("subscription");
    expect(JSON.stringify(result)).not.toContain(secret);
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
