import type { AgentTask } from "@quine/plugin-sdk";
import { MIN_SECRET_LENGTH, authSecrets, type NamedSecret } from "./secrets.js";

/**
 * Externe MCP-Server je Lauf (Entscheidung 0037, Baustein A). Der Server nennt im claim nur Namen und Hosts (`McpClaimInfo`); die Werte
 * (Kopfzeilen, Umgebung mit aufgelösten Geheimnissen) holt der Worker einmal je Lauf mit `POST /worker/jobs/:id/mcp` (`ResolvedMcpServer`),
 * hält sie nur im Speicher und gibt sie nur an das Agent-Plugin (`AgentTask.mcpServers`) weiter: nie ins Log, nie in `run-agent.json`, nie in
 * den Prompt. Alle Werte gelten zusätzlich als bekannte Secrets des Laufs (Maskierung im Live-Log, Prüfung vor dem Push).
 */

/** Marke in `McpServerSpec.tools`: nur Werkzeuge mit `readOnlyHint` (löst das Plugin auf; Wert gleich `READ_TOOLS_MARKER` des Plugins) */
export const READ_TOOLS = "@read";

export interface McpClaimInfo {
  id: string;
  name: string;
  kind: "stdio" | "http";
  tools: "read" | "list" | "all";
  network: string[];
  internal: boolean;
}

export interface ResolvedMcpServer {
  id: string;
  name: string;
  kind: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  tools: "read" | "list" | "all";
  toolNames?: string[];
  network: string[];
  internal: boolean;
}

// ---- Adressprüfung (Spiegel von apps/server/src/mcp-network.ts; der Worker prüft vor dem Start des Laufs noch einmal) ----

function ipv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4 || parts.some((p) => p === "")) return undefined;
  const nums: number[] = [];
  for (const p of parts) {
    const n = /^0[xX][0-9a-fA-F]+$/.test(p) ? Number.parseInt(p, 16) : /^0[0-7]+$/.test(p) ? Number.parseInt(p, 8) : /^(0|[1-9][0-9]*)$/.test(p) ? Number.parseInt(p, 10) : Number.NaN;
    if (!Number.isFinite(n)) return undefined;
    nums.push(n);
  }
  const last = nums[nums.length - 1] as number;
  const head = nums.slice(0, -1);
  if (head.some((n) => n > 255) || last >= 256 ** (4 - head.length)) return undefined;
  let value = last;
  head.forEach((n, i) => (value += n * 256 ** (3 - i)));
  return [Math.floor(value / 2 ** 24) % 256, Math.floor(value / 2 ** 16) % 256, Math.floor(value / 256) % 256, value % 256];
}

function privateV4(b: readonly number[]): boolean {
  const [a, c] = [b[0] as number, b[1] as number];
  return a === 0 || a === 127 || a === 10 || (a === 172 && c >= 16 && c <= 31) || (a === 192 && c === 168) || (a === 169 && c === 254) || (a === 100 && c >= 64 && c <= 127) || a >= 224;
}

