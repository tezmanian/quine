import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginHost } from "@quine/core";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { ScmRegistry } from "../src/pull-requests.js";
import { checkRepoConnection } from "../src/repo-check.js";

/**
 * Die Konfiguration kommt aus `loaded.config`, also aus plugins.json (nur Admins); `checkRepo` liest nur `repoUrl` und diese geladene
 * Konfiguration. Ein Projekt- oder Repo-Eintrag kann `baseUrl` nicht setzen.
 */
function registry(config: Record<string, unknown>, withField = true): ScmRegistry {
  const loaded = {
    manifest: { extensionPoint: "scm", configSchema: { type: "object", properties: withField ? { baseUrl: { type: "string" } } : {} } },
    instance: { cloneUrl: async () => "https://clone", gitAuth: async () => ({ env: {} }) },
    config,
    permissions: { network: [], spawn: [], secrets: [], filesystem: "none" },
  };
  return new ScmRegistry({ get: () => loaded } as unknown as PluginHost);
}

const rejected = (r: ScmRegistry, url: string) => expect(r.checkRepo("p", url)).rejects.toMatchObject({ code: "repo_host_not_allowed" });

describe("ScmRegistry.checkRepo mit baseUrl", () => {
  it("erlaubt den Host der konfigurierten baseUrl (auch mit Port)", async () => {
    await expect(registry({ baseUrl: "https://git.example.org" }).checkRepo("p", "https://git.example.org/o/r")).resolves.toBeUndefined();
    await expect(registry({ baseUrl: "https://Git.example.org:3000/sub" }).checkRepo("p", "https://git.example.org:3000/o/r")).resolves.toBeUndefined();
  });

  it("lehnt fremde Hosts, Subdomains, anderen Port und Wildcards ab", async () => {
    const r = registry({ baseUrl: "https://git.example.org" });
    await rejected(r, "https://evil.test/o/r");
    await rejected(r, "https://sub.git.example.org/o/r");
    await rejected(r, "https://git.example.org:8443/o/r");
    await rejected(registry({ baseUrl: "https://git.example.org:3000" }), "https://git.example.org/o/r");
  });

  it("ohne baseUrl oder bei ungültiger baseUrl bleibt alles abgelehnt", async () => {
    await rejected(registry({}), "https://git.example.org/o/r");
    await rejected(registry({ baseUrl: "kaputt" }), "https://kaputt/o/r");
    await rejected(registry({ baseUrl: "https://u:p@git.example.org" }), "https://git.example.org/o/r");
  });

  it("ein Repo-Eintrag mit eigener baseUrl setzt die Freigabe nicht (Repo-Prüfung und Registry)", async () => {
    const r = registry({ baseUrl: "https://git.example.org" });
    const git = async () => `${"a".repeat(40)}\trefs/heads/main\n`;
    const deps = { scmFor: (n: string) => r.get(n), checkRepo: (p: string, u: string) => r.checkRepo(p, u), git };
    // zusätzliche Felder (baseUrl) im Repo-Eintrag werden ignoriert
    const evil = { id: "x", scmPlugin: "p", repoUrl: "https://evil.test/o/r", baseUrl: "https://evil.test" } as Parameters<typeof checkRepoConnection>[1];
    expect(await checkRepoConnection(deps, evil)).toMatchObject({ ok: false, code: "host_not_allowed" });
    expect(await checkRepoConnection(deps, { id: "y", scmPlugin: "p", repoUrl: "https://git.example.org/o/r" })).toMatchObject({ ok: true });
    // zusätzlicher Parameter an checkRepo (z. B. Projekt-baseUrl) ändert nichts
    const call = r.checkRepo as unknown as (p: string, u: string, extra: unknown) => Promise<void>;
    await expect(call.call(r, "p", "https://evil.test/o/r", { baseUrl: "https://evil.test" })).rejects.toMatchObject({ code: "repo_host_not_allowed" });
    // ohne Admin-Konfiguration bleibt die Freigabe aus
    await expect(checkRepoConnection({ ...deps, scmFor: (n) => registry({}).get(n), checkRepo: (p, u) => registry({}).checkRepo(p, u) }, evil)).resolves.toMatchObject({ ok: false, code: "host_not_allowed" });
  });

  it("http bleibt abgelehnt, auch für localhost; ohne baseUrl-Feld im configSchema zählt die Konfiguration nicht", async () => {
    await expect(registry({ baseUrl: "http://localhost:3000" }).checkRepo("p", "http://localhost:3000/o/r")).rejects.toMatchObject({ code: "invalid_repo_url" });
    await rejected(registry({ baseUrl: "https://git.example.org" }, false), "https://git.example.org/o/r");
  });
});

describe("gitlab: Host aus baseUrl (Manifest scm-gitlab), Kurzname", () => {
  const manifest = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../plugins/scm-gitlab/quine-plugin.json"), "utf8")) as { configSchema: unknown };
  function gitlab(config: Record<string, unknown>): ScmRegistry {
    const loaded = {
      manifest: { extensionPoint: "scm", configSchema: manifest.configSchema },
      instance: { cloneUrl: async () => "https://clone", gitAuth: async () => ({ env: {} }) },
      config,
      permissions: { network: [], spawn: [], secrets: [], filesystem: "none" },
    };
    return new ScmRegistry({ get: () => loaded } as unknown as PluginHost);
  }

  it("erlaubt den Host der baseUrl auch für verschachtelte Gruppen, sonst nichts", async () => {
    const r = gitlab({ baseUrl: "https://gitlab.example.org" });
    await expect(r.checkRepo("p", "https://gitlab.example.org/gruppe/untergruppe/projekt")).resolves.toBeUndefined();
    await rejected(r, "https://gitlab.com/gruppe/projekt");
    await rejected(gitlab({}), "https://gitlab.example.org/gruppe/projekt");
  });

  it("QUINE_REPO_SCM=gitlab wird zum Plugin @quine/plugin-scm-gitlab", () => {
    expect(loadConfig({ QUINE_REPO_SCM: "gitlab", QUINE_DATA_DIR: mkdtempSync(join(tmpdir(), "quine-cfg-")) }).config.quineRepoScm).toBe("@quine/plugin-scm-gitlab");
  });
});
