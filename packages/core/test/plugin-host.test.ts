import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import {
  ConfigError,
  ManifestError,
  PermissionDeniedError,
  PluginHost,
  PluginLoadError,
  TypedEventBus,
  envSecretSource,
  isHostAllowed,
  type DiscoveredPlugin,
} from "../src/index.js";
import type { FakeScm } from "./fixtures/plugins/scm-fake/src/index.js";

const pluginsDir = fileURLToPath(new URL("./fixtures/plugins", import.meta.url));

function silentLogger(): { logger: (name: string) => Logger; warnings: { name: string; msg: string; data: unknown }[] } {
  const warnings: { name: string; msg: string; data: unknown }[] = [];
  return {
    warnings,
    logger: (name) => ({
      debug: () => {},
      info: () => {},
      warn: (msg, data) => warnings.push({ name, msg, data }),
      error: () => {},
    }),
  };
}

function host(extra: ConstructorParameters<typeof PluginHost>[0] = {}) {
  const { logger, warnings } = silentLogger();
  const h = new PluginHost({ pluginsDir, logger, ...extra });
  return { host: h, warnings };
}

async function discovered(h: PluginHost, name: string): Promise<DiscoveredPlugin> {
  const { plugins } = await h.discover();
  const p = plugins.find((x) => x.manifest.name === name);
  if (!p) throw new Error(`Fixture ${name} nicht gefunden`);
  return p;
}

describe("PluginHost.discover", () => {
  it("findet gültige Manifeste und meldet ungültige, ohne abzubrechen", async () => {
    const { host: h } = host();
    const { plugins, failures } = await h.discover();
    expect(plugins.map((p) => p.manifest.name).sort()).toEqual([
      "@quine/plugin-agent-fake",
      "@quine/plugin-factory-throws",
      "@quine/plugin-no-default",
      "@quine/plugin-scm-fake",
    ]);
    const failed = Object.fromEntries(failures.map((f) => [f.dir.split(/[\\/]/).pop(), f.error]));
    expect(Object.keys(failed).sort()).toEqual(["bad-config-schema", "bad-manifest", "broken-json"]);
    for (const error of Object.values(failed)) expect(error).toBeInstanceOf(ManifestError);
    expect(failed["broken-json"]?.message).toMatch(/kein gültiges JSON/);
    expect((failed["bad-manifest"] as ManifestError).issues.join("\n")).toMatch(/version/);
    expect((failed["bad-manifest"] as ManifestError).issues.join("\n")).toMatch(/extensionPoint/);
    expect(failed["bad-config-schema"]?.message).toMatch(/configSchema/);
  });

  it("ignoriert Ordner ohne quine-plugin.json und fehlende Plugin-Ordner", async () => {
    const { host: h } = host();
    const { plugins } = await h.discover();
    expect(plugins.some((p) => p.dir.endsWith("not-a-plugin"))).toBe(false);

    const { host: empty } = host({ pluginsDir: join(pluginsDir, "gibt-es-nicht") });
    await expect(empty.discover()).resolves.toEqual({ plugins: [], failures: [] });
  });
});

