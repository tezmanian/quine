import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { OIDC_PLUGIN, withOidcSettings } from "../src/oidc-config.js";
import { REGISTRY, type SettingDef } from "../src/settings.js";
import { pluginsDir, setup, tempDir } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const realPlugin = resolve(here, "..", "..", "..", "plugins", "auth-oidc");
const ISSUER = `https://${"id.example.org"}/realms/quine`;

/** Plugin-Ordner der Tests plus das gebaute Plugin auth-oidc */
function dirWithOidc(): string {
  const dir = pluginsDir(false);
  for (const name of ["quine-plugin.json", "package.json", "dist"]) cpSync(join(realPlugin, name), join(dir, "auth-oidc", name), { recursive: true });
  return dir;
}

function logger(): { log: Logger; warnings: { message: string; data: unknown }[] } {
  const warnings: { message: string; data: unknown }[] = [];
  const log: Logger = { debug() {}, info() {}, error() {}, warn: (message, data) => void warnings.push({ message, data }) };
  return { log, warnings };
}

function dataDirWith(files: { settings?: Record<string, unknown>; plugins?: Record<string, unknown> }): string {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  if (files.settings) writeFileSync(join(dir, "settings.json"), JSON.stringify({ global: files.settings, projects: {}, workers: {} }));
  if (files.plugins) writeFileSync(join(dir, "plugins.json"), JSON.stringify(files.plugins));
  return dir;
}

const SECRETS = { OIDC_CLIENT_ID: "cid-test", OIDC_CLIENT_SECRET: "csec-test" };

async function start(files: Parameters<typeof dataDirWith>[0], env: Record<string, string> = {}) {
  const { log, warnings } = logger();
  const h = await setup({ config: { dataDir: dataDirWith(files), uiToken: "t" }, env: { QUINE_PLUGINS_DIR: dirWithOidc(), ...env }, logger: log });
  return { h, warnings, config: h.quine.host.get(OIDC_PLUGIN)?.config };
}

describe("Einspeisung von auth.oidc.* in die Konfiguration von auth-oidc (Entscheidung 0044, Baustein B)", () => {
  it.skipIf(!existsSync(join(realPlugin, "dist")))("Einstellungen aus settings.json landen in ctx.config des Plugins", async () => {
    const { config } = await start({
      settings: { "auth.oidc.issuer": ISSUER, "auth.oidc.usernameClaim": "upn", "auth.oidc.groupsClaim": "roles", "auth.oidc.groupsScope": "groups" },
      plugins: { [OIDC_PLUGIN]: { allowedGroups: ["admins"], caFile: "/data/ca.pem" } },
    });
    expect(config).toMatchObject({ issuer: ISSUER, usernameClaim: "upn", groupsClaim: "roles", groupsScope: "groups", allowedGroups: ["admins"], caFile: "/data/ca.pem" });
  });

  it("ohne Einstellungen gelten plugins.json und die Standardwerte; leerer Issuer = nicht eingerichtet, kein Startfehler", async () => {
    const a = await start({});
    expect(a.config).toMatchObject({ issuer: "", usernameClaim: "preferred_username", groupsClaim: "groups", groupsScope: "" });
    expect(a.h.quine.host.get(OIDC_PLUGIN)).toBeDefined();
    const b = await start({ plugins: { [OIDC_PLUGIN]: { issuer: ISSUER, usernameClaim: "sub" } } });
    expect(b.config).toMatchObject({ issuer: ISSUER, usernameClaim: "sub" });
  });

  it("ein UI-Wert geht dem gleichen Schlüssel in plugins.json vor; Abweichung ergibt eine Warnung ohne Werte", async () => {
    const other = `https://${"alt.example.org"}`;
    const { config, warnings } = await start({ settings: { "auth.oidc.issuer": ISSUER }, plugins: { [OIDC_PLUGIN]: { issuer: other, groupsClaim: "roles" } } });
    expect(config).toMatchObject({ issuer: ISSUER, groupsClaim: "roles" });
    const w = warnings.filter((x) => x.message.includes("auth.oidc.issuer"));
    expect(w).toHaveLength(1);
    expect(JSON.stringify(warnings)).not.toContain(other);
    expect(JSON.stringify(warnings)).not.toContain(ISSUER);
    // gleicher Wert: keine Warnung
    const same = await start({ settings: { "auth.oidc.issuer": ISSUER }, plugins: { [OIDC_PLUGIN]: { issuer: ISSUER } } });
    expect(same.warnings.filter((x) => x.message.includes("auth.oidc"))).toHaveLength(0);
  });

  it("ein leerer UI-Wert für den Issuer überschreibt plugins.json nicht", async () => {
    const { config } = await start({ settings: { "auth.oidc.issuer": "" }, plugins: { [OIDC_PLUGIN]: { issuer: ISSUER } } });
    expect(config).toMatchObject({ issuer: ISSUER });
  });

  it("mit Issuer und beiden Secrets ist die OIDC-Anmeldung aktiv (Anbieter oidc), sonst nicht", async () => {
    const on = await start({ settings: { "auth.oidc.issuer": ISSUER } }, { ...SECRETS, QUINE_BOOTSTRAP_ADMIN: "root" });
    const providers = await on.h.api<{ id: string; kind: string }[]>("GET", "/api/auth/providers");
    expect(providers.json.map((p) => p.id)).toEqual(["oidc"]);
    expect(providers.json[0]).toMatchObject({ kind: "redirect" });

    const noIssuer = await start({}, { ...SECRETS, QUINE_BOOTSTRAP_ADMIN: "root" });
    expect((await noIssuer.h.api<unknown[]>("GET", "/api/auth/providers")).json).toEqual([]);

    const noSecrets = await start({ settings: { "auth.oidc.issuer": ISSUER } }, { QUINE_BOOTSTRAP_ADMIN: "root" });
    expect((await noSecrets.h.api<unknown[]>("GET", "/api/auth/providers")).json).toEqual([]);
  });
});

describe("withOidcSettings (Einheit)", () => {
  const fake = (values: Record<string, string>) => ({
    resolve: (def: SettingDef) => (def.key in values ? { value: values[def.key]!, source: "global" as const } : { value: def.default as string, source: "default" as const }),
  });
  const { log, warnings } = logger();

  it("setzt nur UI-Werte, lässt den Rest unverändert und verändert die Eingabe nicht", () => {
    const base = { allowedUsers: ["a"] };
    const out = withOidcSettings(base, fake({ "auth.oidc.groupsScope": "groups" }) as never, log, REGISTRY);
    expect(out).toEqual({ allowedUsers: ["a"], groupsScope: "groups" });
    expect(base).toEqual({ allowedUsers: ["a"] });
    expect(warnings).toHaveLength(0);
  });
});
