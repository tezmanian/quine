import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import { READ_TOOLS_MARKER, allowedTools, buildClaudeArgs, mcpConfigJson } from "../src/args.js";
import { probeMcpTools } from "../src/mcp-probe.js";
import { describeCall } from "../src/tools.js";
import { BASE_ALLOWED_TOOLS } from "../src/tools.js";
import { StreamTranslator, parseMcpTool } from "../src/translate.js";
import { RUN_ID } from "./helpers.js";

/** Gefälschte Sandbox: führt `node -e` lokal aus */
function localWorkspace(): Workspace {
  return {
    spawn(cmd: string[], opts: { stdin?: string; timeoutMs?: number } = {}): SpawnedProcess {
      const child = spawn(cmd[0] as string, cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.end(opts.stdin ?? "");
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 30_000);
      const exit = new Promise<{ code: number | null }>((resolve) => child.on("close", (code) => (clearTimeout(timer), resolve({ code }))));
      async function* lines(): AsyncGenerator<string> {
        let buf = "";
        for await (const chunk of child.stdout) {
          buf += chunk;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            yield buf.slice(0, i);
            buf = buf.slice(i + 1);
          }
        }
        if (buf) yield buf;
      }
      return { lines: lines(), wait: () => exit, stderr: () => stderr, kill: async () => void child.kill() } as unknown as SpawnedProcess;
    },
  } as unknown as Workspace;
}

const TOOLS = [
  { name: "get_issue", annotations: { readOnlyHint: true } },
  { name: "create_issue", annotations: { readOnlyHint: false } },
  { name: "search" },
];

let server: Server;
let url: string;
let seenAuth: string | undefined;
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seenAuth = req.headers["authorization"] as string | undefined;
      if (req.headers["authorization"] !== "Bearer topsecret-token") return void res.writeHead(401).end();
      const msg = JSON.parse(body) as { id?: number; method: string };
      if (msg.id === undefined) return void res.writeHead(202).end();
      if (msg.method === "initialize") return void res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      // tools/list als SSE
      res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } })}\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(() => void server.close());

describe("MCP-Konfiguration und Werkzeugfilter", () => {
  const http = { kind: "http" as const, url: "https://mcp.example.test/x", headers: { Authorization: "Bearer abc12345" } };
  it("http-Server als { type: http, url, headers }, stdio unverändert", () => {
    const cfg = JSON.parse(mcpConfigJson({ gh: http, old: { command: "node", args: ["a"] }, st: { kind: "stdio", command: "x" } })) as { mcpServers: Record<string, unknown> };
    expect(cfg.mcpServers["gh"]).toEqual({ type: "http", url: http.url, headers: http.headers });
    expect(cfg.mcpServers["old"]).toEqual({ type: "stdio", command: "node", args: ["a"] });
    expect(cfg.mcpServers["st"]).toEqual({ type: "stdio", command: "x" });
  });
  it("ungültige http-URL abgewiesen", () => {
    expect(() => mcpConfigJson({ a: { kind: "http", url: "ftp://x" } })).toThrow(/http/);
    expect(() => mcpConfigJson({ a: { kind: "http", url: "kein url" } })).toThrow(/url/);
  });
  it("tools fehlt = mcp__<id>; list = mcp__<id>__<tool>; read = nur readOnly", () => {
    const servers = { a: { ...http }, b: { ...http, tools: ["x", "y z", "y"] }, c: { ...http, tools: [READ_TOOLS_MARKER] }, d: { ...http, tools: [READ_TOOLS_MARKER] } };
    expect(allowedTools(servers, [], { c: ["get_issue"] })).toEqual([...BASE_ALLOWED_TOOLS, "mcp__a", "mcp__b__x", "mcp__b__y", "mcp__c__get_issue"]);
  });
  it("Geheimnisse nie in der Befehlszeile", () => {
    const args = buildClaudeArgs({ runId: RUN_ID, mcpServers: { gh: http } }, "/tmp/x/mcp.json");
    expect(args.join(" ")).not.toContain("abc12345");
  });
  it("describeCall und Ereignisse nennen nur Server und Werkzeug", () => {
    expect(describeCall("mcp__gh__get_issue", { token: "geheim" })).toBe("MCP gh/get_issue");
    expect(parseMcpTool("mcp__gh__get_issue")).toEqual({ server: "gh", tool: "get_issue" });
    const t = new StreamTranslator({ workspace: "/w", redact: (x) => x });
    const call = t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "mcp__gh__get_issue", input: { token: "geheim" } }] } }));
    expect(JSON.stringify(call)).not.toContain("geheim");
    const res = t.feed(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "1", content: "x" }] } }));
    expect(res[0]).toMatchObject({ type: "message", text: expect.stringMatching(/^MCP gh\/get_issue: ok \(\d+ ms\)$/) });
  });
});

describe("Testaufruf (tools/list)", () => {
  it("http: Werkzeugliste mit readOnlyHint (SSE-Antwort), Kopfzeile kommt an", async () => {
    const r = await probeMcpTools(localWorkspace(), { kind: "http", url, headers: { Authorization: "Bearer topsecret-token" } }, { timeoutMs: 15_000 });
    expect(r).toEqual({ ok: true, tools: [{ name: "get_issue", readOnly: true }, { name: "create_issue", readOnly: false }, { name: "search", readOnly: false }] });
    expect(seenAuth).toBe("Bearer topsecret-token");
  });
  it("http: Fehler ohne Geheimnis in der Meldung", async () => {
    const r = await probeMcpTools(localWorkspace(), { kind: "http", url, headers: { Authorization: "Bearer falsch" } }, { timeoutMs: 15_000 });
    expect(r).toEqual({ ok: false, error: "HTTP 401" });
  });
  it("Server nicht erreichbar", async () => {
    const r = await probeMcpTools(localWorkspace(), { kind: "http", url: "http://127.0.0.1:1/x" }, { timeoutMs: 15_000 });
    expect(r.ok).toBe(false);
  });
  it("Zeitüberschreitung", async () => {
    const slow = createServer(() => undefined);
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    const u = `http://127.0.0.1:${(slow.address() as AddressInfo).port}/`;
    const r = await probeMcpTools(localWorkspace(), { kind: "http", url: u }, { timeoutMs: 6000 });
    slow.closeAllConnections();
    slow.close();
    expect(r.ok).toBe(false);
  }, 20_000);
  it("stdio: Werkzeugliste", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-"));
    const script = join(dir, "srv.js");
    await writeFile(script, `process.stdin.on("data",d=>{for(const l of String(d).split("\\n")){if(!l)continue;const m=JSON.parse(l);if(m.id===1)console.log(JSON.stringify({jsonrpc:"2.0",id:1,result:{}}));if(m.id===2)console.log(JSON.stringify({jsonrpc:"2.0",id:2,result:{tools:[{name:"a",annotations:{readOnlyHint:true}}]}}))}})`);
    const r = await probeMcpTools(localWorkspace(), { command: "node", args: [script] }, { timeoutMs: 15_000 });
    expect(r).toEqual({ ok: true, tools: [{ name: "a", readOnly: true }] });
  });
  it("Fehlertext wird maskiert", async () => {
    const r = await probeMcpTools(localWorkspace(), { kind: "http", url: "http://127.0.0.1:1/x" }, { timeoutMs: 15_000, redact: () => "MASKIERT" });
    expect(r).toEqual({ ok: false, error: "MASKIERT" });
  });
});
