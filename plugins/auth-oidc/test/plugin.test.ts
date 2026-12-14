import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, parseManifest } from "@quine/core";
import type { AuthProvider } from "@quine/plugin-sdk";
import { FakeProvider, mint } from "./fake-provider.js";
import { CALLBACK, quiet } from "./helpers.js";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));

describe("quine-plugin.json", () => {
  it("Erweiterungspunkt auth; Netzfreigabe leer (der Host kommt aus issuer), genau zwei Secrets", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-auth-oidc", extensionPoint: "auth", displayName: "OIDC" });
    expect(manifest.permissions.network).toEqual([]);
    expect(manifest.permissions.secrets).toEqual(["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"]);
    expect(manifest.permissions.spawn).toBeUndefined();
    expect(manifest.permissions.filesystem).toBeUndefined();
  });

  it("Konfiguration: Standardwerte, gültige Werte, Ungültiges wird abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ issuer: "", usernameClaim: "preferred_username", groupsClaim: "groups", groupsScope: "", allowedUsers: [], allowedGroups: [] });
    const ok = { issuer: "https://id.example.org/realms/quine", allowedGroups: ["admins"], allowedUsers: ["alice"], caFile: "/data/ca.pem" };
    expect(v.validate(manifest, ok)).toMatchObject(ok);
    expect(v.validate(manifest, { issuer: "http://localhost:8080/realms/x" })).toMatchObject({ issuer: "http://localhost:8080/realms/x" });
    expect(v.validate(manifest, { issuer: "http://[::1]:8080" })).toMatchObject({ issuer: "http://[::1]:8080" });
    for (const bad of [{ issuer: "http://id.example.org" }, { issuer: "https://u:p@id.example.org" }, { issuer: "https://id.example.org/a?x=1" }, { issuer: "id.example.org" }, { allowedGroups: [""] }, { clientSecret: "x" }, { usernameClaim: "" }]) {
      expect(() => v.validate(manifest, bad), JSON.stringify(bad)).toThrow(ConfigError);
    }
  });
});

describe("Laden über den Plugin-Host", () => {
  const fakes: FakeProvider[] = [];
  afterEach(async () => {
    for (const f of fakes.splice(0)) await f.stop();
  });

  async function load(env: Record<string, string>, config: Record<string, unknown>) {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource(env), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-auth-oidc");
    if (!ours) throw new Error("Plugin nicht gefunden");
    return (await host.load(ours, config)).instance as AuthProvider;
  }

  it("liefert einen AuthProvider (redirect, Kennung oidc); ohne Issuer ist er nicht eingerichtet", async () => {
    const auth = await load({ OIDC_CLIENT_ID: "cid", OIDC_CLIENT_SECRET: "csec" }, {});
    expect(auth).toMatchObject({ id: "oidc", kind: "redirect", displayName: "Mit OIDC anmelden" });
    await expect(auth.start({ callbackUrl: CALLBACK })).rejects.toThrow(/nicht eingerichtet.*Issuer/);
  });

  it("ohne Secrets lädt das Plugin; erst start scheitert mit klarer Meldung", async () => {
    const fake = new FakeProvider();
    await fake.start();
    fakes.push(fake);
    const auth = await load({}, { issuer: fake.issuer });
    await expect(auth.start({ callbackUrl: CALLBACK })).rejects.toThrow(/OIDC_CLIENT_ID/);
  });

  it("voller Ablauf; fremde Secrets bleiben unerreichbar", async () => {
    const fake = new FakeProvider();
    await fake.start();
    fakes.push(fake);
    const auth = await load({ OIDC_CLIENT_ID: fake.clientId, OIDC_CLIENT_SECRET: fake.clientSecret, GITHUB_TOKEN: "fremd" }, { issuer: fake.issuer, groupsScope: "groups" });
    const r = await auth.start({ callbackUrl: CALLBACK });
    if (r.kind !== "redirect") throw new Error("redirect erwartet");
    expect(r.url).not.toContain(fake.clientSecret);
    expect(r.url).not.toContain("fremd");
    expect(new URL(r.url).searchParams.get("scope")).toBe("openid profile email groups");
    fake.answerWith(mint(fake.claims(r.state, { groups: ["admins"] }), { key: fake.keys[0]! }));
    const id = await auth.complete({ code: "c", state: r.state }, { callbackUrl: CALLBACK, expectedState: r.state });
    expect(id).toMatchObject({ provider: "oidc", subject: "user-1", login: "alice", groups: ["admins"] });
  });
});
