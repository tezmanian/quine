import type { PluginHost } from "@quine/core";
import { describe, expect, it } from "vitest";
import { ScmRegistry } from "../src/pull-requests.js";

/**
 * Die Konfiguration kommt aus `loaded.config`, also aus plugins.json (nur Admins); `checkRepo` liest nur `repoUrl` und diese geladene
 * Konfiguration. Ein Projekt- oder Repo-Eintrag kann `baseUrl` nicht setzen.
 */
function registry(config: Record<string, unknown>, withField = true): ScmRegistry {
  const loaded = {
    manifest: { extensionPoint: "scm", configSchema: { type: "object", properties: withField ? { baseUrl: { type: "string" } } : {} } },
    instance: { cloneUrl: async () => "https://clone" },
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

  it("http bleibt abgelehnt, auch für localhost; ohne baseUrl-Feld im configSchema zählt die Konfiguration nicht", async () => {
    await expect(registry({ baseUrl: "http://localhost:3000" }).checkRepo("p", "http://localhost:3000/o/r")).rejects.toMatchObject({ code: "invalid_repo_url" });
    await rejected(registry({ baseUrl: "https://git.example.org" }, false), "https://git.example.org/o/r");
  });
});
