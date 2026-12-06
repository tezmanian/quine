// Egress-Proxy der Quine-Sandbox.
//
// Läuft in einem eigenen Container, der als Einziger aus dem internen Netz der Sandbox
// hinausdarf. Die Sandbox selbst hat kein Gateway; sie erreicht das Internet nur über
// diesen Proxy (HTTP_PROXY/HTTPS_PROXY). Erlaubt sind nur Hosts aus QUINE_ALLOW und nur
// die Ports aus QUINE_PORTS. Alles andere bekommt 403.
//
// Reine Node-Standardbibliothek, damit die Datei ohne Build ins Image kopiert werden kann.

import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import { pathToFileURL } from "node:url";

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const HOST = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`);
const WILDCARD = new RegExp(`^\\*\\.${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);

/** Hostnamen kleinschreiben und den Punkt am Ende entfernen; `undefined`, wenn es kein Hostname ist. */
export function normalizeHost(host) {
  if (typeof host !== "string") return undefined;
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  // Die letzte Bezeichnung muss einen Buchstaben enthalten: Ein Hostname wie "127.1" oder "0x7f.1" kann
  // von der Namensauflösung als IP-Adresse gelesen werden und gilt deshalb nicht als Hostname.
  return HOST.test(h) && /[a-z]/.test(h.slice(h.lastIndexOf(".") + 1)) ? h : undefined;
}

/**
 * Regeln aus Einträgen wie `api.github.com` oder `*.npmjs.org` (Wildcard gilt für Subdomains,
 * nie für die Domain selbst). IP-Adressen, `*` allein und `*.tld` sind ungültig.
 */
export function parseAllowList(entries) {
  return entries.map((entry) => {
    const e = String(entry).trim().toLowerCase().replace(/\.$/, "");
    if (WILDCARD.test(e) && normalizeHost(e.slice(2)) !== undefined) return { wildcard: true, host: e.slice(2) };
    if (net.isIP(e) === 0 && normalizeHost(e) === e && e.includes(".")) return { wildcard: false, host: e };
    if (e === "localhost") return { wildcard: false, host: e };
    throw new Error(`Ungültiger Eintrag in der Allowlist: ${entry}`);
  });
}

export function isHostAllowed(rules, host) {
  const h = normalizeHost(host);
  if (h === undefined || net.isIP(h) !== 0) return false;
  return rules.some((rule) => (rule.wildcard ? h.endsWith(`.${rule.host}`) : h === rule.host));
}

/** Nur öffentliche Adressen sind Ziele: kein Loopback, keine privaten, Link-Local- (Cloud-Metadaten) oder Multicast-Bereiche. */
export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return isPublicV4(address.split(".").map(Number));
  if (family === 6) {
    const a = address.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped) return isPublicV4(mapped[1].split(".").map(Number));
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPublicV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
    }
    if (a === "::" || a === "::1") return false;
    const first = parseInt(a.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 (privat)
    if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 (Link-Local)
    if ((first & 0xff00) === 0xff00) return false; // ff00::/8 (Multicast)
    return true;
  }
  return false;
}

