import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, parseManifest } from "@quine/core";
import type { Logger, ScmProvider } from "@quine/plugin-sdk";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const TOKEN = ["glpat", "p".repeat(20)].join("-");
const OTHER = ["anderes", "geheimnis"].join("_");

describe("quine-plugin.json", () => {
  it("Erweiterungspunkt scm; nur das Secret GITLAB_TOKEN, kein Spawn, feste Netzliste leer (der Host kommt aus baseUrl)", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-scm-gitlab", extensionPoint: "scm" });
    expect(manifest.permissions.secrets).toEqual(["GITLAB_TOKEN"]);
    expect(manifest.permissions.network).toEqual([]);
    expect(manifest.permissions.spawn).toBeUndefined();
  });

  it("Konfiguration: baseUrl (https; http nur localhost) und caFile; ohne Angabe gültig (Standard aus); nichts Unbekanntes, nie „TLS aus“", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({});
    expect(v.validate(manifest, { baseUrl: "https://gitlab.example.org", caFile: "/data/ca.pem" })).toEqual({ baseUrl: "https://gitlab.example.org", caFile: "/data/ca.pem" });
    expect(v.validate(manifest, { baseUrl: "http://localhost:3000" })).toEqual({ baseUrl: "http://localhost:3000" });
    for (const bad of [{ baseUrl: "http://gitlab.example.org" }, { baseUrl: "ftp://x" }, { baseUrl: "https://u:p@x.test" }, { baseUrl: "https://x.test/?a" }, { caFile: "" }, { insecure: true }, { rejectUnauthorized: false }, { token: "x" }]) {
      expect(() => v.validate(manifest, bad)).toThrow(ConfigError);
    }
  });
});

describe("Laden über den Plugin-Host", () => {
  async function load(env: Record<string, string>, config: Record<string, unknown>) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-scm-gitlab");
    if (!ours) throw new Error("Plugin nicht gefunden");
    return host.load(ours, config);
  }

  it("liefert einen ScmProvider mit der Kennung gitlab; alle SDK-Methoden sind da", async () => {
    const loaded = await load({ GITLAB_TOKEN: TOKEN }, { baseUrl: "https://gitlab.example.org" });
    const scm = loaded.instance as ScmProvider;
    expect(scm.id).toBe("gitlab");
    for (const m of ["getChecks", "getCommitChecks", "getCheckLog", "rerunFailedChecks", "listReviewFeedback", "mergePullRequest", "listPullRequestFiles", "deleteBranch", "listBranches"] as const) {
      expect(typeof scm[m]).toBe("function");
    }
    expect(await scm.cloneUrl("https://gitlab.example.org/a/b")).toBe("https://gitlab.example.org/a/b.git");
  });

  it("gitAuth liest nur GITLAB_TOKEN über den Host, andere Secrets bleiben unerreichbar", async () => {
    const loaded = await load({ GITLAB_TOKEN: TOKEN, GITHUB_TOKEN: OTHER }, { baseUrl: "https://gitlab.example.org" });
    const { env } = await (loaded.instance as ScmProvider).gitAuth("https://gitlab.example.org/a/b");
    expect(env["GIT_CONFIG_KEY_0"]).toBe("http.https://gitlab.example.org/.extraheader");
    expect(env["GIT_CONFIG_VALUE_0"]).toContain(Buffer.from(`oauth2:${TOKEN}`).toString("base64"));
    expect(JSON.stringify(env)).not.toContain(OTHER);
  });

  it("ohne Token oder ohne baseUrl lädt das Plugin trotzdem (Standard aus); erst der Aufruf scheitert mit klarer Meldung", async () => {
    const noToken = await load({}, { baseUrl: "https://gitlab.example.org" });
    await expect((noToken.instance as ScmProvider).gitAuth("https://gitlab.example.org/a/b")).rejects.toThrow(/GITLAB_TOKEN/);
    const noUrl = await load({ GITLAB_TOKEN: TOKEN }, {});
    await expect((noUrl.instance as ScmProvider).gitAuth("https://gitlab.example.org/a/b")).rejects.toThrow(/baseUrl/);
  });
});