function ipv6(host: string): number[] | undefined {
  let h = host.toLowerCase();
  const zone = h.indexOf("%");
  if (zone >= 0) h = h.slice(0, zone);
  const lastColon = h.lastIndexOf(":");
  if (h.includes(".") && lastColon >= 0) {
    const v4 = ipv4(h.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    h = `${h.slice(0, lastColon + 1)}${((v4[0] as number) * 256 + (v4[1] as number)).toString(16)}:${((v4[2] as number) * 256 + (v4[3] as number)).toString(16)}`;
  }
  const halves = h.split("::");
  if (halves.length > 2) return undefined;
  const side = (s: string): number[] | undefined => {
    if (s === "") return [];
    const out: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const left = side(halves[0] ?? "");
  const right = halves.length === 2 ? side(halves[1] ?? "") : [];
  if (left === undefined || right === undefined) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const fill = 8 - left.length - right.length;
  return fill < 1 ? undefined : [...left, ...new Array<number>(fill).fill(0), ...right];
}

/** Ist der Host kein öffentliches Ziel (localhost, privat, Link-Local, ULA, Metadaten, unklare Schreibweise)? */
export function isNonPublicHost(raw: string): boolean {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "" || host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.includes(":")) {
    const g = ipv6(host);
    if (g === undefined) return true;
    if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g[7] === 1)) return true;
    if (((g[0] as number) & 0xfe00) === 0xfc00 || ((g[0] as number) & 0xffc0) === 0xfe80) return true;
    const emb = (hi: number, lo: number): number[] => [hi >> 8, hi & 255, lo >> 8, lo & 255];
    if (g.slice(0, 6).every((x) => x === 0) || (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff)) return privateV4(emb(g[6] as number, g[7] as number));
    if (g[0] === 0x64 && g[1] === 0xff9b) return privateV4(emb(g[6] as number, g[7] as number));
    if (g[0] === 0x2002) return privateV4(emb(g[1] as number, g[2] as number));
    return false;
  }
  if (["metadata.google.internal", "metadata", "instance-data", "kubernetes.default.svc"].includes(host)) return true;
  if ([".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".home.arpa", ".svc", ".cluster.local"].some((s) => host.endsWith(s))) return true;
  const v4 = ipv4(host);
  if (v4 !== undefined) return privateV4(v4);
  if (/^[0-9][0-9a-fx.]*$/i.test(host)) return true;
  return !host.includes(".");
}

const hostOf = (entry: string): { host: string; wildcard: boolean } => (entry.startsWith("*.") ? { host: entry.slice(2), wildcard: true } : { host: entry, wildcard: false });

/**
 * Allowlist dieses Laufs: die bisherige plus die `network`-Hosts der zugeordneten, aktiven Server; Duplikate entfernt. Private Ziele ohne
 * interne Markierung und Platzhalter für private Namen werden nochmals verworfen. Gilt nur für diesen Lauf (neue Liste, `base` bleibt unverändert).
 */
export function allowlistFor(base: readonly string[], servers: readonly Pick<McpClaimInfo, "network" | "internal">[]): string[] {
  return allowlistWithSkipped(base, servers).allow;
}

export interface SkippedEntry {
  serverId: string;
  entry: string;
  reason: string;
}

// Spiegel von `normalizeAllowList` (plugins/sandbox-docker/src/validate.ts); der Vertragstest in mcp-run.test.ts hält beide gleich.
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const SANDBOX_HOST = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const SANDBOX_WILDCARD = new RegExp(`^\\*\\.${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);

/** Nimmt die Sandbox den (bereits kleingeschriebenen, ohne Punkt am Ende) Eintrag an? Keine IPs, kein localhost, keine Namen ohne Domain. */
export function sandboxAccepts(entry: string): boolean {
  const hasLetterTld = /[a-z]/.test(entry.slice(entry.lastIndexOf(".") + 1));
  return (SANDBOX_WILDCARD.test(entry) || SANDBOX_HOST.test(entry)) && hasLetterTld;
}

/**
 * Wie `allowlistFor`, meldet aber zusätzlich die verworfenen Einträge (mit Grund; nie Werte). Nur Einträge, die die Sandbox annimmt, kommen in
 * die Liste: sonst scheitert `sandbox.create` mit `invalid_input` und damit der ganze Lauf.
 */
export function allowlistWithSkipped(
  base: readonly string[],
  servers: readonly (Pick<McpClaimInfo, "network" | "internal"> & { id?: string })[],
): { allow: string[]; skipped: SkippedEntry[] } {
  const out = new Set(base.map((h) => h.trim()).filter((h) => h !== ""));
  const skipped: SkippedEntry[] = [];
  for (const s of servers) {
    const serverId = s.id ?? "";
    for (const entry of s.network) {
      const norm = entry.trim().toLowerCase().replace(/\.+$/, "");
      const { host, wildcard } = hostOf(norm);
      if (host === "" || /[^a-z0-9.:\-[\]]/.test(host) || (wildcard && (host.split(".").length < 2 || host.includes(":")))) {
        skipped.push({ serverId, entry, reason: "ungültige Schreibweise" });
        continue;
      }
      if (isNonPublicHost(host) && !s.internal) {
        skipped.push({ serverId, entry, reason: "nicht öffentliches Ziel ohne interne Markierung" });
        continue;
      }
      if (!sandboxAccepts(norm)) {
        skipped.push({ serverId, entry, reason: "von der Sandbox nicht unterstützt (IP-Adresse, localhost oder Name ohne Domain)" });
        continue;
      }
      out.add(norm);
    }
  }
  return { allow: [...out], skipped };
}

/** Hinweis fürs Live-Log bzw. den Testaufruf: nur Server und Host, nie Werte */
export function describeSkipped(skipped: readonly SkippedEntry[]): string[] {
  return skipped.map((s) => `MCP-Server ${s.serverId === "" ? "" : `${s.serverId}: `}Host ${JSON.stringify(s.entry.slice(0, 100))} nicht in der Allowlist (${s.reason})`);
}

/**
 * MCP-Server des Analyzer-Plugins (Entscheidung 0043, Baustein C) als Eintrag für `AgentTask.mcpServers`: ein stdio-Server ohne Umgebung (keine
 * Zugangsdaten) und nur mit Werkzeugen, die sich als nur lesend ausweisen (`readOnlyHint`). Der Name ist fest: `analyzer`.
 */
export const ANALYZER_SERVER_ID = "analyzer";
export function analyzerAgentServer(server: { command: string; args?: string[] | undefined }): AgentTask["mcpServers"] {
  return { [ANALYZER_SERVER_ID]: { kind: "stdio", command: server.command, ...(server.args === undefined ? {} : { args: [...server.args] }), tools: [READ_TOOLS] } };
}

/** `AgentTask.mcpServers` aus den aufgelösten Servern (nur für das Plugin): `read` = Marke, `list` = Namen, `all` = ohne `tools` */
export function toAgentServers(servers: readonly ResolvedMcpServer[]): AgentTask["mcpServers"] {
  const out: AgentTask["mcpServers"] = {};
  for (const s of servers) {
    const tools = s.tools === "read" ? { tools: [READ_TOOLS] } : s.tools === "list" ? { tools: [...(s.toolNames ?? [])] } : {};
    if (s.kind === "http") {
      if (s.url === undefined) continue;
      out[s.id] = { kind: "http", url: s.url, ...(s.headers === undefined ? {} : { headers: s.headers }), ...tools };
    } else {
      if (s.command === undefined) continue;
      out[s.id] = { kind: "stdio", command: s.command, ...(s.args === undefined ? {} : { args: s.args }), ...(s.env === undefined ? {} : { env: s.env }), ...tools };
    }
  }
  return out;
}

/** Alle Werte (Kopfzeilen, Umgebung) der Server als bekannte Secrets des Laufs, mit Kodierungen; Namen ohne Wert (`mcp:<id>:<feld>`) */
export function secretsOfServers(servers: readonly ResolvedMcpServer[]): NamedSecret[] {
  const record: Record<string, string> = {};
  for (const s of servers) {
    for (const [k, v] of Object.entries(s.headers ?? {})) if (v.length >= MIN_SECRET_LENGTH) record[`mcp:${s.id}:header:${k}`] = v;
    for (const [k, v] of Object.entries(s.env ?? {})) if (v.length >= MIN_SECRET_LENGTH) record[`mcp:${s.id}:env:${k}`] = v;
  }
  return authSecrets(record);
}

/** Zeile fürs Live-Log: Server und Hosts, nie Werte */
export function describeServers(servers: readonly Pick<McpClaimInfo, "id" | "kind" | "tools" | "network">[]): string {
  return `MCP-Server: ${servers.map((s) => `${s.id} (${s.kind}, Werkzeuge: ${s.tools}${s.network.length > 0 ? `, Hosts: ${s.network.join(", ")}` : ""})`).join("; ")}`;
}
