import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createProxy, isHostAllowed, isPublicAddress, normalizeHost, parseAllowList } from "../image/egress-proxy.mjs";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  // Rückwärts: erst die Verbindungen (Tunnel), dann die Server, sonst wartet close() ewig.
  for (const close of closers.splice(0).reverse()) await close();
});

function listen(server: http.Server | net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      closers.push(
        () =>
          new Promise<void>((done) => {
            server.close(() => done());
            (server as http.Server).closeAllConnections?.();
          }),
      );
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/** Ziel-Server auf 127.0.0.1, der merkt, was bei ihm ankam. */
async function target() {
  const seen: { url: string | undefined; host: string | undefined; proxyAuth: string | undefined }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, proxyAuth: req.headers["proxy-authorization"] as string | undefined });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hallo vom ziel");
  });
  const port = await listen(server);
  return { port, seen };
}

/** TCP-Echo-Server für CONNECT-Tunnel. */
async function echo() {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.on("data", (d) => socket.write(`echo:${d.toString()}`));
    socket.on("error", () => {});
  });
  const port = await listen(server);
  return { port, connections: () => connections };
}

interface ProxyOpts {
  allow: string[];
  ports: number[];
  /** Namen → Adresse; alles andere ist nicht auflösbar */
  hosts?: Record<string, string>;
  allowPrivate?: boolean;
}

async function proxy(opts: ProxyOpts) {
  const log: string[] = [];
  const lookups: string[] = [];
  const server = createProxy({
    allow: opts.allow,
    ports: opts.ports,
    allowPrivate: opts.allowPrivate ?? true,
    lookup: async (host) => {
      lookups.push(host);
      const address = opts.hosts?.[host];
      if (address === undefined) throw new Error("ENOTFOUND");
      return { address };
    },
    log: (line) => log.push(line),
  });
  const port = await listen(server);
  return { port, log, lookups };
}