describe("PluginHost.load", () => {
  it("lädt die Fabrik, setzt Config-Defaults ein und registriert je Erweiterungspunkt", async () => {
    const events = new TypedEventBus();
    const { host: h } = host({ events });
    const loaded = await h.load(await discovered(h, "@quine/plugin-scm-fake"), { retries: 2 });

    expect(loaded.config).toEqual({ defaultBase: "main", retries: 2 });
    expect(loaded.permissions).toEqual({
      network: ["api.example.test", "*.example.test"],
      spawn: [],
      filesystem: "workspace",
      secrets: ["SCM_TOKEN"],
    });
    expect(h.list("scm")).toHaveLength(1);
    expect(h.list("scm")[0]?.instance.id).toBe("fake");
    expect(h.list("agent")).toHaveLength(0);
    expect(h.get("@quine/plugin-scm-fake")).toBe(loaded);
    expect(h.permissionsOf("@quine/plugin-scm-fake")?.network).toContain("api.example.test");

    const instance = loaded.instance as FakeScm;
    expect(instance.ctx.config).toEqual(loaded.config);
    expect(instance.ctx.events).toBe(events);
  });

  it("ändert die übergebene Konfiguration nicht", async () => {
    const { host: h } = host();
    const input = {};
    const loaded = await h.load(await discovered(h, "@quine/plugin-scm-fake"), input);
    expect(input).toEqual({});
    expect(loaded.config).toEqual({ defaultBase: "main" });
  });

  it("lehnt ungültige Konfiguration ab, bevor Code geladen wird", async () => {
    const importModule = vi.fn((p: string) => import(p));
    const { host: h } = host({ importModule });
    const plugin = await discovered(h, "@quine/plugin-scm-fake");
    await expect(h.load(plugin, { retries: -1 })).rejects.toBeInstanceOf(ConfigError);
    await expect(h.load(plugin, { unbekannt: true })).rejects.toThrow(/unbekannt|additional/);
    await expect(h.load(plugin, { defaultBase: 5 })).rejects.toMatchObject({ code: "config_invalid" });
    expect(importModule).not.toHaveBeenCalled();
    expect(h.list("scm")).toHaveLength(0);
  });

  it("verweigert nicht freigegebene Secrets und gibt freigegebene heraus", async () => {
    const source = vi.fn(envSecretSource({ SCM_TOKEN: "geheim", OTHER_TOKEN: "anderes" }));
    const { host: h, warnings } = host({ secrets: source });
    const loaded = await h.load(await discovered(h, "@quine/plugin-scm-fake"));
    const ctx = (loaded.instance as FakeScm).ctx;

    await expect(ctx.secrets("SCM_TOKEN")).resolves.toBe("geheim");
    await expect(ctx.secrets("OTHER_TOKEN")).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(source).toHaveBeenCalledTimes(1);
    expect(warnings.filter((w) => /Secret/.test(w.msg))).toEqual([
      { name: "@quine/plugin-scm-fake", msg: expect.stringMatching(/verweigert/), data: { secret: "OTHER_TOKEN" } },
    ]);
    // Der Wert eines Secrets landet nie im Log.
    expect(JSON.stringify(warnings)).not.toMatch(/geheim|anderes/);
  });

  it("warnt beim Laden für jede Wildcard im Netzwerkzugriff, nicht für exakte Hosts", async () => {
    const { host: h, warnings } = host();
    await h.load(await discovered(h, "@quine/plugin-scm-fake"));
    expect(warnings).toEqual([
      { name: "@quine/plugin-scm-fake", msg: expect.stringMatching(/Wildcard/), data: { network: "*.example.test" } },
    ]);

    const { host: h2, warnings: w2 } = host();
    await h2.load(await discovered(h2, "@quine/plugin-agent-fake"));
    expect(w2).toEqual([]);
  });

  it("Wildcards erlauben Subdomains, aber nie die Domain selbst", async () => {
    const { host: h } = host();
    const { permissions } = await h.load(await discovered(h, "@quine/plugin-scm-fake"));
    expect(isHostAllowed(permissions, "api.example.test")).toBe(true); // exakt
    expect(isHostAllowed(permissions, "cdn.example.test")).toBe(true); // eine Ebene
    expect(isHostAllowed(permissions, "a.b.example.test")).toBe(true); // tiefer
    expect(isHostAllowed(permissions, "example.test")).toBe(false); // Domain selbst
    expect(isHostAllowed(permissions, "badexample.test")).toBe(false);
  });

  it("lehnt nicht leere Konfiguration ohne configSchema ab, leere ist erlaubt", async () => {
    const importModule = vi.fn((p: string) => import(p));
    const { host: h } = host({ importModule });
    const plugin = await discovered(h, "@quine/plugin-agent-fake");
    await expect(h.load(plugin, { beliebig: 1 })).rejects.toBeInstanceOf(ConfigError);
    await expect(h.load(plugin, { beliebig: 1 })).rejects.toThrow(/kein configSchema/);
    await expect(h.load(plugin, [1])).rejects.toBeInstanceOf(ConfigError);
    await expect(h.load(plugin, "x")).rejects.toBeInstanceOf(ConfigError);
    expect(importModule).not.toHaveBeenCalled();
    for (const empty of [undefined, null, {}]) {
      const { host: fresh } = host();
      await expect(fresh.load(plugin, empty)).resolves.toMatchObject({ config: {} });
    }
  });

  it("gibt ohne Secret-Quelle auch freigegebene Secrets nicht heraus", async () => {
    const { host: h } = host();
    const loaded = await h.load(await discovered(h, "@quine/plugin-scm-fake"));
    await expect((loaded.instance as FakeScm).ctx.secrets("SCM_TOKEN")).resolves.toBeUndefined();
  });

  it("findet den Einstieg über package.json main und wartet asynchrone Fabriken ab", async () => {
    const { host: h } = host();
    const loaded = await h.load(await discovered(h, "@quine/plugin-agent-fake"));
    expect(loaded.permissions.spawn).toEqual(["fake-agent"]);
    expect(loaded.config).toEqual({});
    const agent = h.list("agent")[0]?.instance;
    await expect(agent?.detect()).resolves.toMatchObject({ installed: true });
  });

  it("meldet fehlenden Default-Export, werfende Fabrik und doppeltes Laden", async () => {
    const { host: h } = host();
    await expect(h.load(await discovered(h, "@quine/plugin-no-default"))).rejects.toThrow(/Default-Export/);
    await expect(h.load(await discovered(h, "@quine/plugin-factory-throws"))).rejects.toBeInstanceOf(PluginLoadError);

    const scm = await discovered(h, "@quine/plugin-scm-fake");
    await h.load(scm);
    await expect(h.load(scm)).rejects.toThrow(/bereits geladen/);
  });

  it("meldet nicht ladbare Module als PluginLoadError", async () => {
    const { host: h } = host({ importModule: () => Promise.reject(new Error("Syntaxfehler")) });
    await expect(h.load(await discovered(h, "@quine/plugin-scm-fake"))).rejects.toMatchObject({
      code: "plugin_load_failed",
    });
  });
});

