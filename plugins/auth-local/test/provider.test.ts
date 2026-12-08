import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigValidator, PluginHost, parseManifest } from "@quine/core";
import type { CredentialCheck, Logger } from "@quine/plugin-sdk";
import factory, { LocalAuthProvider } from "../src/index.js";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const HASH = "$scrypt$ln=17,r=8,p=1$c2FsdA$aGFzaA";

const check: CredentialCheck = {
  async verify(login, password) {
    return login === "ada" && password === "richtiges-passwort" ? { subject: "u1", login: "ada", name: "Ada", mustChange: false } : undefined;
  },
};

describe("Provider", () => {
  it("start liefert ein Formular mit login und password", async () => {
    const p = new LocalAuthProvider(check);
    expect(p.kind).toBe("form");
    expect(p.id).toBe("local");
    const result = await p.start();
    expect(result).toEqual({
      kind: "form",
      fields: [
        { name: "login", label: "Benutzer", type: "text" },
        { name: "password", label: "Passwort", type: "password" },
      ],
    });
  });

  it("complete liefert die Identität des Servers", async () => {
    const p = new LocalAuthProvider(check);
    expect(await p.complete({ login: "ada", password: "richtiges-passwort" })).toEqual({ provider: "local", subject: "u1", login: "ada", name: "Ada" });
  });

  it.each([
    { login: "ada", password: "falsch" },
    { login: "unbekannt", password: "richtiges-passwort" },
    { login: "", password: "x" },
    { login: "ada" },
    {},
  ])("ungültige Daten %j: immer dieselbe Meldung", async (input) => {
    const p = new LocalAuthProvider(check);
    await expect(p.complete(input as Record<string, string>)).rejects.toThrow(/^Benutzer oder Passwort falsch$/);
  });

  it("Meldungen enthalten weder Hash noch Passwort", async () => {
    const p = new LocalAuthProvider({ verify: async () => undefined });
    const error = await p.complete({ login: "ada", password: HASH }).catch((e: unknown) => e);
    expect(String(error)).not.toContain(HASH);
  });
});

describe("Fabrik", () => {
  const ctx = { config: {}, secrets: async () => undefined, log: quiet, events: { emit() {} } };
  it("ohne ctx.credentials schlägt sie verständlich fehl", () => {
    expect(() => factory(ctx)).toThrow(/ctx\.credentials/);
  });
  it("mit ctx.credentials liefert sie den Provider", () => {
    expect(factory({ ...ctx, credentials: check })).toBeInstanceOf(LocalAuthProvider);
  });
  it("über den Plugin-Host bekommt das auth-Plugin credentials", async () => {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), logger: () => quiet, credentials: () => check });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-auth-local");
    if (!ours) throw new Error("Plugin nicht gefunden");
    const loaded = await host.load(ours, { enabled: true });
    expect((loaded.instance as LocalAuthProvider).kind).toBe("form");
  });
});

describe("quine-plugin.json", () => {
  it("auth ohne Secrets und ohne Netz", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-auth-local", extensionPoint: "auth" });
    expect(manifest.permissions.secrets ?? []).toEqual([]);
    expect(manifest.permissions.network ?? []).toEqual([]);
    expect(manifest.permissions.spawn).toBeUndefined();
    expect(manifest.permissions.filesystem).toBeUndefined();
  });
  it("enabled ist standardmäßig aus", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ enabled: false, allowedUsers: [], allowedGroups: [] });
    expect(v.validate(manifest, { enabled: true })).toMatchObject({ enabled: true });
  });
});