/** Anfrage in Proxy-Form: absolute URL im Pfad. */
function viaProxy(proxyPort: number, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxyPort, method: "GET", path: url, headers }, (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** CONNECT-Anfrage; gibt die Statuszeile zurück und das Socket für den Tunnel. */
function connect(proxyPort: number, hostPort: string): Promise<{ status: number; socket: net.Socket; rest: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\n\r\n`));
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(buf)?.[1]), socket, rest: buf.slice(end + 4) });
    };
    socket.on("data", onData);
    socket.on("error", reject);
    closers.push(async () => void socket.destroy());
  });
}

describe("Egress-Proxy: HTTP", () => {
  it("leitet erlaubte Hosts weiter (Name wird aufgelöst, Host-Header bleibt der Originalname)", async () => {
    const t = await target();
    const p = await proxy({ allow: ["allowed.test"], ports: [t.port], hosts: { "allowed.test": "127.0.0.1" } });
    const r = await viaProxy(p.port, `http://allowed.test:${t.port}/pfad?x=1`, { "proxy-authorization": "Basic abc" });
    expect(r).toEqual({ status: 200, body: "hallo vom ziel" });
    expect(t.seen).toEqual([{ url: "/pfad?x=1", host: `allowed.test:${t.port}`, proxyAuth: undefined }]);
    expect(p.log).toEqual([`ALLOW HTTP allowed.test:${t.port}`]);
  });

  it("verweigert nicht freigegebene Hosts mit 403, ohne das Ziel zu berühren oder aufzulösen", async () => {
    const t = await target();
    const p = await proxy({ allow: ["allowed.test"], ports: [t.port], hosts: { "evil.test": "127.0.0.1", "allowed.test": "127.0.0.1" } });
    const r = await viaProxy(p.port, `http://evil.test:${t.port}/`);
    expect(r.status).toBe(403);
    expect(r.body).toContain("Host nicht freigegeben");
    expect(t.seen).toEqual([]);
    expect(p.lookups).toEqual([]);
    expect(p.log).toEqual([`DENY HTTP evil.test:${t.port} Host nicht freigegeben`]);
  });

  it("verweigert Ports, die nicht freigegeben sind", async () => {
    const t = await target();
    const p = await proxy({ allow: ["allowed.test"], ports: [443], hosts: { "allowed.test": "127.0.0.1" } });
    const r = await viaProxy(p.port, `http://allowed.test:${t.port}/`);
    expect(r.status).toBe(403);
    expect(r.body).toContain("Port nicht freigegeben");
    expect(t.seen).toEqual([]);
  });

  it("verweigert IP-Adressen als Ziel, auch wenn derselbe Rechner dahinter steckt", async () => {
    const t = await target();
    const p = await proxy({ allow: ["allowed.test"], ports: [t.port], hosts: { "allowed.test": "127.0.0.1" } });
    for (const host of ["127.0.0.1", "169.254.169.254", "[::1]", "0x7f.1"]) {
      const r = await viaProxy(p.port, `http://${host}:${t.port}/`);
      expect([host, r.status === 403 || r.status === 400]).toEqual([host, true]);
    }
    expect(t.seen).toEqual([]);
  });

  it("nicht auflösbare Namen: 502", async () => {
    const p = await proxy({ allow: ["gibt-es-nicht.test"], ports: [80], hosts: {} });
    const r = await viaProxy(p.port, "http://gibt-es-nicht.test/");
    expect(r.status).toBe(502);
    expect(r.body).toContain("Name nicht auflösbar");
  });

  it("Anfragen ohne absolute URL oder mit https:// sind 400", async () => {
    const p = await proxy({ allow: ["allowed.test"], ports: [80, 443], hosts: { "allowed.test": "127.0.0.1" } });
    expect((await viaProxy(p.port, "/nur-pfad")).status).toBe(400);
    expect((await viaProxy(p.port, "https://allowed.test/")).status).toBe(400);
  });

  it("das Protokoll enthält nur Host und Port, nie Pfad oder Parameter (können Tokens enthalten)", async () => {
    const t = await target();
    const p = await proxy({ allow: ["allowed.test"], ports: [t.port], hosts: { "allowed.test": "127.0.0.1" } });
    await viaProxy(p.port, `http://allowed.test:${t.port}/geheim?token=abc123`);
    await viaProxy(p.port, `http://evil.test:${t.port}/geheim?token=abc123`);
    expect(p.log.join("\n")).not.toMatch(/geheim|abc123|token/);
  });
});

describe("Egress-Proxy: private Zieladressen (DNS-Rebinding, Cloud-Metadaten)", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.9", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"])(
    "ein erlaubter Name, der auf %s zeigt, wird nicht verbunden",
    async (address) => {
      const t = await target();
      const p = await proxy({ allow: ["allowed.test"], ports: [t.port, 443], hosts: { "allowed.test": address }, allowPrivate: false });
      const http1 = await viaProxy(p.port, `http://allowed.test:${t.port}/`);
      expect(http1.status).toBe(403);
      expect(http1.body).toContain("Zieladresse nicht öffentlich");
      const c = await connect(p.port, "allowed.test:443");
      expect(c.status).toBe(403);
      expect(t.seen).toEqual([]);
    },
  );

  it("isPublicAddress", () => {
    for (const ok of ["8.8.8.8", "1.1.1.1", "140.82.112.3", "172.32.0.1", "100.63.0.1", "2606:4700:4700::1111", "2a00:1450:4001::200e"]) {
      expect([ok, isPublicAddress(ok)]).toEqual([ok, true]);
    }
    for (const bad of ["127.0.0.1", "10.0.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "0.1.2.3", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fe80::abcd", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "kein-ip", ""]) {
      expect([bad, isPublicAddress(bad)]).toEqual([bad, false]);
    }
  });
});

