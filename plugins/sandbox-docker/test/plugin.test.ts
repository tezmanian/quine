import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, isSpawnAllowed, parseManifest } from "@quine/core";
import type { Logger, SandboxProvider } from "@quine/plugin-sdk";
import { tempDir } from "./helpers.js";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe("quine-plugin.json", () => {
  it("ist ein gültiges Manifest für den Erweiterungspunkt sandbox mit genau den nötigen Rechten", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-sandbox-docker", extensionPoint: "sandbox", permissions: { filesystem: "workspace" } });
    expect(manifest.permissions.spawn).toEqual(["docker", "git"]);
    expect(manifest.permissions.secrets).toBeUndefined();
  });

  it("Standardwerte der Konfiguration", () => {
    expect(new ConfigValidator().validate(manifest, {})).toEqual({
      workDir: "data/sandboxes",
      image: "quine-sandbox:latest",
      autoBuildImage: true,
      memory: "8g",
      cpus: "4",
      pidsLimit: 4096,
      defaultTimeoutMs: 600_000,
      readOnlyRootfs: true,
      allowedPorts: [80, 443],
      writableMountRoots: [],
      allowLocalRepos: false,
      localRepoRoots: [],
      cloneDepth: 0,
      cleanupInContainer: "auto",
    });
  });

  it.each([
    [{ unbekannt: 1 }],
    [{ workDir: "" }],
    [{ memory: "viel" }],
    [{ memory: "0g" }],
    [{ cpus: "-1" }],
    [{ pidsLimit: 3 }],
    [{ defaultTimeoutMs: 10 }],
    [{ allowedPorts: [0] }],
    [{ allowedPorts: [70000] }],
    [{ allowedPorts: ["443"] }],
    [{ readOnlyRootfs: "ja" }],
  ])("ungültige Konfiguration wird abgelehnt: %j", (config) => {
    expect(() => new ConfigValidator().validate(manifest, config)).toThrow(ConfigError);
  });

  it("der Plugin-Host darf docker und git starten, sonst nichts", async () => {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-sandbox-docker");
    expect(ours).toBeDefined();
    const loaded = await host.load(ours!, { workDir: join(tempDir(), "sandboxes") });
    expect(isSpawnAllowed(loaded.permissions, "docker")).toBe(true);
    expect(isSpawnAllowed(loaded.permissions, "git")).toBe(true);
    expect(isSpawnAllowed(loaded.permissions, "sh")).toBe(false);
    expect(loaded.permissions.network).toEqual([]);
  });
});

describe("Laden über den Plugin-Host", () => {
  it("liefert einen SandboxProvider mit der Kennung docker, ohne Docker zu brauchen", async () => {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), logger: () => quiet });
    const { plugins } = await host.discover();
    await host.load(plugins.find((p) => p.manifest.name === "@quine/plugin-sandbox-docker")!, { workDir: join(tempDir(), "sandboxes") });
    const sandbox = host.list("sandbox")[0]?.instance as SandboxProvider;
    // Nicht `instanceof`: Der Host lädt je nach Stand `dist/` oder `src/`, der Test immer `src/`.
    expect(sandbox.constructor.name).toBe("DockerSandboxProvider");
    expect(sandbox.id).toBe("docker");
    expect(typeof sandbox.create).toBe("function");
    expect(typeof sandbox.destroy).toBe("function");
  });
});
