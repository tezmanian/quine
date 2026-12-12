import type { McpServerView, McpTestView, McpToolInfo, McpToolMode, SecretMeta } from "./types";

/*
 * Reine Logik der Oberfläche für externe MCP-Server und Geheimnisse (Entscheidung 0037, Baustein B); ohne Browser testbar.
 * Die Vorabprüfung spiegelt `apps/server/src/mcp-servers.ts` nur grob (Muster, Höchstzahlen, https, Host der URL); der Server
 * prüft verbindlich, seine Probleme (`mcp_invalid`) zeigt die Oberfläche immer an. Geheimniswerte kommen hier nirgends vor:
 * Kopfzeilen und Umgebung enthalten nur Verweise `secret:<name>`.
 */

export const MCP_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
export const SECRET_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,60}$/;
export const MAX_SERVERS_PER_PROJECT = 10;
export const MAX_SERVERS_PER_AGENT = 5;
export const GLOBAL_SCOPE = "global";
/** Nach dieser Zeit ohne Antwort eines Workers meldet die Oberfläche „keine Antwort“ (der Server hält das Ergebnis nur im Speicher) */
export const TEST_TIMEOUT_MS = 60_000;
export const TEST_POLL_MS = 2_000;

const SECRET_REF = /^(?:(?:Bearer|Basic|Token) )?secret:([A-Za-z0-9_.-]{1,60})$/;
const SECRET_REF_ANY = /secret:/i;

/** Name des Geheimnisses, auf das ein Wert verweist (`secret:<name>`, auch mit Präfix `Bearer `) */
export const secretRefName = (value: string): string | undefined => SECRET_REF.exec(value)?.[1];

/** Namen aller Geheimnisse, auf die ein Server verweist (Kopfzeilen und Umgebung, ohne Duplikate) */
export function referencedSecrets(server: Pick<McpServerView, "headers" | "env">): string[] {
  const names = [...Object.values(server.headers ?? {}), ...Object.values(server.env ?? {})].map(secretRefName).filter((n): n is string => n !== undefined);
  return [...new Set(names)];
}

/** Verweise einer Vorlage, zu denen es im Geltungsbereich (Projekt oder global) noch kein Geheimnis gibt */
export function missingSecretsOf(server: Pick<McpServerView, "headers" | "env">, secrets: readonly Pick<SecretMeta, "scope" | "name">[], projectId: string): string[] {
  const have = new Set(secrets.filter((s) => s.scope === projectId || s.scope === GLOBAL_SCOPE).map((s) => s.name));
  return referencedSecrets(server).filter((n) => !have.has(n));
}

/** Eingaben des Formulars als Text; die Listen stehen zeilenweise */
export interface McpFormInput {
  id: string;
  name: string;
  kind: string;
  command: string;
  args: string;
  url: string;
  headers: string;
  env: string;
  tools: string;
  toolNames: string;
  network: string;
  enabled: boolean;
  internal: boolean;
}

export const EMPTY_FORM: McpFormInput = { id: "", name: "", kind: "stdio", command: "", args: "", url: "", headers: "", env: "", tools: "read", toolNames: "", network: "", enabled: true, internal: false };

const lines = (text: string): string[] => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
const listOf = (text: string): string[] => [...new Set(text.split(/[\r\n,]+/).map((l) => l.trim()).filter((l) => l !== ""))];

/** Zeilen `Name=Wert` → Objekt; `bad` zählt Zeilen ohne `=` oder mit leerem Namen, `dup` nennt doppelte Namen (nie Werte) */
export function parsePairs(text: string): { map: Record<string, string>; bad: number; dup: string[] } {
  const map: Record<string, string> = {};
  let bad = 0;
  const dup: string[] = [];
  for (const line of lines(text)) {
    const cut = line.indexOf("=");
    const name = cut > 0 ? line.slice(0, cut).trim() : "";
    if (name === "") {
      bad++;
      continue;
    }
    if (name in map) dup.push(name);
    map[name] = line.slice(cut + 1).trim();
  }
  return { map, bad, dup };
}