function isPublicV4([a, b, c]) {
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
  if (a === 169 && b === 254) return false; // Link-Local, Cloud-Metadaten
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false; // Multicast, reserviert
  return true;
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

/**
 * Baut den Proxy-Server (ruft nicht `listen`).
 *
 * @param {object} options
 * @param {string[]} options.allow erlaubte Hosts (siehe `parseAllowList`)
 * @param {number[]} [options.ports] erlaubte Zielports, Standard 80 und 443
 * @param {boolean} [options.allowPrivate] auch private Zieladressen erlauben (nur für Tests)
 * @param {(host: string) => Promise<{address: string}>} [options.lookup] Namensauflösung
 * @param {(line: string) => void} [options.log] Protokoll: nur Host und Port, nie Pfade oder Parameter (können Tokens enthalten)
 */
export function createProxy({ allow, ports = [80, 443], allowPrivate = false, lookup, log = () => {}, connectTimeoutMs = 10_000, idleTimeoutMs = 300_000, maxConnections = 256 }) {
  const rules = parseAllowList(allow);
  const allowedPorts = new Set(ports);
  const resolve = lookup ?? ((host) => dns.promises.lookup(host, { family: 0 }));

  /** Prüft Host und Port und löst den Namen auf. Gibt die Adresse zurück oder wirft `{status, reason}`. */
  async function authorize(host, port) {
    const h = normalizeHost(host);
    if (h === undefined) throw deny(400, "ungültiger Host");
    if (!Number.isInteger(port) || !allowedPorts.has(port)) throw deny(403, "Port nicht freigegeben");
    if (!isHostAllowed(rules, h)) throw deny(403, "Host nicht freigegeben");
    let address;
    try {
      address = (await resolve(h)).address;
    } catch {
      throw deny(502, "Name nicht auflösbar");
    }
    // Erst die aufgelöste Adresse prüfen, dann genau diese benutzen: schützt vor DNS-Rebinding auf interne Ziele.
    if (!allowPrivate && !isPublicAddress(address)) throw deny(403, "Zieladresse nicht öffentlich");
    return address;
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "");
    } catch {
      return reply(res, 400, "Quine-Egress: Dies ist ein Proxy, die Anfrage braucht eine absolute URL");
    }
    if (url.protocol !== "http:") return reply(res, 400, "Quine-Egress: nur http:// über diesen Weg, https läuft über CONNECT");
    const port = url.port === "" ? 80 : Number(url.port);
    let address;
    try {
      address = await authorize(url.hostname, port);
    } catch (error) {
      log(`DENY HTTP ${url.hostname}:${port} ${error.reason ?? "Fehler"}`);
      return reply(res, error.status ?? 502, `Quine-Egress: ${error.reason ?? "Fehler"}`);
    }
    log(`ALLOW HTTP ${url.hostname}:${port}`);
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(name)) headers[name] = value;
    headers.host = url.host;
    const upstream = http.request({ host: address, port, method: req.method, path: `${url.pathname}${url.search}`, headers, agent: false, timeout: connectTimeoutMs }, (up) => {
      const out = {};
      for (const [name, value] of Object.entries(up.headers)) if (!HOP_BY_HOP.has(name)) out[name] = value;
      res.writeHead(up.statusCode ?? 502, out);
      up.pipe(res);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("Zeitüberschreitung")));
    upstream.on("error", () => {
      if (!res.headersSent) reply(res, 502, "Quine-Egress: Ziel nicht erreichbar");
      else res.destroy();
    });
    req.pipe(upstream);
  });

  server.on("connect", async (req, clientSocket, head) => {
    clientSocket.on("error", () => clientSocket.destroy());
    const target = parseConnectTarget(req.url ?? "");
    if (!target) return end(clientSocket, 400, "ungültiges Ziel");
    let address;
    try {
      address = await authorize(target.host, target.port);
    } catch (error) {
      log(`DENY CONNECT ${target.host}:${target.port} ${error.reason ?? "Fehler"}`);
      return end(clientSocket, error.status ?? 502, error.reason ?? "Fehler");
    }
    log(`ALLOW CONNECT ${target.host}:${target.port}`);
    const upstream = net.connect({ host: address, port: target.port, timeout: connectTimeoutMs });
    upstream.once("connect", () => {
      upstream.setTimeout(idleTimeoutMs);
      clientSocket.setTimeout(idleTimeoutMs);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on("timeout", close);
    clientSocket.on("timeout", close);
    upstream.on("error", () => {
      if (!clientSocket.writable || clientSocket.bytesWritten > 0) return close();
      end(clientSocket, 502, "Ziel nicht erreichbar");
      upstream.destroy();
    });
    clientSocket.on("close", () => upstream.destroy());
  });

  server.maxConnections = maxConnections;
  server.headersTimeout = 30_000;
  return server;
}

function deny(status, reason) {
  return Object.assign(new Error(reason), { status, reason });
}

function parseConnectTarget(value) {
  const match = /^([^:\s/]+):(\d{1,5})$/.exec(value);
  return match ? { host: match[1], port: Number(match[2]) } : undefined;
}

function reply(res, status, text) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
  res.end(`${text}\n`);
}

function end(socket, status, text) {
  const reason = status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Bad Gateway";
  socket.end(`HTTP/1.1 ${status} ${reason}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nQuine-Egress: ${text}\n`);
}

// Als Programm gestartet (im Container): Einstellungen aus der Umgebung.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const allow = (process.env.QUINE_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const ports = (process.env.QUINE_PORTS ?? "80,443").split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  const listenPort = Number(process.env.QUINE_PROXY_PORT ?? 3128);
  const server = createProxy({ allow, ports, log: (line) => console.log(line) });
  server.listen(listenPort, "0.0.0.0", () => console.log(`listening ${listenPort} allow=${allow.join(",")} ports=${ports.join(",")}`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
