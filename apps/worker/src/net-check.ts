import type { Logger, SandboxProvider } from "@quine/plugin-sdk";
import { makeProbeRepo } from "./probe.js";

/**
 * Selbsttest des Netzes der Sandbox: Eine kurzlebige Sandbox mit der normalen Netz-Konfiguration (`networkAllow`) fragt für jeden
 * erlaubten Host beim Egress-Proxy ein `CONNECT host:443` an. Kein Agent, keine Zugangsdaten (`gitEnv` fehlt bewusst).
 * Der Test wirft nie: Fehler stehen im Ergebnis. Der Worker meldet es mit `POST /worker/settings` (Feld `sandboxNet`).
 */

/** Grund, warum ein Host nicht erreichbar ist (fester Wertevorrat, der Server und die Web-UI kennen ihn) */
export const NET_REASONS = ["not-allowed", "not-public", "dns", "timeout", "port", "error", "not-checked"] as const;
export type NetReason = (typeof NET_REASONS)[number];

export interface NetHostResult {
  host: string;
  ok: boolean;
  /** Bei `ok: false` der Grund; `not-checked` (Wildcard) zählt als `ok: true` */
  reason?: NetReason;
}

export interface NetCheckResult {
  /** ISO-Zeit */
  checkedAt: string;
  /** Alle geprüften Hosts erreichbar und kein Gesamtfehler */
  ok: boolean;
  /** `registry.npmjs.org` ist durch `networkAllow` abgedeckt (auch über `*.npmjs.org`) */
  npmAllowed: boolean;
  hosts: NetHostResult[];
  /** Gesamtfehler (Sandbox ließ sich nicht anlegen, Prüfung scheiterte), kurzer Text */
  error?: string;
}

export const NET_CHECK_TIMEOUT_MS = 30_000;
const NPM_HOST = "registry.npmjs.org";
const MAX_ERROR_LENGTH = 300;

/** Deckt `networkAllow` den Host ab (genau oder über `*.domain`; Wildcard gilt nie für die Domain selbst)? */
export function hostCovered(networkAllow: readonly string[], host: string): boolean {
  const h = host.toLowerCase();
  return networkAllow.some((entry) => {
    const e = entry.trim().toLowerCase();
    return e.startsWith("*.") ? h.endsWith(e.slice(1)) : e === h;
  });
}

/**
 * Das Skript in der Sandbox (Node ist im Image): je Host `CONNECT host:443` über `HTTPS_PROXY`; schreibt eine JSON-Zeile
 * `[{host, status, text}]` (`status` 0 = keine Antwort/Zeitüberschreitung). Hosts kommen als JSON im ersten Argument.
 */
export const PROBE_SCRIPT = `
const net = require("node:net");
const hosts = JSON.parse(process.argv[1]);
const proxy = new URL(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "");
const one = (host) => new Promise((done) => {
  let buf = "";
  let finished = false;
  const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port) || 3128 });
  const finish = (status, text) => { if (finished) return; finished = true; socket.destroy(); done({ host, status, text }); };
  socket.setTimeout(8000, () => finish(0, "timeout"));
  socket.on("error", (e) => finish(0, String(e.message || e).slice(0, 100)));
  socket.on("connect", () => socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n\\r\\n"));
  const body = () => buf.split("\\r\\n\\r\\n").slice(1).join("").trim().slice(0, 200);
  const status = () => { const m = /^HTTP\\/1\\.[01] (\\d{3})/.exec(buf); return m ? Number(m[1]) : 0; };
  socket.on("data", (d) => {
    buf += d.toString("utf8");
    if (status() === 200 && buf.includes("\\r\\n\\r\\n")) finish(200, "");
  });
  socket.on("end", () => finish(status(), body()));
  socket.on("close", () => finish(status(), body()));
});
Promise.all(hosts.map(one)).then((r) => console.log(JSON.stringify(r)));
`;

interface ProbeLine {
  host: string;
  status: number;
  text: string;
}

/** Ordnet Statuszeile und Text des Proxys (`Quine-Egress: <Grund>`, siehe `egress-proxy.mjs`) einem Grund zu. */
export function classify(status: number, text: string): NetHostResult["reason"] | "ok" {
  if (status === 200) return "ok";
  if (status === 0) return "timeout";
  if (text.includes("Host nicht freigegeben")) return "not-allowed";
  if (text.includes("Zieladresse nicht öffentlich")) return "not-public";
  if (text.includes("Name nicht auflösbar")) return "dns";
  if (text.includes("Port nicht freigegeben")) return "port";
  return "error";
}