describe("Egress-Proxy: CONNECT (HTTPS und beliebige TCP-Tunnel)", () => {
  it("baut für erlaubte Ziele einen Tunnel", async () => {
    const e = await echo();
    const p = await proxy({ allow: ["allowed.test"], ports: [e.port], hosts: { "allowed.test": "127.0.0.1" } });
    const c = await connect(p.port, `allowed.test:${e.port}`);
    expect(c.status).toBe(200);
    const answer = await new Promise<string>((resolve) => {
      c.socket.once("data", (d) => resolve(d.toString()));
      c.socket.write("ping");
    });
    expect(answer).toBe("echo:ping");
    expect(p.log).toEqual([`ALLOW CONNECT allowed.test:${e.port}`]);
  });

  it("verweigert nicht freigegebene Hosts und Ports, ohne zu verbinden", async () => {
    const e = await echo();
    const p = await proxy({ allow: ["allowed.test"], ports: [e.port], hosts: { "allowed.test": "127.0.0.1", "evil.test": "127.0.0.1" } });
    expect((await connect(p.port, `evil.test:${e.port}`)).status).toBe(403);
    expect((await connect(p.port, `allowed.test:${e.port + 1}`)).status).toBe(403);
    // IP-Adressen sind keine Hostnamen: abgelehnt (400), nie verbunden.
    expect([400, 403]).toContain((await connect(p.port, `127.0.0.1:${e.port}`)).status);
    expect([400, 403]).toContain((await connect(p.port, `0x7f.1:${e.port}`)).status);
    expect(e.connections()).toBe(0);
    expect(p.log.filter((l) => l.startsWith("ALLOW"))).toEqual([]);
  });

  it("ungültige Ziele: 400; nicht erreichbares Ziel: 502", async () => {
    const closedPort = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const port = (s.address() as AddressInfo).port;
        s.close(() => resolve(port));
      });
    });
    const p = await proxy({ allow: ["allowed.test"], ports: [closedPort], hosts: { "allowed.test": "127.0.0.1" } });
    expect((await connect(p.port, "ohne-port")).status).toBe(400);
    expect((await connect(p.port, `allowed.test:${closedPort}`)).status).toBe(502);
  });
});

describe("Allowlist", () => {
  const rules = parseAllowList(["api.github.com", "*.npmjs.org", "Registry.Example.TEST."]);

  it("exakte Hosts und Wildcards (nur Subdomains, nie die Domain selbst)", () => {
    expect(isHostAllowed(rules, "api.github.com")).toBe(true);
    expect(isHostAllowed(rules, "API.GitHub.com")).toBe(true);
    expect(isHostAllowed(rules, "github.com")).toBe(false);
    expect(isHostAllowed(rules, "evil.api.github.com")).toBe(false);
    expect(isHostAllowed(rules, "registry.npmjs.org")).toBe(true);
    expect(isHostAllowed(rules, "a.b.npmjs.org")).toBe(true);
    expect(isHostAllowed(rules, "npmjs.org")).toBe(false);
    expect(isHostAllowed(rules, "evilnpmjs.org")).toBe(false);
    expect(isHostAllowed(rules, "npmjs.org.evil.test")).toBe(false);
    expect(isHostAllowed(rules, "registry.example.test")).toBe(true);
    expect(isHostAllowed(rules, "127.0.0.1")).toBe(false);
    expect(isHostAllowed(rules, "")).toBe(false);
  });

  it.each(["*", "*.com", "1.2.3.4", "::1", "http://x.test", "a b.test", "", "*.*.test", "x*.test", "host:80", "-x.test"])("ungültiger Eintrag: %j", (entry) => {
    expect(() => parseAllowList([entry])).toThrow(/Allowlist/);
  });

  it("normalizeHost", () => {
    expect(normalizeHost("Foo.Test.")).toBe("foo.test");
    expect(normalizeHost("a_b.test")).toBeUndefined();
    expect(normalizeHost(42)).toBeUndefined();
  });

  it("eine leere Allowlist erlaubt nichts", async () => {
    const t = await target();
    const p = await proxy({ allow: [], ports: [t.port], hosts: { "allowed.test": "127.0.0.1" } });
    expect((await viaProxy(p.port, `http://allowed.test:${t.port}/`)).status).toBe(403);
    expect(t.seen).toEqual([]);
  });
});
