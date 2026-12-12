import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";
import { hasTokenPattern } from "./agents.js";
import { checkNetwork, networkEntryHost, nonPublicReason, normalizeHost } from "./mcp-network.js";
import { GLOBAL_SCOPE, SECRET_NAME_PATTERN, type SecretsVault } from "./secrets-vault.js";

/**
 * Externe MCP-Server je Projekt (Entscheidung 0037, Baustein A): `<dataDir>/projects/<id>/mcp.json`, globale Vorlagen in
 * `<dataDir>/mcp-templates.json`. Nur der Server schreibt (atomar, serialisiert). Die Dateien enthalten nie Geheimnisse, nur Verweise
 * `secret:<name>`; die Werte liegen im Tresor (`secrets-vault.ts`) und werden nur je Lauf an den Worker abgegeben.
 */

export const MCP_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
export const MAX_SERVERS_PER_PROJECT = 10;
export const MAX_SERVERS_PER_AGENT = 5;
export const MAX_TEMPLATES = 30;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const SECRET_REF = /^((?:Bearer|Basic|Token) )?secret:([A-Za-z0-9_.-]{1,60})$/;
const SENSITIVE_NAME = /token|secret|password|passwd|api[_-]?key|auth|credential|cookie|private/i;
const MIN_PLAIN_SECRET = 8;

/** Name des Geheimnisses, wenn der Wert ein Verweis ist (`secret:<name>`, auch mit Präfix `Bearer `) */
export function secretRefOf(value: string): { prefix: string; name: string } | undefined {
  const m = SECRET_REF.exec(value);
  return m === null ? undefined : { prefix: m[1] ?? "", name: m[2] as string };
}

const mapOf = z.record(z.string().max(128), z.string().max(4000));

export const mcpServerSchema = z
  .object({
    id: z.string().regex(MCP_ID_PATTERN, "id: 1 bis 40 Zeichen aus a-z, 0-9 und -"),
    name: z.string().trim().min(1).max(80),
    kind: z.enum(["stdio", "http"]),
    command: z.string().max(200).optional(),
    args: z.array(z.string().max(500)).max(30).optional(),
    url: z.string().max(500).optional(),
    headers: mapOf.optional(),
    env: mapOf.optional(),
    /** `read` (Standard): nur als lesend gemeldete Werkzeuge; `list`: die Namen in `toolNames`; `all`: alle */
    tools: z.enum(["read", "list", "all"]).default("read"),
    toolNames: z.array(z.string().max(128)).max(100).optional(),
    network: z.array(z.string().max(200)).max(20).default([]),
    enabled: z.boolean().default(true),
    /** Ein Admin hat das Ziel (localhost, privates Netz, Quine-Server) ausdrücklich als intern markiert */
    internal: z.boolean().default(false),
  })
  .strict();
export type McpServer = z.infer<typeof mcpServerSchema>;

export interface ValidationContext {
  /** Namen der vorhandenen Geheimnisse des Geltungsbereichs */
  secretNames: ReadonlySet<string>;
  quineHosts: readonly string[];
  /** Verweise müssen existieren (bei aktiven Servern) */
  requireSecrets: boolean;
}