function parseProbe(stdout: string): ProbeLine[] {
  const line = stdout.trim().split("\n").pop() ?? "";
  const json: unknown = JSON.parse(line);
  if (!Array.isArray(json)) throw new Error("unerwartete Ausgabe");
  return json.flatMap((x: unknown) => {
    const o = x as Partial<ProbeLine> | null;
    return o && typeof o.host === "string" && typeof o.status === "number" ? [{ host: o.host, status: o.status, text: typeof o.text === "string" ? o.text : "" }] : [];
  });
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, MAX_ERROR_LENGTH);

/** Wartet höchstens `ms` auf `p`; danach `undefined` (die Zeitgrenze gilt auch, wenn eine Sandbox `timeoutMs` ignoriert). */
async function within<T>(p: Promise<T>, ms: number): Promise<{ value: T } | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(1, ms));
  });
  try {
    return await Promise.race([p.then((value) => ({ value })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runNetSelfTest(options: {
  sandbox: SandboxProvider;
  networkAllow: readonly string[];
  probeDir: string;
  log: Logger;
  timeoutMs?: number;
  now?: () => Date;
}): Promise<NetCheckResult> {
  const { sandbox, log } = options;
  const total = options.timeoutMs ?? NET_CHECK_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const started = Date.now();
  const remaining = () => Math.max(1, total - (Date.now() - started));
  const npmAllowed = hostCovered(options.networkAllow, NPM_HOST);
  const result = (hosts: NetHostResult[], error?: string): NetCheckResult => ({
    checkedAt: now().toISOString(),
    ok: error === undefined && hosts.every((h) => h.ok),
    npmAllowed,
    hosts,
    ...(error !== undefined ? { error } : {}),
  });

  const names = [...new Set(options.networkAllow.map((h) => h.trim().toLowerCase()).filter((h) => h !== ""))];
  const wildcards = names.filter((h) => h.startsWith("*."));
  const exact = names.filter((h) => !h.startsWith("*."));
  const allTimeout = (): NetHostResult[] => [...exact.map((host): NetHostResult => ({ host, ok: false, reason: "timeout" })), ...skipped];
  const skipped: NetHostResult[] = wildcards.map((host) => ({ host, ok: true, reason: "not-checked" }));
  if (exact.length === 0) return result(skipped, names.length === 0 ? "keine Hosts freigegeben" : undefined);

  let sandboxId: string | undefined;
  let creating: ReturnType<SandboxProvider["create"]> | undefined;
  let repo: Awaited<ReturnType<typeof makeProbeRepo>> | undefined;
  try {
    repo = await makeProbeRepo(options.probeDir);
    const path = repo.path;
    // Kein `gitEnv`, kein Agent: die Sandbox bekommt nur die normale Netz-Freigabe.
    creating = sandbox.create({ repoUrl: path, branch: "quine/net-check", networkAllow: [...options.networkAllow] }).then((ws) => {
      sandboxId = ws.id;
      return ws;
    });
    const created = await within(creating, remaining());
    if (!created) return result(allTimeout());
    const ran = await within(created.value.exec(["node", "-e", PROBE_SCRIPT, JSON.stringify(exact)], { timeoutMs: remaining() }), remaining());
    if (!ran) return result(allTimeout());
    if (ran.value.code !== 0) {
      return result([], `Prüfskript in der Sandbox fehlgeschlagen (Code ${ran.value.code}): ${ran.value.stderr.trim().split("\n")[0] ?? ""}`.slice(0, MAX_ERROR_LENGTH));
    }
    const lines = new Map(parseProbe(ran.value.stdout).map((l) => [l.host, l]));
    const hosts: NetHostResult[] = exact.map((host) => {
      const line = lines.get(host);
      const reason = line ? classify(line.status, line.text) : "error";
      return reason === "ok" ? { host, ok: true } : { host, ok: false, reason };
    });
    return result([...hosts, ...skipped]);
  } catch (error) {
    log.warn("Selbsttest des Sandbox-Netzes fehlgeschlagen", { message: messageOf(error) });
    return result([], `Selbsttest nicht möglich: ${messageOf(error)}`);
  } finally {
    if (sandboxId !== undefined) await sandbox.destroy(sandboxId).catch((e: unknown) => log.warn("Sandbox des Netz-Selbsttests konnte nicht entfernt werden", { message: messageOf(e) }));
    else if (creating) void creating.then((ws) => sandbox.destroy(ws.id)).catch(() => undefined); // kam erst nach der Zeitgrenze
    repo?.remove();
  }
}
