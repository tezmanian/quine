import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, parseManifest } from "@quine/core";
import type { Logger, TrackerProvider } from "@quine/plugin-sdk";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const TOKEN = ["gitlab", "plugin", "test", "token"].join("_");

describe("quine-plugin.json", () => {
  it("Erweiterungspunkt tracker; nur das Secret GITLAB_TOKEN; feste Netzliste leer (der Host kommt aus baseUrl)", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-tracker-gitlab-issues", extensionPoint: "tracker" });
    expect(manifest.permissions.secrets).toEqual(["GITLAB_TOKEN"]);
    expect(manifest.permissions.network).toEqual([]);
  });

  it("Konfiguration: Standard leer (aus); baseUrl, caFile, approvers, requesters, botLogins; Unbekanntes und ungültige Logins werden abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ approvers: [], requesters: [], botLogins: [] });
    expect(v.validate(manifest, { baseUrl: "https://gitlab.example.org", approvers: ["anna", "b.c"], botLogins: ["ci-bot"] })).toMatchObject({ baseUrl: "https://gitlab.example.org", approvers: ["anna", "b.c"], botLogins: ["ci-bot"] });
    for (const bad of [{ baseUrl: "http://git.example.org" }, { approvers: ["-x"] }, { requesters: ["a b"] }, { insecure: true }, { token: "x" }]) expect(() => v.validate(manifest, bad)).toThrow(ConfigError);
  });
});

describe("Laden über den Plugin-Host", () => {
  async function load(env: Record<string, string>, config: Record<string, unknown>) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-tracker-gitlab-issues");
    if (!ours) throw new Error("Plugin nicht gefunden");
    return host.load(ours, config);
  }

  it("liefert einen TrackerProvider mit der Kennung gitlab-issues, mit allen optionalen Methoden außer parseWebhook", async () => {
    const t = (await load({ GITLAB_TOKEN: TOKEN }, { baseUrl: "https://gitlab.example.org", approvers: ["anna"] })).instance as TrackerProvider & { approvers: string[] };
    expect(t.id).toBe("gitlab-issues");
    expect(t.approvers).toEqual(["anna"]);
    for (const m of ["listIssues", "comment", "setStatus", "link", "listComments", "listLabelEvents", "listBlockers"] as const) expect(typeof t[m]).toBe("function");
    expect(t.parseWebhook).toBeUndefined();
  });

  it("ohne Token oder baseUrl lädt das Plugin trotzdem; erst der Aufruf scheitert mit klarer Meldung (Token wird erst dann gelesen)", async () => {
    const noToken = (await load({}, { baseUrl: "https://gitlab.example.org" })).instance as TrackerProvider;
    await expect(noToken.comment("a/b#1", "x")).rejects.toThrow(/GITLAB_TOKEN/);
    const noUrl = (await load({ GITLAB_TOKEN: TOKEN }, {})).instance as TrackerProvider;
    await expect(noUrl.comment("a/b#1", "x")).rejects.toThrow(/baseUrl/);
  });
});