/** Alle Probleme eines Servers (leer = in Ordnung); Meldungen enthalten nie Werte von Kopfzeilen oder Umgebung */
export function validateServer(server: McpServer, ctx: ValidationContext): string[] {
  const problems: string[] = [];
  const text = (label: string, value: string): void => {
    if (hasTokenPattern(value)) problems.push(`${label}: enthält ein Muster, das wie ein Zugangsdatum aussieht (stattdessen secret:<name> verwenden)`);
  };
  if (server.kind === "stdio") {
    if (server.command === undefined || !/^[A-Za-z0-9_./@:+-]{1,200}$/.test(server.command)) problems.push("command: Befehl ohne Leerzeichen und Sonderzeichen erforderlich");
    for (const f of ["url", "headers"] as const) if (server[f] !== undefined) problems.push(`${f}: nur bei kind=http`);
    for (const a of server.args ?? []) text("args", a);
  } else {
    for (const f of ["command", "args", "env"] as const) if (server[f] !== undefined) problems.push(`${f}: nur bei kind=stdio`);
    problems.push(...validateUrl(server, ctx));
  }
  for (const [label, map] of [["headers", server.headers], ["env", server.env]] as const) {
    for (const [name, value] of Object.entries(map ?? {})) {
      if (label === "headers" && !/^[A-Za-z0-9-]{1,64}$/.test(name)) problems.push("headers: ungültiger Kopfzeilenname");
      if (label === "env" && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) problems.push("env: ungültiger Name");
      const ref = secretRefOf(value);
      if (ref !== undefined) {
        if (ctx.requireSecrets && !ctx.secretNames.has(ref.name)) problems.push(`${label} ${name}: unbekanntes Geheimnis ${ref.name}`);
        continue;
      }
      if (/secret:/i.test(value)) problems.push(`${label} ${name}: Verweis muss die Form secret:<name> haben (Name aus A-Z, a-z, 0-9, _, ., -)`);
      else if (hasTokenPattern(value) || (SENSITIVE_NAME.test(name) && value.length >= MIN_PLAIN_SECRET)) {
        problems.push(`${label} ${name}: Zugangsdaten gehören in den Tresor; hier nur secret:<name>`);
      }
    }
  }
  if (server.tools === "list" && (server.toolNames === undefined || server.toolNames.length === 0)) problems.push("toolNames: bei tools=list mindestens ein Werkzeugname");
  if (server.tools !== "list" && server.toolNames !== undefined && server.toolNames.length > 0) problems.push("toolNames: nur bei tools=list");
  for (const t of server.toolNames ?? []) if (!TOOL_NAME.test(t)) problems.push("toolNames: ungültiger Werkzeugname");
  for (const p of checkNetwork(server.network, { internal: server.internal, quineHosts: ctx.quineHosts })) problems.push(`network ${p.entry}: ${p.reason}`);
  return problems;
}

function validateUrl(server: McpServer, ctx: ValidationContext): string[] {
  if (server.url === undefined || server.url === "") return ["url: bei kind=http erforderlich"];
  let url: URL;
  try {
    url = new URL(server.url);
  } catch {
    return ["url: ungültige Adresse"];
  }
  const problems: string[] = [];
  if (url.protocol !== "https:" && !(url.protocol === "http:" && server.internal)) problems.push("url: nur https (http nur bei als intern markierten Servern)");
  if (url.username !== "" || url.password !== "") problems.push("url: keine Zugangsdaten in der Adresse (Kopfzeile mit secret:<name> verwenden)");
  if (hasTokenPattern(server.url) || /[?&](?:token|key|api_?key|access_token|secret)=/i.test(server.url)) problems.push("url: Zugangsdaten gehören nicht in die Adresse");
  const reason = nonPublicReason(url.hostname, ctx.quineHosts);
  if (reason !== undefined && !server.internal) problems.push(`url: ${reason}: nur erlaubt, wenn ein Admin den Server als intern markiert`);
  const host = normalizeHost(url.hostname);
  if (!server.network.some((entry) => hostCovers(entry, host))) problems.push(`network: muss den Host der URL enthalten (${host})`);
  return problems;
}

/** Deckt der `network`-Eintrag den Host ab (genau oder `*.domain` für Unterdomänen)? */
export function hostCovers(entry: string, host: string): boolean {
  const parsed = networkEntryHost(entry);
  if (parsed === undefined) return false;
  return parsed.wildcard ? host.endsWith(`.${parsed.host}`) : host === parsed.host;
}

/** Hosts der Allowlist (ohne Duplikate) aus den aktiven Servern; private Ziele ohne interne Markierung bleiben draußen */
export function networkHostsOf(servers: readonly Pick<McpServer, "network" | "enabled" | "internal">[], quineHosts: readonly string[] = []): string[] {
  const out = new Set<string>();
  for (const s of servers) {
    if (!s.enabled) continue;
    for (const entry of s.network) {
      if (checkNetwork([entry], { internal: s.internal, quineHosts }).length > 0) continue;
      const p = networkEntryHost(entry);
      if (p !== undefined) out.add(p.wildcard ? `*.${p.host}` : p.host);
    }
  }
  return [...out];
}

/**
 * Form eines Servers für den Export: Verweise `secret:<name>` bleiben, Klartextwerte in Kopfzeilen entfallen, in `env` bleiben nur
 * unverdächtige Werte (kein Zugangsdaten-Muster, kein verdächtiger Name). Werte aus dem Tresor sind nie in der Datei.
 */