/** Zeilen `Name=Wert` aus einem Objekt (für das Bearbeiten; die Werte sind Verweise oder unverdächtig) */
export const pairsText = (map: Record<string, string> | undefined): string => Object.entries(map ?? {}).map(([k, v]) => `${k}=${v}`).join("\n");

/** Formular zum Bearbeiten eines vorhandenen Servers */
export function formFromServer(server: McpServerView): McpFormInput {
  return {
    id: server.id,
    name: server.name,
    kind: server.kind,
    command: server.command ?? "",
    args: (server.args ?? []).join("\n"),
    url: server.url ?? "",
    headers: pairsText(server.headers),
    env: pairsText(server.env),
    tools: server.tools,
    toolNames: (server.toolNames ?? []).join("\n"),
    network: server.network.join("\n"),
    enabled: server.enabled,
    internal: server.internal,
  };
}

/** Liest das Formular (`get` liefert Textfelder; Schalter stehen als `on`/`true` im Formular, sie fehlen, wenn sie aus sind) */
export function inputFromForm(get: (key: string) => string | null): McpFormInput {
  const flag = (k: string): boolean => get(k) === "on" || get(k) === "true";
  return {
    id: (get("id") ?? "").trim(),
    name: (get("name") ?? "").trim(),
    kind: (get("kind") ?? "stdio").trim(),
    command: (get("command") ?? "").trim(),
    args: get("args") ?? "",
    url: (get("url") ?? "").trim(),
    headers: get("headers") ?? "",
    env: get("env") ?? "",
    tools: (get("tools") ?? "read").trim(),
    toolNames: get("toolNames") ?? "",
    network: get("network") ?? "",
    enabled: flag("enabled"),
    internal: flag("internal"),
  };
}

/** Ein Problem der Vorabprüfung: Feld und Code (Schlüssel `mcp.error.<code>`) */
export interface McpFieldProblem {
  field: string;
  code: string;
  params?: Record<string, string | number>;
}

export interface PrecheckContext {
  /** Neuer Server: Kennung wird auf Muster und Doppelte geprüft */
  isNew: boolean;
  existingIds: readonly string[];
}

/** Host einer URL (klein geschrieben, ohne Klammern bei IPv6); `undefined` bei ungültiger Adresse */
export function hostOfUrl(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return undefined;
  }
}

/** Deckt der Eintrag der Hosts den Host ab (genau oder `*.domain`)? Ein Eintrag darf `host:port` oder `https://host` sein. */
export function hostCovers(entry: string, host: string): boolean {
  const e = entry.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/].*$/, "").replace(/:\d+$/, "");
  if (e.startsWith("*.")) return host.endsWith(e.slice(1));
  return e === host;
}

