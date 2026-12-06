import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { silentLogger } from "../src/log.js";
import { startQuine } from "../src/quine.js";
import { listen, type RunningServer } from "../src/server.js";
import { TOKEN, setup, sleep, tempDir } from "./helpers.js";

const UI = "ui-token-123";
const servers: RunningServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  for (const s of servers.splice(0)) await s.close();
});

describe("UI-Token (QUINE_UI_TOKEN)", () => {
  it("ohne UI-Token (lokal) ist /api offen", async () => {
    const h = await setup();
    expect((await h.api("GET", "/api/projects")).status).toBe(200);
  });

  it("mit UI-Token verlangt /api einen Bearer-Token; /health bleibt offen", async () => {
    const h = await setup({ config: { uiToken: UI } });
    for (const [method, path] of [
      ["GET", "/api/projects"],
      ["POST", "/api/projects"],
      ["GET", "/api/tasks"],
      ["POST", "/api/tasks/x/cancel"],
      ["GET", "/api/plugins"],
      ["PUT", "/api/plugins/@quine/plugin-storage-sqlite/config"],
      ["GET", "/api/gibt-es-nicht"],
    ] as const) {
      const r = await h.request<{ error: { code: string } }>(method, path, method === "GET" ? undefined : {});
      expect([method, path, r.status]).toEqual([method, path, 401]);
      expect(r.json.error.code).toBe("unauthorized");
      expect(r.res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    }
    expect((await h.request("GET", "/health")).status).toBe(200);
  });

  it.each([
    ["falsches Token", `Bearer falsch`],
    ["Token des Workers", `Bearer ${TOKEN}`],
    ["Basic statt Bearer", `Basic ${UI}`],
    ["Token mit Anhang", `Bearer ${UI}x`],
    ["leer", "Bearer "],
  ])("abgewiesen: %s", async (_label, authorization) => {
    const h = await setup({ config: { uiToken: UI } });
    expect((await h.request("GET", "/api/projects", undefined, { authorization })).status).toBe(401);
  });

  it("mit richtigem Token läuft die API; abgewiesene Aufrufe ändern nichts", async () => {
    const h = await setup({ config: { uiToken: UI } });
    const headers = { authorization: `Bearer ${UI}` };
    const body = { name: "P", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake" };
    expect((await h.request("POST", "/api/projects", body)).status).toBe(401);
    expect((await h.request("GET", "/api/projects", undefined, headers)).json).toEqual([]);
    const created = await h.request<{ id: string }>("POST", "/api/projects", body, headers);
    expect(created.status).toBe(201);
    expect((await h.request("GET", `/api/projects/${created.json.id}`, undefined, headers)).status).toBe(200);
    expect(((await h.request("GET", "/api/projects", undefined, headers)).json as unknown[]).length).toBe(1);
  });

  it("das UI-Token öffnet die Worker-API nicht, das Worker-Token nicht die UI", async () => {
    const h = await setup({ config: { uiToken: UI } });
    expect((await h.worker("/claim", {}, UI)).status).toBe(401);
    expect((await h.worker("/claim", {}, TOKEN)).status).toBe(204);
    expect((await h.request("GET", "/api/projects", undefined, { authorization: `Bearer ${TOKEN}` })).status).toBe(401);
  });

  it("/events verlangt das UI-Token als Header oder ein Ticket; ?access_token= gibt es nicht mehr", async () => {
    const h = await setup({ config: { uiToken: UI } });
    const app = createApp(h.quine);
    expect((await app.request("/events")).status).toBe(401);
    expect((await app.request("/events?ticket=falsch")).status).toBe(401);
    expect((await app.request("/events", { headers: { authorization: "Bearer falsch" } })).status).toBe(401);
    // Mit Token geht es bis zur WebSocket-Aushandlung (ohne Upgrade-Header kein Erfolg, aber auch kein 401).
    expect((await app.request("/events", { headers: { authorization: `Bearer ${UI}` } })).status).not.toBe(401);
    expect((await app.request(`/events?access_token=${UI}`)).status).toBe(401); // entfernt (Entscheidung 0013)
  });

  it("WebSocket: ohne Token kein Verbindungsaufbau, mit Token kommen die Ereignisse", async () => {
    const h = await setup({ config: { uiToken: UI } });
    const server = await listen(h.quine, { port: 0, host: "127.0.0.1" });
    servers.push(server);

    const denied = new WebSocket(`ws://127.0.0.1:${server.port}/events`);
    sockets.push(denied);
    const outcome = await new Promise<string>((resolve) => {
      denied.addEventListener("open", () => resolve("open"), { once: true });
      denied.addEventListener("error", () => resolve("error"), { once: true });
      denied.addEventListener("close", () => resolve("close"), { once: true });
    });
    expect(outcome).not.toBe("open");
    expect(h.quine.hub.size).toBe(0);

    const ticket = await fetch(`http://127.0.0.1:${server.port}/api/events-ticket`, { method: "POST", headers: { authorization: `Bearer ${UI}` } });
    expect(ticket.status).toBe(200);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/events?ticket=${((await ticket.json()) as { ticket: string }).ticket}`);
    sockets.push(ws);
    const messages: { type: string }[] = [];
    ws.addEventListener("message", (e) => messages.push(JSON.parse(String(e.data)) as { type: string }));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("Verbindung mit Token abgelehnt")), { once: true });
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/api/projects`, {
      method: "POST",
      headers: { authorization: `Bearer ${UI}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "P", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake" }),
    });
    expect(res.status).toBe(201);
    const project = (await res.json()) as { id: string };
    const task = await fetch(`http://127.0.0.1:${server.port}/api/tasks`, {
      method: "POST",
      headers: { authorization: `Bearer ${UI}`, "content-type": "application/json" },
      body: JSON.stringify({ projectId: project.id, title: "t" }),
    });
    expect(task.status).toBe(201);
    for (let i = 0; i < 100 && messages.length < 3; i++) await sleep(20);
    expect(messages.map((m) => m.type)).toEqual(["task.created", "task.status", "task.status"]);
  });
});

describe("Start nur mit UI-Token, wenn der Server von außen erreichbar ist", () => {
  const start = (env: Record<string, string>) =>
    startQuine({ env: { QUINE_DATA_DIR: tempDir(), ...env }, logger: silentLogger, pluginLogger: () => silentLogger });

  it.each(["0.0.0.0", "192.168.0.10", "::"])("QUINE_HOST=%s ohne QUINE_UI_TOKEN: Start schlägt fehl", async (host) => {
    await expect(start({ QUINE_HOST: host })).rejects.toThrow(/QUINE_UI_TOKEN/);
  });

  it("QUINE_HOST=0.0.0.0 mit QUINE_UI_TOKEN startet und schützt /api", async () => {
    const quine = await start({ QUINE_HOST: "0.0.0.0", QUINE_UI_TOKEN: UI });
    try {
      const app = createApp(quine);
      expect((await app.request("/api/projects")).status).toBe(401);
      expect((await app.request("/api/projects", { headers: { authorization: `Bearer ${UI}` } })).status).toBe(200);
    } finally {
      await quine.close();
    }
  });

  it("lokale Adressen starten ohne Token", async () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      const quine = await start({ QUINE_HOST: host });
      expect(quine.config.uiToken).toBeUndefined();
      await quine.close();
    }
  });

  it("das UI-Token steht weder in /health noch in der Plugin-Liste noch im Log", async () => {
    const lines: string[] = [];
    const log = { debug() {}, info: (m: string, d?: unknown) => lines.push(`${m} ${JSON.stringify(d)}`), warn: (m: string, d?: unknown) => lines.push(`${m} ${JSON.stringify(d)}`), error: (m: string, d?: unknown) => lines.push(`${m} ${JSON.stringify(d)}`) };
    const quine = await startQuine({
      env: { QUINE_DATA_DIR: tempDir(), QUINE_UI_TOKEN: UI, QUINE_WORKER_TOKEN: TOKEN },
      logger: log,
      pluginLogger: () => log,
    });
    try {
      const app = createApp(quine);
      const headers = { authorization: `Bearer ${UI}` };
      const texts = [await (await app.request("/health")).text(), await (await app.request("/api/plugins", { headers })).text()];
      for (const text of [...texts, lines.join("\n")]) {
        expect(text).not.toContain(UI);
        expect(text).not.toContain(TOKEN);
      }
    } finally {
      await quine.close();
    }
  });
});
