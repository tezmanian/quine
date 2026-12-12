import { isIP } from "node:net";

/**
 * Adressprüfung für MCP-Server (Entscheidung 0037, Abschnitt 4): `localhost`, Loopback, private Netze (RFC 1918), Link-Local, ULA,
 * Metadaten-Adressen und der Quine-Server selbst sind nur erlaubt, wenn ein Admin den Server ausdrücklich als intern markiert hat.
 * Geprüft wird auf Namensebene (auch Schreibweisen wie Dezimal-/Hex-/Oktal-IP und IPv4-in-IPv6); Namen, die erst im DNS auf private
 * Adressen zeigen, erkennt nur der Proxy der Sandbox.
 */

const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata", "instance-data", "instance-data.ec2.internal", "metadata.azure.com", "kubernetes.default.svc"]);
const INTERNAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".home.arpa", ".svc", ".cluster.local"];

/** IPv4 in der üblichen und in den Schreibweisen von `inet_aton` (dezimal, hex, oktal, weniger als vier Teile) → 4 Byte */
export function parseIPv4Loose(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4 || parts.some((p) => p === "")) return undefined;
  const nums: number[] = [];
  for (const p of parts) {
    let n: number;
    if (/^0[xX][0-9a-fA-F]+$/.test(p)) n = Number.parseInt(p, 16);
    else if (/^0[0-7]+$/.test(p)) n = Number.parseInt(p, 8);
    else if (/^(0|[1-9][0-9]*)$/.test(p)) n = Number.parseInt(p, 10);
    else return undefined;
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

function privateV4(b: readonly number[]): string | undefined {
  const [a, c] = [b[0] as number, b[1] as number];
  if (a === 0) return "unspezifizierte Adresse";
  if (a === 127) return "Loopback";
  if (a === 10 || (a === 172 && c >= 16 && c <= 31) || (a === 192 && c === 168)) return "privates Netz";
  if (a === 169 && c === 254) return "Link-Local/Metadaten";
  if (a === 100 && c >= 64 && c <= 127) return "Carrier-NAT";
  if (a >= 224) return "reservierter Bereich";
  return undefined;
}

/** IPv6-Adresse (ohne Klammern, ohne Zone) in 8 Gruppen; `undefined` = keine gültige Adresse */
function parseIPv6(host: string): number[] | undefined {
  let h = host.toLowerCase();
  const zone = h.indexOf("%");
  if (zone >= 0) h = h.slice(0, zone);
  const lastColon = h.lastIndexOf(":");
  if (h.includes(".") && lastColon >= 0) {
    const v4 = parseIPv4Loose(h.slice(lastColon + 1));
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
  if (fill < 1) return undefined;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function privateV6(g: readonly number[]): string | undefined {
  if (g.every((x) => x === 0)) return "unspezifizierte Adresse";
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "Loopback";
  const first = g[0] as number;
  if ((first & 0xfe00) === 0xfc00) return "ULA";
  if ((first & 0xffc0) === 0xfe80) return "Link-Local";
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-kompatibel (::a.b.c.d), NAT64 (64:ff9b::/96)
  const embedded = (hi: number, lo: number): number[] => [hi >> 8, hi & 255, lo >> 8, lo & 255];
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return privateV4(embedded(g[6] as number, g[7] as number));
  if (g.slice(0, 6).every((x) => x === 0)) return privateV4(embedded(g[6] as number, g[7] as number));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return privateV4(embedded(g[6] as number, g[7] as number));
  if (g[0] === 0x2002) return privateV4(embedded(g[1] as number, g[2] as number));
  return undefined;
}

/** Hostname ohne Klammern und ohne Punkt am Ende, klein */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/**
 * Warum ein Host nicht öffentlich ist (Text für die Meldung) oder `undefined`, wenn er öffentlich aussieht.
 * `quineHosts`: Hosts des Quine-Servers (aus `QUINE_WEB_PUBLIC_URL`, `QUINE_HOST`).
 */
export function nonPublicReason(rawHost: string, quineHosts: readonly string[] = []): string | undefined {
  const host = normalizeHost(rawHost);
  if (host === "") return "leerer Host";
  if (quineHosts.map(normalizeHost).includes(host)) return "der Quine-Server selbst";
  if (host === "localhost" || host.endsWith(".localhost")) return "localhost";
  if (host.includes(":") || isIP(host) === 6) {
    const g = parseIPv6(host);
    if (g === undefined) return "ungültige IPv6-Adresse";
    return privateV6(g);
  }
  if (METADATA_HOSTS.has(host)) return "Metadaten-Dienst";
  if (INTERNAL_SUFFIXES.some((s) => host.endsWith(s))) return "interner Name";
  const v4 = parseIPv4Loose(host);
  if (v4 !== undefined) return privateV4(v4) ?? undefined;
  // Ziffern und Punkte, aber keine gültige Adresse: unklare Schreibweise, nie durchlassen
  if (/^[0-9][0-9a-fx.]*$/i.test(host)) return "unklare IP-Schreibweise";
  if (!host.includes(".")) return "Name ohne Domain (internes Netz)";
  return undefined;
}

/** Hosts des Quine-Servers aus der öffentlichen Adresse und dem Bind-Host */
export function quineHostsOf(webPublicUrl: string | undefined, host: string | undefined): string[] {
  const out: string[] = [];
  if (webPublicUrl !== undefined) {
    try {
      out.push(new URL(webPublicUrl).hostname);
    } catch {
      /* ungültige Adresse prüft config.ts */
    }
  }
  if (host !== undefined && host !== "" && host !== "0.0.0.0" && host !== "::") out.push(host);
  return out;
}

/** Host eines `network`-Eintrags (`*.example.org` → `example.org`); Wildcards nur für Domains mit mindestens zwei Teilen */
export function networkEntryHost(entry: string): { host: string; wildcard: boolean } | undefined {
  const wildcard = entry.startsWith("*.");
  const host = normalizeHost(wildcard ? entry.slice(2) : entry);
  if (!/^[a-z0-9.:\-\[\]]+$/.test(host) || host.includes("*")) return undefined;
  return { host, wildcard };
}

const SANDBOX_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const SANDBOX_ENTRY = new RegExp(`^(?:\\*\\.)?${SANDBOX_LABEL}(?:\\.${SANDBOX_LABEL})+$`);

/**
 * Nimmt die Sandbox den Eintrag an (gleiche Regel wie `normalizeAllowList` in plugins/sandbox-docker)? Nur Hostnamen mit Domain; keine
 * IP-Adressen (auch öffentliche), kein localhost, keine Namen ohne Domain. Intern markierte Ziele müssen deshalb Hostnamen mit Domain sein.
 */
export function sandboxSupportsEntry(entry: string): boolean {
  const e = entry.trim().toLowerCase().replace(/\.$/, "");
  return SANDBOX_ENTRY.test(e) && /[a-z]/.test(e.slice(e.lastIndexOf(".") + 1));
}

export interface NetworkProblem {
  entry: string;
  reason: string;
}

/** Prüft `network`-Einträge und optional die URL; `internal` = Admin hat den Server ausdrücklich als intern markiert */
export function checkNetwork(entries: readonly string[], options: { internal: boolean; quineHosts?: readonly string[] }): NetworkProblem[] {
  const problems: NetworkProblem[] = [];
  for (const entry of entries) {
    const parsed = networkEntryHost(entry);
    if (parsed === undefined) {
      problems.push({ entry, reason: "ungültiger Host (Platzhalter nur als *.domain.tld am Anfang)" });
      continue;
    }
    if (parsed.wildcard && (parsed.host.split(".").length < 2 || nonPublicReason(parsed.host, options.quineHosts) !== undefined || isIP(parsed.host) !== 0)) {
      problems.push({ entry, reason: "Platzhalter nur für öffentliche Domains" });
      continue;
    }
    const reason = nonPublicReason(parsed.host, options.quineHosts);
    if (reason !== undefined && !options.internal) {
      problems.push({ entry, reason: `${reason}: nur erlaubt, wenn ein Admin den Server als intern markiert` });
      continue;
    }
    if (!sandboxSupportsEntry(entry)) problems.push({ entry, reason: "von der Sandbox nicht unterstützt: nur Hostnamen mit Domain (keine IP-Adresse, kein localhost, kein Name ohne Domain)" });
  }
  return problems;
}