/** Lesbare Eingaben → Objekt für `PUT`; zusätzlich die Probleme, die schon ohne Server sicher sind */
export function buildServer(input: McpFormInput, ctx: PrecheckContext): { server: Record<string, unknown>; problems: McpFieldProblem[] } {
  const problems: McpFieldProblem[] = [];
  const http = input.kind === "http";
  if (input.kind !== "stdio" && input.kind !== "http") problems.push({ field: "kind", code: "kind" });
  if (ctx.isNew) {
    if (!MCP_ID_PATTERN.test(input.id)) problems.push({ field: "id", code: "idPattern" });
    else if (ctx.existingIds.includes(input.id)) problems.push({ field: "id", code: "idTaken" });
    if (ctx.existingIds.length >= MAX_SERVERS_PER_PROJECT) problems.push({ field: "id", code: "limit", params: { max: MAX_SERVERS_PER_PROJECT } });
  }
  if (input.name === "" || input.name.length > 80) problems.push({ field: "name", code: "name" });

  const tools = (["read", "list", "all"] as const).find((m) => m === input.tools);
  if (tools === undefined) problems.push({ field: "tools", code: "tools" });
  const toolNames = listOf(input.toolNames);
  if (tools === "list" && toolNames.length === 0) problems.push({ field: "toolNames", code: "toolNamesRequired" });
  if (toolNames.length > 100) problems.push({ field: "toolNames", code: "toolNamesCount" });

  const network = listOf(input.network);
  if (network.length > 20) problems.push({ field: "network", code: "networkCount" });

  const headers = parsePairs(http ? input.headers : "");
  const env = parsePairs(http ? "" : input.env);
  for (const [field, p] of [["headers", headers], ["env", env]] as const) {
    if (p.bad > 0) problems.push({ field, code: "pairFormat" });
    if (p.dup.length > 0) problems.push({ field, code: "pairDuplicate", params: { names: p.dup.join(", ") } });
    for (const [name, value] of Object.entries(p.map)) if (SECRET_REF_ANY.test(value) && secretRefName(value) === undefined) problems.push({ field, code: "refForm", params: { name } });
  }

  const server: Record<string, unknown> = { id: input.id, name: input.name, kind: input.kind, tools: tools ?? "read", network, enabled: input.enabled, internal: input.internal };
  if (tools === "list") server["toolNames"] = toolNames;
  if (http) {
    server["url"] = input.url;
    if (Object.keys(headers.map).length > 0) server["headers"] = headers.map;
    const host = hostOfUrl(input.url);
    if (input.url === "") problems.push({ field: "url", code: "urlRequired" });
    else if (host === undefined) problems.push({ field: "url", code: "urlInvalid" });
    else {
      if (!input.url.toLowerCase().startsWith("https:") && !(input.internal && input.url.toLowerCase().startsWith("http:"))) problems.push({ field: "url", code: "urlHttps" });
      if (!network.some((e) => hostCovers(e, host))) problems.push({ field: "network", code: "hostMissing", params: { host } });
    }
  } else {
    server["command"] = input.command;
    const args = lines(input.args);
    if (args.length > 0) server["args"] = args;
    if (args.length > 30) problems.push({ field: "args", code: "argsCount" });
    if (Object.keys(env.map).length > 0) server["env"] = env.map;
    if (!/^[A-Za-z0-9_./@:+-]{1,200}$/.test(input.command)) problems.push({ field: "command", code: "command" });
  }
  return { server, problems };
}

/** Felder der Probleme, die der Server meldet (`problems`: Texte mit Feldnamen am Anfang, z. B. `url: …`, `headers X: …`) */
const SERVER_FIELDS = ["command", "args", "url", "headers", "env", "toolNames", "network", "id", "name", "tools"] as const;

/**
 * Ordnet die Probleme eines abgelehnten Servers (`mcp_invalid`, Liste `problems`) den Feldern zu; was sich keinem Feld zuordnen
 * lässt, steht in `other`. Die Texte bleiben unverändert (sie nennen nie Werte).
 */
export function mapServerProblems(problems: readonly string[]): { byField: Record<string, string[]>; other: string[] } {
  const byField: Record<string, string[]> = {};
  const other: string[] = [];
  for (const p of problems) {
    const field = SERVER_FIELDS.find((f) => p === f || p.startsWith(`${f}:`) || p.startsWith(`${f} `));
    if (field === undefined) other.push(p);
    else (byField[field] ??= []).push(p);
  }
  return { byField, other };
}

/** Probleme aus den Details eines Server-Fehlers (`{ problems: string[] }`) */
export function problemsOf(details: unknown): string[] {
  const list = (details as { problems?: unknown } | null | undefined)?.problems;
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string").slice(0, 30) : [];
}

/** Agenten (Kennungen), die der Server in der Meldung eines Konflikts nennt, soweit er sie nennt; sonst die bekannten Zuordnungen */
export function assignedAgents(serverId: string, agents: readonly { id: string; name: string; mcpServers: readonly string[] }[]): { id: string; name: string }[] {
  return agents.filter((a) => a.mcpServers.includes(serverId)).map((a) => ({ id: a.id, name: a.name }));
}

/** Eine Zeile der Werkzeugliste des Testaufrufs */
export interface ToolRow {
  name: string;
  readOnly: boolean;
  /** Würde ein Agent das Werkzeug mit dem Werkzeugmodus des Servers bekommen? */
  allowed: boolean;
}

