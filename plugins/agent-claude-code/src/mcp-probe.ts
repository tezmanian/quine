import type { McpServerSpec, Workspace } from "@quine/plugin-sdk";

/** Ein Werkzeug eines MCP-Servers (Antwort von `tools/list`) */
export interface McpToolInfo {
  name: string;
  /** Der Server meldet `annotations.readOnlyHint: true` (Angabe des fremden Servers, nicht geprüft) */
  readOnly: boolean;
}

export type McpProbeResult = { ok: true; tools: McpToolInfo[] } | { ok: false; error: string };

/**
 * Skript für `node -e` in der Sandbox: liest `{ spec, timeoutMs }` von stdin, spricht MCP (initialize, notifications/initialized, tools/list) über
 * Streamable HTTP oder stdio und schreibt genau eine JSON-Zeile `{ tools }` oder `{ error }` nach stdout. Eingaben (Kopfzeilen, Umgebung) stehen
 * nie auf der Befehlszeile und nie in der Ausgabe.
 */
export const PROBE_SCRIPT = String.raw`
const fs = require("fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const spec = input.spec;
const limit = input.timeoutMs || 20000;
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "quine-probe", version: "1" } } };
const READY = { jsonrpc: "2.0", method: "notifications/initialized" };
const LIST = (cursor) => ({ jsonrpc: "2.0", id: 2, method: "tools/list", params: cursor ? { cursor } : {} });
const out = (o) => { process.stdout.write(JSON.stringify(o) + "\n"); process.exit(0); };
const timer = setTimeout(() => out({ error: "Zeitüberschreitung" }), limit);
timer.unref && timer.unref();
const pick = (res) => ({ tools: (res.tools || []).map((t) => ({ name: String(t.name), readOnly: !!(t.annotations && t.annotations.readOnlyHint === true) })), next: res.nextCursor });
function fromSse(text, id) {
  let found;
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
    if (!data) continue;
    try { const m = JSON.parse(data); if (m.id === id) found = m; } catch (e) {}
  }
  return found;
}
async function http() {
  let sid;
  const post = async (body) => {
    const headers = Object.assign({ "content-type": "application/json", accept: "application/json, text/event-stream" }, spec.headers || {});
    if (sid) headers["mcp-session-id"] = sid;
    const r = await fetch(spec.url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(limit) });
    if (r.headers.get("mcp-session-id")) sid = r.headers.get("mcp-session-id");
    if (!r.ok) throw new Error("HTTP " + r.status);
    const text = await r.text();
    if (body.id === undefined) return undefined;
    const msg = (r.headers.get("content-type") || "").includes("text/event-stream") ? fromSse(text, body.id) : JSON.parse(text);
    if (!msg) throw new Error("Keine Antwort");
    if (msg.error) throw new Error("MCP-Fehler " + (msg.error.code || ""));
    return msg.result;
  };
  await post(INIT);
  await post(READY);
  const tools = [];
  let cursor;
  for (let i = 0; i < 20; i++) { const p = pick(await post(LIST(cursor))); tools.push(...p.tools); cursor = p.next; if (!cursor) break; }
  return tools;
}
function stdio() {
  return new Promise((resolve, reject) => {
    const cp = require("child_process");
    const child = cp.spawn(spec.command, spec.args || [], { env: Object.assign({}, process.env, spec.env || {}), stdio: ["pipe", "pipe", "ignore"] });
    child.on("error", (e) => reject(new Error("Start fehlgeschlagen: " + (e.code || "Fehler"))));
    child.on("exit", () => reject(new Error("Server beendet")));
    let buf = ""; const tools = [];
    const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch (e) { continue; }
        if (m.id === 1) { if (m.error) return reject(new Error("MCP-Fehler")); send(READY); send(LIST()); }
        else if (m.id === 2) {
          if (m.error) return reject(new Error("MCP-Fehler"));
          const p = pick(m.result || {}); tools.push(...p.tools);
          child.kill(); return resolve(tools);
        }
      }
    });
    send(INIT);
  });
}
(spec.kind === "http" ? http() : stdio()).then((tools) => out({ tools }), (e) => out({ error: String((e && e.message) || e).slice(0, 200) }));
`;

/** Entfernt Zeilenumbrüche und kürzt Fehlertexte fremder Server */
const clip = (s: string, n = 200): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Listet die Werkzeuge eines MCP-Servers in der Sandbox (ohne Agent-Lauf, ohne Modellkosten). `redact` ersetzt Geheimnisse in Fehlern.
 * Fehler und Zeitüberschreitung liefern `{ ok: false }` (nie eine Ausnahme).
 */
export async function probeMcpTools(ws: Workspace, spec: McpServerSpec, options: { timeoutMs?: number; redact?: (text: string) => string } = {}): Promise<McpProbeResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const redact = options.redact ?? ((t: string) => t);
  try {
    const proc = ws.spawn(["node", "-e", PROBE_SCRIPT], { stdin: JSON.stringify({ spec, timeoutMs: Math.max(1000, timeoutMs - 5000) }), timeoutMs });
    let last = "";
    for await (const line of proc.lines) if (line.trim() !== "") last = line;
    const { code } = await proc.wait();
    let parsed: { tools?: { name: string; readOnly: boolean }[]; error?: string } | undefined;
    try {
      parsed = JSON.parse(last) as typeof parsed;
    } catch {
      parsed = undefined;
    }
    if (parsed?.tools !== undefined) return { ok: true, tools: parsed.tools.slice(0, 500).map((t) => ({ name: String(t.name), readOnly: t.readOnly === true })) };
    return { ok: false, error: redact(clip(parsed?.error ?? `Prüfung fehlgeschlagen (Code ${code})`)) };
  } catch (error) {
    return { ok: false, error: redact(clip(error instanceof Error ? error.message : String(error))) };
  }
}
