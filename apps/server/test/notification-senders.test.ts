import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { NotificationMessage } from "../src/notification-format.js";
import { checkUrl, ntfyPayload, sendNotification, webhookPayload, type Mail, type ResolvedTarget } from "../src/notification-senders.js";

const message: NotificationMessage = { event: "run-failed", projectId: "p1", title: "Lauf fehlgeschlagen · Projekt", text: "Aufgabe – kaputt", link: "https://quine.example.org/tasks/t1", taskId: "t1" };
const servers: (Server | NetServer)[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: string;
}
async function httpServer(handler: (req: Seen, res: import("node:http").ServerResponse) => void): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      const s = { method: req.method, url: req.url, headers: req.headers, body };
      seen.push(s);
      handler(s, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const deps = { quineHosts: [], retryDelayMs: 0 };
const hook = (url: string, over: Partial<ResolvedTarget> = {}): ResolvedTarget => ({ kind: "webhook", url, internal: true, ...over });

describe("Webhook", () => {
  it("POST mit JSON: text (Slack), content (Discord) und strukturierte Felder", async () => {
    const s = await httpServer((_, res) => res.writeHead(200).end("geheime Antwort"));
    const r = await sendNotification(hook(`${s.url}/hook`), message, deps);
    expect(r).toEqual({ ok: true, code: "ok" });
    expect(s.seen[0]?.method).toBe("POST");
    expect(s.seen[0]?.url).toBe("/hook");
    expect(s.seen[0]?.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(s.seen[0]?.body ?? "{}");
    expect(body.text).toBe(body.content);
    expect(body.text).toContain("Lauf fehlgeschlagen");
    expect(body).toMatchObject({ event: "run-failed", taskId: "t1", link: message.link, message: "Aufgabe – kaputt" });
  });

  it("Token als Authorization-Kopfzeile; der Wert steht nie im Ergebnis", async () => {
    const s = await httpServer((_, res) => res.writeHead(401).end("Bearer geheimer-token"));
    const r = await sendNotification(hook(s.url, { token: "geheimer-token" }), message, deps);
    expect(s.seen[0]?.headers["authorization"]).toBe("geheimer-token");
    expect(r).toEqual({ ok: false, code: "http_401" });
    expect(JSON.stringify(r)).not.toContain("geheimer");
  });

  it("folgt keinen Umleitungen", async () => {
    const target = await httpServer((_, res) => res.writeHead(200).end());
    const s = await httpServer((_, res) => res.writeHead(302, { location: `${target.url}/x` }).end());
    const r = await sendNotification(hook(s.url), message, deps);
    expect(r).toEqual({ ok: false, code: "redirect" });
    expect(target.seen).toHaveLength(0);
    expect(s.seen).toHaveLength(1);
  });

  it("zwei Versuche bei 5xx, kein Wiederholen bei 4xx", async () => {
    let n = 0;
    const s = await httpServer((_, res) => res.writeHead(++n === 1 ? 503 : 200).end());
    expect(await sendNotification(hook(s.url), message, deps)).toEqual({ ok: true, code: "ok" });
    expect(s.seen).toHaveLength(2);
    const bad = await httpServer((_, res) => res.writeHead(500).end());
    expect((await sendNotification(hook(bad.url), message, deps)).code).toBe("http_500");
    expect(bad.seen).toHaveLength(2);
    const nf = await httpServer((_, res) => res.writeHead(404).end());
    await sendNotification(hook(nf.url), message, deps);
    expect(nf.seen).toHaveLength(1);
  });

  it("Zeitlimit", async () => {
    const s = await httpServer(() => undefined);
    const r = await sendNotification(hook(s.url), message, { ...deps, timeoutMs: 80 });
    expect(r).toEqual({ ok: false, code: "timeout" });
    expect(s.seen).toHaveLength(2);
    for (const sv of servers) sv.close();
  });

  it("private und lokale Ziele ohne Markierung „intern“ blockiert; es wird nichts gesendet", async () => {
    const s = await httpServer((_, res) => res.writeHead(200).end());
    expect(await sendNotification(hook(s.url, { internal: false }), message, deps)).toEqual({ ok: false, code: "blocked" });
    expect(s.seen).toHaveLength(0);
    for (const url of ["https://localhost/x", "https://127.0.0.1/x", "https://10.1.2.3/x", "https://[::1]/x", "https://169.254.169.254/x", "https://intern.corp/x", "https://quine.example.org/x", "http://hooks.example.org/x", "https://u:p@hooks.example.org/x"]) {
      expect(checkUrl(url, false, ["quine.example.org"]), url).toBe("blocked");
    }
    expect(checkUrl("https://hooks.example.org/x", false, [])).toBeUndefined();
    expect(checkUrl("http://127.0.0.1:1/x", true, [])).toBeUndefined();
    expect(checkUrl("kein url", true, [])).toBe("invalid");
  });
});

describe("ntfy", () => {
  it("POST als JSON an den Server mit Thema, Titel, Priorität, Klick-Link und Bearer-Token", async () => {
    const s = await httpServer((_, res) => res.writeHead(200).end());
    const r = await sendNotification({ kind: "ntfy", url: `${s.url}/`, topic: "alarm", token: "tk_abc", internal: true }, message, deps);
    expect(r.ok).toBe(true);
    expect(s.seen[0]?.headers["authorization"]).toBe("Bearer tk_abc");
    expect(JSON.parse(s.seen[0]?.body ?? "{}")).toEqual({ topic: "alarm", title: message.title, message: message.text, priority: 4, click: message.link });
  });
  it("Standardserver ist öffentlich; ohne Thema ungültig; localhost blockiert", async () => {
    expect(ntfyPayload("t", { ...message, event: "merged" })).toMatchObject({ priority: 3 });
    expect(await sendNotification({ kind: "ntfy", url: "http://localhost:1", topic: "t", internal: false }, message, deps)).toEqual({ ok: false, code: "blocked" });
    expect(await sendNotification({ kind: "ntfy", internal: false }, message, deps)).toEqual({ ok: false, code: "invalid" });
    const seen: string[] = [];
    const fake = (async (url: string) => (seen.push(url), new Response(null, { status: 200 }))) as unknown as typeof fetch;
    expect((await sendNotification({ kind: "ntfy", topic: "t", internal: false }, message, { ...deps, fetch: fake })).ok).toBe(true);
    expect(seen).toEqual(["https://ntfy.sh/"]);
  });
});

describe("E-Mail", () => {
  const smtp = { host: "127.0.0.1", port: 25, from: "quine@example.org", secure: "none" as const };
  const mail: ResolvedTarget = { kind: "email", to: ["ops@example.org"], internal: false };

  it("ohne SMTP in der Umgebung: nicht eingerichtet", async () => {
    expect(await sendNotification(mail, message, deps)).toEqual({ ok: false, code: "unconfigured" });
  });

  it("gefälschter Transport bekommt Absender aus der Umgebung, Empfänger, Betreff und Text", async () => {
    const got: Mail[] = [];
    const r = await sendNotification(mail, message, { ...deps, smtp, transport: async (_c, m) => void got.push(m) });
    expect(r.ok).toBe(true);
    expect(got[0]).toMatchObject({ from: "quine@example.org", to: ["ops@example.org"], subject: message.title });
    expect(got[0]?.text).toContain(message.link);
  });

  it("Fehler des Transports werden zum Code ohne Text; Adressen mit Zeilenumbruch abgewiesen", async () => {
    const r = await sendNotification(mail, message, { ...deps, smtp, transport: async () => { throw Object.assign(new Error("passwort=geheim"), { code: "smtp_535" }); } });
    expect(r).toEqual({ ok: false, code: "smtp_535" });
    expect(await sendNotification({ ...mail, to: ["a@example.org\r\nBcc: x@y.z"] }, message, { ...deps, smtp, transport: async () => undefined })).toEqual({ ok: false, code: "invalid" });
  });

  it("echter SMTP-Dialog gegen einen lokalen Testserver (EHLO, AUTH PLAIN, MAIL, RCPT, DATA)", async () => {
    const lines: string[] = [];
    let data = "";
    const server = createNetServer((sock) => {
      let inData = false;
      sock.write("220 test\r\n");
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString();
        let i: number;
        while ((i = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (inData) {
            if (line === ".") {
              inData = false;
              sock.write("250 ok\r\n");
            } else data += `${line}\n`;
            continue;
          }
          lines.push(line);
          if (line.startsWith("EHLO")) sock.write("250-test\r\n250 AUTH PLAIN\r\n");
          else if (line.startsWith("AUTH")) sock.write("235 ok\r\n");
          else if (line === "DATA") {
            inData = true;
            sock.write("354 go\r\n");
          } else if (line === "QUIT") sock.end("221 bye\r\n");
          else sock.write("250 ok\r\n");
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const r = await sendNotification({ ...mail, to: ["a@example.org", "b@example.org"] }, message, { ...deps, smtp: { ...smtp, port, user: "u", password: "pw" } });
    expect(r).toEqual({ ok: true, code: "ok" });
    expect(lines[0]).toBe("EHLO quine");
    expect(lines.some((l) => l === `AUTH PLAIN ${Buffer.from("\0u\0pw").toString("base64")}`)).toBe(true);
    expect(lines).toEqual(expect.arrayContaining(["MAIL FROM:<quine@example.org>", "RCPT TO:<a@example.org>", "RCPT TO:<b@example.org>"]));
    expect(data).toMatch(/^Subject: /m);
    expect(data).toContain("a@example.org");
    expect(data).toContain("b@example.org");
    const flat = data.replace(/=\n/g, "").replace(/\n/g, "");
    expect(flat.includes(message.link ?? "?") || Buffer.from(data.split("\n\n").slice(1).join("").replace(/\n/g, ""), "base64").toString().includes(message.link ?? "?")).toBe(true);
  });

  it("starttls verlangt, Server ohne STARTTLS: Fehler ohne Text, Passwort wird nie gesendet", async () => {
    const lines: string[] = [];
    const server = createNetServer((sock) => {
      sock.write("220 test\r\n");
      sock.on("data", (d) => {
        for (const line of d.toString().split("\r\n").filter(Boolean)) {
          lines.push(line);
          sock.write(line.startsWith("EHLO") ? "250-test\r\n250 AUTH PLAIN\r\n" : "250 ok\r\n");
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const r = await sendNotification(mail, message, { ...deps, smtp: { ...smtp, port, secure: "starttls", user: "u", password: "geheimespasswort" } });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("geheimespasswort");
    expect(lines.join("\n")).not.toContain(Buffer.from("\0u\0geheimespasswort").toString("base64"));
    expect(lines.some((l) => l.startsWith("AUTH") || l.startsWith("MAIL"))).toBe(false);
  });

  it("Fehlertext von nodemailer (Host, Passwort) landet weder im Ergebnis noch im Transportfehler", async () => {
    const { smtpTransport } = await import("../src/notification-senders.js");
    const err = await smtpTransport({ ...smtp, port: 1, user: "u", password: "geheimespasswort" }, { from: "a@b.c", to: ["d@e.f"], subject: "x", text: "y" }, 500).catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain("geheimespasswort");
    expect(String((err as Error).message)).not.toContain("127.0.0.1");
  });

  it("Betreff mit Zeilenumbruch: keine eingeschleuste Kopfzeile", async () => {
    let data = "";
    const server = createNetServer((sock) => {
      let inData = false;
      sock.write("220 test\r\n");
      sock.on("data", (d) => {
        for (const line of d.toString().split("\r\n")) {
          if (inData) {
            if (line === ".") {
              inData = false;
              sock.write("250 ok\r\n");
            } else data += `${line}\n`;
          } else if (line.startsWith("EHLO")) sock.write("250 test\r\n");
          else if (line === "DATA") {
            inData = true;
            sock.write("354 go\r\n");
          } else if (line === "QUIT") sock.end("221 bye\r\n");
          else if (line !== "") sock.write("250 ok\r\n");
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const r = await sendNotification(mail, { ...message, title: "Gemergt\r\nBcc: x@y.z" }, { ...deps, smtp: { ...smtp, port } });
    expect(r.ok).toBe(true);
    expect(data.split("\n\n")[0]).not.toMatch(/^Bcc:/m);
  });

  it("ein Fehlercode des Servers wird zu smtp_<code>", async () => {
    const server = createNetServer((sock) => {
      sock.write("220 test\r\n");
      sock.on("data", () => sock.write("554 geheimer Text\r\n"));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const r = await sendNotification(mail, message, { ...deps, smtp: { ...smtp, port: (server.address() as AddressInfo).port } });
    expect(r).toEqual({ ok: false, code: "smtp_554" });
  });
});

describe("Nutzlast", () => {
  it("webhookPayload enthält kein Feld außer den gelisteten", () => {
    expect(Object.keys(webhookPayload(message)).sort()).toEqual(["content", "event", "eventLabel", "link", "message", "project", "taskId", "text", "title"]);
  });
});