/** Werkzeugliste des Tests: lesend zuerst, dann schreibend; `allowed` nach Modus (`read` nur lesende, `list` die Namen, `all` alle) */
export function toolRows(tools: readonly McpToolInfo[], mode: McpToolMode, toolNames: readonly string[] = []): ToolRow[] {
  const rows = tools.map((t): ToolRow => ({ name: t.name, readOnly: t.readOnly, allowed: mode === "all" || (mode === "read" && t.readOnly) || (mode === "list" && toolNames.includes(t.name)) }));
  return rows.sort((a, b) => Number(b.readOnly) - Number(a.readOnly) || a.name.localeCompare(b.name));
}

/** Namen aus `toolNames`, die der Test nicht gemeldet hat (Tippfehler oder Werkzeug entfällt) */
export const unknownToolNames = (tools: readonly McpToolInfo[], toolNames: readonly string[]): string[] => toolNames.filter((n) => !tools.some((t) => t.name === n));

/** Zustand des Testaufrufs für die Anzeige */
export type TestState = "idle" | "pending" | "running" | "ok" | "failed" | "timeout";

/**
 * Zustand aus der Antwort des Servers. `waitedMs`: so lange fragt die Oberfläche schon nach dem Ergebnis. Nach der Zeitgrenze
 * ohne Ergebnis (`pending`/`running`) heißt es „keine Antwort“ (kein Worker erreichbar, Neustart des Servers, Auftrag verloren).
 */
export function testState(view: McpTestView | undefined, waitedMs: number, limitMs = TEST_TIMEOUT_MS): TestState {
  if (view === undefined || view.status === "none") return "idle";
  if (view.status === "done") return view.result?.ok === true ? "ok" : "failed";
  if (waitedMs >= limitMs) return "timeout";
  return view.status;
}

/** Fragt die Oberfläche weiter nach? */
export const isWaiting = (state: TestState): boolean => state === "pending" || state === "running";

/** Verwendung eines Geheimnisses: Kennungen der Server (Projekt-Geltungsbereich: nur dessen Server) */
export function usageOf(secret: Pick<SecretMeta, "usedBy">): string[] {
  return [...secret.usedBy].sort();
}

/** Geheimnisse nach Geltungsbereich: global zuerst, dann die Projekte (alphabetisch); innerhalb nach Name */
export function secretsByScope(secrets: readonly SecretMeta[]): { scope: string; secrets: SecretMeta[] }[] {
  const scopes = [...new Set(secrets.map((s) => s.scope))].sort((a, b) => (a === GLOBAL_SCOPE ? -1 : b === GLOBAL_SCOPE ? 1 : a.localeCompare(b)));
  return scopes.map((scope) => ({ scope, secrets: secrets.filter((s) => s.scope === scope).sort((a, b) => a.name.localeCompare(b.name)) }));
}

/** Prüft Geltungsbereich, Name und Wert eines Geheimnisses vor dem Aufruf; `undefined` = in Ordnung. Der Wert bleibt aus dem Ergebnis. */
export function secretProblem(scope: string, name: string, value: string): "scope" | "name" | "value" | undefined {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(scope)) return "scope";
  if (!SECRET_NAME_PATTERN.test(name)) return "name";
  if (value.length === 0 || value.length > 8192) return "value";
  return undefined;
}

/** Zuordnung im Agenten: Server, die nach dem Auswählen zu viele wären (`MAX_SERVERS_PER_AGENT`) */
export const tooManyAssigned = (ids: readonly string[]): boolean => ids.length > MAX_SERVERS_PER_AGENT;

/** Server-Kennungen aus den Feldern `mcpServers` des Formulars (Mehrfachauswahl, ohne Duplikate, Reihenfolge der Auswahl) */
export const assignedFromForm = (values: readonly string[]): string[] => [...new Set(values.map((v) => v.trim()).filter((v) => MCP_ID_PATTERN.test(v)))];

/** Gleiche Listen (Reihenfolge egal)? Für den Vergleich mit dem Standard der Rolle */
export const sameIds = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