describe("PluginHost.loadAll", () => {
  it("lädt alle ladbaren Plugins und sammelt die Fehler der anderen", async () => {
    const { host: h } = host();
    const { loaded, failures } = await h.loadAll({ "@quine/plugin-scm-fake": { defaultBase: "develop" } });
    expect(loaded.map((p) => p.manifest.name).sort()).toEqual(["@quine/plugin-agent-fake", "@quine/plugin-scm-fake"]);
    expect(h.list("scm")[0]?.config).toEqual({ defaultBase: "develop" });
    expect(failures).toHaveLength(5);
    expect(failures.map((f) => f.error.code).sort()).toEqual([
      "manifest_invalid",
      "manifest_invalid",
      "manifest_invalid",
      "plugin_load_failed",
      "plugin_load_failed",
    ]);
  });
});

describe("PluginHost: credentials (Entscheidung 0023)", () => {
  /** Legt Plugin-Ordner mit Manifest und leerer Einstiegsdatei an. */
  async function tempPlugins(points: Record<string, string>): Promise<string> {
    const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "quine-core-credentials-"));
    for (const [name, extensionPoint] of Object.entries(points)) {
      await mkdir(join(dir, name, "dist"), { recursive: true });
      await writeFile(join(dir, name, "dist", "index.js"), "");
      await writeFile(
        join(dir, name, "quine-plugin.json"),
        JSON.stringify({ name: `@quine/plugin-${name}`, version: "0.0.0", extensionPoint, displayName: name, description: name, permissions: {}, configSchema: { type: "object" } }),
      );
    }
    return dir;
  }

  const check = { verify: async () => undefined };

  function capture() {
    const seen: Record<string, unknown> = {};
    const importModule = async (path: string) => ({
      default: (ctx: Record<string, unknown>) => {
        seen[path.split(/[\\/]/).slice(-3, -2)[0] ?? path] = "credentials" in ctx ? ctx["credentials"] : "fehlt";
        return {};
      },
    });
    return { seen, importModule };
  }

  it("das auth-Plugin bekommt ctx.credentials; die Funktion wird erst beim Laden gerufen", async () => {
    const dir = await tempPlugins({ "auth-x": "auth" });
    const { seen, importModule } = capture();
    const credentials = vi.fn(() => check);
    const { host: h } = host({ pluginsDir: dir, importModule, credentials });
    expect(credentials).not.toHaveBeenCalled();
    await h.load(await discovered(h, "@quine/plugin-auth-x"));
    expect(credentials).toHaveBeenCalledTimes(1);
    expect(seen["auth-x"]).toBe(check);
  });

  it("Plugins aller anderen Erweiterungspunkte bekommen kein credentials", async () => {
    const points = { "a-x": "agent", "n-x": "notifier", "s-x": "scm", "t-x": "tracker", "w-x": "workflow-step", "au-x": "auth" };
    const dir = await tempPlugins(points);
    const { seen, importModule } = capture();
    const credentials = vi.fn(() => check);
    const { host: h } = host({ pluginsDir: dir, importModule, credentials });
    const { plugins } = await h.discover();
    for (const p of plugins) await h.load(p);
    expect(seen["au-x"]).toBe(check);
    for (const key of ["a-x", "n-x", "s-x", "t-x", "w-x"]) expect(seen[key], key).toBe("fehlt");
    expect(credentials).toHaveBeenCalledTimes(1);
  });

  it("ohne Option bleibt das Feld leer; liefert die Funktion undefined, auch", async () => {
    const dir = await tempPlugins({ "auth-x": "auth" });
    const a = capture();
    const one = host({ pluginsDir: dir, importModule: a.importModule });
    await one.host.load(await discovered(one.host, "@quine/plugin-auth-x"));
    expect(a.seen["auth-x"]).toBe("fehlt");
    const b = capture();
    const two = host({ pluginsDir: dir, importModule: b.importModule, credentials: () => undefined });
    await two.host.load(await discovered(two.host, "@quine/plugin-auth-x"));
    expect(b.seen["auth-x"]).toBe("fehlt");
  });
});
