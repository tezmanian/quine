import { afterEach, describe, expect, it, vi } from "vitest";
import { listen, type RunningServer } from "../src/server.js";
import { mcpSetup } from "./mcp-helpers.js";
import { UI_TOKEN, TOKEN } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const open: RunningServer[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

const get = (port: number, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}${path}`, { method, headers });

describe("eigener MCP-Port (Entscheidung 0032, Regel 8)", () => {
  it("ohne QUINE_MCP_PORT lauscht kein zweiter Port, und /mcp gibt es auf dem Hauptport nicht", async () => {
    const m = await mcpSetup();
    const server = await listen(m.h.quine, { port: 0, host: "127.0.0.1" });
    open.push(server);
    expect(server.mcpPort).toBeUndefined();
    const t = await m.token(m.ada);
    const r = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST", headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(r.status).toBe(404);
  });

  it("der MCP-Port bedient nur /mcp: alles andere ist 404", async () => {
    const m = await mcpSetup();
    const server = await listen(m.h.quine, { port: 0, host: "127.0.0.1", mcpPort: 0, mcpHost: "127.0.0.1" });
    open.push(server);
    const mcp = server.mcpPort as number;
    expect(mcp).toBeGreaterThan(0);
    expect(mcp).not.toBe(server.port);
    const auth = { authorization: `Bearer ${UI_TOKEN}` };
    for (const path of ["/health", "/api/projects", "/api/me", "/api/settings", "/worker/claim", "/events", "/", "/mcp/x", "/api/api-tokens"]) {
      for (const method of ["GET", "POST"]) {
        const res = await get(mcp, path, { ...auth, "x-quine-session": m.ada.session }, method);
        expect(res.status, `${method} ${path}`).toBe(404);
        const text = await res.text();
        expect(text).not.toContain("projects");
      }
    }
    expect((await get(mcp, "/worker/claim", { authorization: `Bearer ${TOKEN}` }, "POST")).status).toBe(404);
    // Der Hauptport bleibt unverändert
    expect((await get(server.port, "/health")).status).toBe(200);
    expect((await get(server.port, "/mcp", auth)).status).toBe(404);
  });

  it("/mcp auf dem MCP-Port: Schalter, Anmeldung und Werkzeuge über echtes HTTP", async () => {
    const m = await mcpSetup({}, false);
    const server = await listen(m.h.quine, { port: 0, host: "127.0.0.1", mcpPort: 0, mcpHost: "127.0.0.1" });
    open.push(server);
    const mcp = server.mcpPort as number;
    const t = await m.token(m.carol);
    const call = (token: string | undefined): Promise<Response> =>
      fetch(`http://127.0.0.1:${mcp}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    expect((await call(t.token)).status).toBe(404); // mcp.enabled aus
    await m.enable();
    expect((await call(undefined)).status).toBe(401);
    expect((await call(UI_TOKEN)).status).toBe(401);
    const ok = await call(t.token);
    expect(ok.status).toBe(200);
    const json = (await ok.json()) as { result: { tools: { name: string }[] } };
    expect(json.result.tools.map((x) => x.name)).toContain("list_projects");
  });

  it("beide Listener schließen sich beim Beenden", async () => {
    const m = await mcpSetup();
    const server = await listen(m.h.quine, { port: 0, host: "127.0.0.1", mcpPort: 0, mcpHost: "127.0.0.1" });
    const mcp = server.mcpPort as number;
    await server.close();
    await expect(get(mcp, "/mcp")).rejects.toThrow();
    await expect(get(server.port, "/health")).rejects.toThrow();
  });
});
