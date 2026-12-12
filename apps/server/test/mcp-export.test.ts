import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { setup } from "./helpers.js";
import { exportAll, runImport, upload } from "./import-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const KEY = "ab".repeat(32);
const VALUE = "ghp_supergeheimerwert1234567890abc";

describe("Export und Import der MCP-Server", () => {
  it("mcp.json wird ohne Geheimnisse mitgenommen; secrets.json und Werte nie im Archiv; Import prüft erneut", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/mcp.git" });
    await h.api("PUT", `/api/secrets/${p.id}/gh-token`, { value: VALUE });
    const put = await h.api("PUT", `/api/projects/${p.id}/mcp-servers/github`, {
      name: "GitHub",
      kind: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: "Bearer secret:gh-token" },
      network: ["api.githubcopilot.com"],
    });
    expect(put.status).toBe(200);
    await h.api("PUT", `/api/projects/${p.id}/mcp-servers/local`, { name: "Lokal", kind: "stdio", command: "uvx", args: ["tool"], env: { MODE: "fast", REF: "secret:gh-token" } });
    expect(existsSync(join(h.dataDir, "secrets.json"))).toBe(true);

    const archive = await exportAll(h, { projects: [{ id: p.id }] });
    const text = gunzipSync(archive).toString("utf8");
    expect(text).not.toContain(VALUE);
    expect(text).not.toContain("secrets.json");
    expect(text).not.toContain(readFileSync(join(h.dataDir, "secrets.json"), "utf8").match(/"data": "([^"]+)"/)?.[1] ?? "kein-treffer-xyz");
    const file = JSON.parse(text) as { projects: { mcpServers?: { id: string; headers?: Record<string, string> }[] }[] };
    expect(file.projects[0]?.mcpServers?.map((s) => s.id).sort()).toEqual(["github", "local"]);
    expect(file.projects[0]?.mcpServers?.find((s) => s.id === "github")?.headers).toEqual({ Authorization: "Bearer secret:gh-token" });

    // Import in ein anderes System ohne die Geheimnisse: Server kommen ausgeschaltet an; Werte gibt es dort nicht
    const target = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const up = await upload(target, archive);
    expect(up.status).toBe(200);
    expect((await runImport(target, (up.json as { importId: string }).importId, { projects: { [p.id]: "uebernehmen" } })).status).toBe(200);
    const imported = (await target.quine.storage.projects.list())[0];
    const servers = await target.quine.mcp.list(imported?.id ?? "");
    expect(servers.map((s) => [s.id, s.enabled]).sort()).toEqual([["github", false], ["local", false]]);
    expect(existsSync(join(target.dataDir, "secrets.json"))).toBe(false);
  });

  it("Import verwirft ungültige Server (privates Ziel ohne Markierung, Klartext-Token) und meldet sie", async () => {
    const h = await setup();
    const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/mcp2.git" });
    const archive = await exportAll(h, { projects: [{ id: p.id }] });
    const file = JSON.parse(gunzipSync(archive).toString("utf8")) as { projects: Record<string, unknown>[] };
    file.projects[0]!["mcpServers"] = [
      { id: "ok", name: "OK", kind: "stdio", command: "uvx" },
      { id: "privat", name: "P", kind: "http", url: "https://10.0.0.1/x", network: ["10.0.0.1"] },
      { id: "token", name: "T", kind: "stdio", command: "uvx", env: { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwx" } },
    ];
    const target = await setup();
    const up = await upload(target, gzipSync(JSON.stringify(file)));
    expect(up.status).toBe(200);
    const done = await runImport(target, (up.json as { importId: string }).importId, { projects: { [p.id]: "uebernehmen" } });
    expect(done.status).toBe(200);
    expect(done.json.skipped.filter((s) => s.kind === "mcp-server").map((s) => s.id).sort()).toEqual(["privat", "token"]);
    const imported = (await target.quine.storage.projects.list())[0];
    expect((await target.quine.mcp.list(imported?.id ?? "")).map((s) => s.id)).toEqual(["ok"]);
    expect(JSON.stringify(done.json)).not.toContain("ghp_abc");
  });
});