export function exportableServer(server: McpServer): McpServer {
  const keep = (map: Record<string, string> | undefined, headers: boolean): Record<string, string> | undefined => {
    if (map === undefined) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(map)) {
      if (secretRefOf(v) !== undefined) out[k] = v;
      else if (!headers && !hasTokenPattern(v) && !(SENSITIVE_NAME.test(k) && v.length >= MIN_PLAIN_SECRET)) out[k] = v;
    }
    return out;
  };
  const { headers, env, ...rest } = server;
  const h = keep(headers, true);
  const e = keep(env, false);
  return { ...rest, ...(h === undefined ? {} : { headers: h }), ...(e === undefined ? {} : { env: e }) };
}

const fileSchema = z.object({ version: z.literal(1).default(1), servers: z.array(mcpServerSchema).default([]) });

export class McpProblem extends Error {
  constructor(
    readonly code: "invalid" | "not_found" | "conflict" | "limit",
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = "McpProblem";
  }
}

/** Server, wie der Worker ihn je Lauf bekommt: Geheimnisse sind aufgelöst. Nie loggen, nie speichern. */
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

/** Was die Claim-Antwort vom Server nennt: nie Werte */
export interface McpClaimServer {
  id: string;
  name: string;
  kind: "stdio" | "http";
  tools: "read" | "list" | "all";
  network: string[];
  internal: boolean;
}

const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export class McpStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; vault: SecretsVault; quineHosts: readonly string[]; log: Logger }) {}

  private projectFile(projectId: string): string {
    if (!SAFE_PROJECT_ID.test(projectId)) throw new McpProblem("invalid", "Ungültige Projektkennung");
    return join(this.deps.dataDir, "projects", projectId, "mcp.json");
  }
  private get templateFile(): string {
    return join(this.deps.dataDir, "mcp-templates.json");
  }

  private async read(file: string): Promise<McpServer[]> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("MCP-Datei konnte nicht gelesen werden; es gilt: leer");
      return [];
    }
    try {
      return fileSchema.parse(JSON.parse(text)).servers;
    } catch {
      this.deps.log.warn("MCP-Datei ist beschädigt und wird ignoriert; es gilt: leer");
      return [];
    }
  }

  private async write(file: string, servers: McpServer[]): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, servers }, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async context(scope: string, server: McpServer): Promise<ValidationContext> {
    const names = (await this.deps.vault.list(scope)).map((s) => s.name);
    return { secretNames: new Set(names), quineHosts: this.deps.quineHosts, requireSecrets: server.enabled };
  }

  private async check(scope: string, input: unknown): Promise<McpServer> {
    const parsed = mcpServerSchema.safeParse(input);
    if (!parsed.success) throw new McpProblem("invalid", "Ungültiger MCP-Server", parsed.error.issues.map((i) => `${i.path.join(".") || "server"}: ${i.message}`));
    const problems = validateServer(parsed.data, await this.context(scope, parsed.data));
    if (problems.length > 0) throw new McpProblem("invalid", "Ungültiger MCP-Server", problems);
    return parsed.data;
  }

  // ---- Projekt ------------------------------------------------------------

  list(projectId: string): Promise<McpServer[]> {
    return this.read(this.projectFile(projectId));
  }

  /** Legt an oder ersetzt (nach `id`); höchstens 10 je Projekt */
  async put(projectId: string, input: unknown): Promise<McpServer> {
    const server = await this.check(projectId, input);
    return this.serialize(async () => {
      const file = this.projectFile(projectId);
      const all = await this.read(file);
      const next = all.filter((s) => s.id !== server.id);
      if (next.length >= MAX_SERVERS_PER_PROJECT) throw new McpProblem("limit", `Höchstens ${MAX_SERVERS_PER_PROJECT} MCP-Server je Projekt`);
      await this.write(file, [...next, server]);
      return server;
    });
  }

  /** Entfernt einen Server; `assigned` (Agenten, denen er zugeordnet ist) verhindert das Löschen */
  async remove(projectId: string, id: string, assigned: readonly string[] = []): Promise<void> {
    if (assigned.length > 0) throw new McpProblem("conflict", `Der Server ist noch Agenten zugeordnet: ${assigned.join(", ")}`);
    await this.serialize(async () => {
      const file = this.projectFile(projectId);
      const all = await this.read(file);
      if (!all.some((s) => s.id === id)) throw new McpProblem("not_found", `MCP-Server ${id} nicht gefunden`);
      await this.write(file, all.filter((s) => s.id !== id));
    });
  }

  /** Ersetzt die ganze Liste (Import); jeder Server wird geprüft */
  async replaceAll(projectId: string, inputs: unknown[]): Promise<McpServer[]> {
    if (inputs.length > MAX_SERVERS_PER_PROJECT) throw new McpProblem("limit", `Höchstens ${MAX_SERVERS_PER_PROJECT} MCP-Server je Projekt`);
    const servers: McpServer[] = [];
    for (const input of inputs) servers.push(await this.check(projectId, input));
    if (new Set(servers.map((s) => s.id)).size !== servers.length) throw new McpProblem("invalid", "Kennungen mehrfach vergeben");
    await this.serialize(() => this.write(this.projectFile(projectId), servers));
    return servers;
  }

  /**
   * Import (Entscheidung 0037, Abschnitt 1): jeder Eintrag wird wie beim Speichern geprüft (Schema, Adressprüfung). Verweise auf Geheimnisse,
   * die es im Zielsystem nicht gibt, schalten den Server aus (die Werte kommen nie mit); ungültige Einträge werden gemeldet und übersprungen.
   */
  async importServers(projectId: string, inputs: readonly unknown[]): Promise<{ saved: McpServer[]; skipped: { id: string; problems: string[] }[] }> {
    const have = new Set((await this.deps.vault.list(projectId)).map((s) => s.name));
    const saved: McpServer[] = [];
    const skipped: { id: string; problems: string[] }[] = [];
    for (const input of inputs.slice(0, 50)) {
      const idOf = String((input as { id?: unknown } | null)?.id ?? "?").slice(0, 40);
      const parsed = mcpServerSchema.safeParse(input);
      if (!parsed.success) {
        skipped.push({ id: idOf, problems: parsed.error.issues.map((i) => `${i.path.join(".") || "server"}: ${i.message}`) });
        continue;
      }
      const refs = [...Object.values(parsed.data.headers ?? {}), ...Object.values(parsed.data.env ?? {})].map((v) => secretRefOf(v)?.name).filter((n): n is string => n !== undefined);
      const server: McpServer = { ...parsed.data, enabled: parsed.data.enabled && refs.every((n) => have.has(n)) };
      const problems = validateServer(server, { secretNames: have, quineHosts: this.deps.quineHosts, requireSecrets: false });
      if (problems.length > 0 || saved.some((s) => s.id === server.id) || saved.length >= MAX_SERVERS_PER_PROJECT) skipped.push({ id: server.id, problems: problems.length > 0 ? problems : ["doppelt oder über der Grenze"] });
      else saved.push(server);
    }
    if (saved.length > 0) await this.serialize(() => this.write(this.projectFile(projectId), saved));
    return { saved, skipped };
  }

  // ---- Vorlagen -------------------------------------------------------------

  templates(): Promise<McpServer[]> {
    return this.read(this.templateFile);
  }

  async putTemplate(input: unknown): Promise<McpServer> {
    const server = await this.check(GLOBAL_SCOPE, input);
    return this.serialize(async () => {
      const next = (await this.read(this.templateFile)).filter((s) => s.id !== server.id);
      if (next.length >= MAX_TEMPLATES) throw new McpProblem("limit", `Höchstens ${MAX_TEMPLATES} Vorlagen`);
      await this.write(this.templateFile, [...next, server]);
      return server;
    });
  }

  async removeTemplate(id: string): Promise<void> {
    await this.serialize(async () => {
      const all = await this.read(this.templateFile);
      if (!all.some((s) => s.id === id)) throw new McpProblem("not_found", `Vorlage ${id} nicht gefunden`);
      await this.write(this.templateFile, all.filter((s) => s.id !== id));
    });
  }

  /**
   * Übernimmt eine Vorlage ins Projekt (Kopie, danach unabhängig). Geheimnisse gelten je Projekt: Fehlen die referenzierten im Projekt,
   * wird der Server ausgeschaltet übernommen und die fehlenden Namen werden gemeldet.
   */
  async adoptTemplate(projectId: string, templateId: string, newId?: string): Promise<{ server: McpServer; missingSecrets: string[] }> {
    const template = (await this.templates()).find((t) => t.id === templateId);
    if (!template) throw new McpProblem("not_found", `Vorlage ${templateId} nicht gefunden`);
    const have = new Set((await this.deps.vault.list(projectId)).map((s) => s.name));
    const refs = [...Object.values(template.headers ?? {}), ...Object.values(template.env ?? {})].map((v) => secretRefOf(v)?.name).filter((n): n is string => n !== undefined);
    const missingSecrets = [...new Set(refs.filter((n) => !have.has(n)))];
    const server = await this.put(projectId, { ...template, id: newId ?? template.id, enabled: template.enabled && missingSecrets.length === 0 });
    return { server, missingSecrets };
  }

  // ---- je Lauf ---------------------------------------------------------------

  /** Nur Namen und Hosts, für die Claim-Antwort: aktive Server der Liste (nie Werte) */
  async claimInfo(projectId: string, ids: readonly string[]): Promise<McpClaimServer[]> {
    if (ids.length === 0) return [];
    const all = await this.list(projectId);
    const out: McpClaimServer[] = [];
    for (const id of ids) {
      const s = all.find((x) => x.id === id && x.enabled);
      if (s) out.push({ id: s.id, name: s.name, kind: s.kind, tools: s.tools, network: networkHostsOf([s], this.deps.quineHosts), internal: s.internal });
    }
    return out;
  }

  /** Aktive Server mit aufgelösten Geheimnissen (für `/worker/jobs/:id/mcp`); die Adressen werden erneut geprüft */
  async resolveForRun(projectId: string, ids: readonly string[]): Promise<ResolvedMcpServer[]> {
    if (ids.length === 0) return [];
    const all = await this.list(projectId);
    const out: ResolvedMcpServer[] = [];
    for (const id of ids) {
      const s = all.find((x) => x.id === id && x.enabled);
      if (!s) continue;
      const problems = validateServer(s, { secretNames: new Set(), quineHosts: this.deps.quineHosts, requireSecrets: false });
      if (problems.length > 0) {
        this.deps.log.warn("MCP-Server wird nicht abgegeben: Prüfung fehlgeschlagen", { projectId, server: s.id });
        continue;
      }
      out.push(await this.resolveOne(projectId, s));
    }
    return out;
  }

  /** Löst die Verweise eines Servers auf (Fehler des Tresors ohne Werte) */
  async resolveOne(scope: string, s: McpServer): Promise<ResolvedMcpServer> {
    const maps = [s.headers, s.env];
    const names = maps.flatMap((m) => Object.values(m ?? {}).map((v) => secretRefOf(v)?.name).filter((n): n is string => n !== undefined && SECRET_NAME_PATTERN.test(n)));
    const values = await this.deps.vault.resolve(scope, names);
    const fill = (m: Record<string, string> | undefined): Record<string, string> | undefined => {
      if (m === undefined) return undefined;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(m)) {
        const ref = secretRefOf(v);
        out[k] = ref === undefined ? v : `${ref.prefix}${values[ref.name] ?? ""}`;
      }
      return out;
    };
    const headers = fill(s.headers);
    const env = fill(s.env);
    return {
      id: s.id,
      name: s.name,
      kind: s.kind,
      ...(s.command === undefined ? {} : { command: s.command }),
      ...(s.args === undefined ? {} : { args: s.args }),
      ...(s.url === undefined ? {} : { url: s.url }),
      ...(headers === undefined ? {} : { headers }),
      ...(env === undefined ? {} : { env }),
      tools: s.tools,
      ...(s.toolNames === undefined ? {} : { toolNames: s.toolNames }),
      network: networkHostsOf([s], this.deps.quineHosts),
      internal: s.internal,
    };
  }

  /** Verwendung der Geheimnisse eines Projekts: Name → Server-IDs (für die Metadaten des Tresors) */
  async usage(scope: string): Promise<Record<string, string[]>> {
    const servers = scope === GLOBAL_SCOPE ? await this.templates() : await this.list(scope);
    const out: Record<string, string[]> = {};
    for (const s of servers) {
      for (const v of [...Object.values(s.headers ?? {}), ...Object.values(s.env ?? {})]) {
        const ref = secretRefOf(v);
        if (ref) (out[ref.name] ??= []).push(s.id);
      }
    }
    return out;
  }
}
