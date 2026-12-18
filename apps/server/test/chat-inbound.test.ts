import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { MAX_TEAMS_BODY_BYTES } from "../src/chat-inbound.js";
import { listen, type RunningServer } from "../src/server.js";
import { REGISTRY, teamsMessagingEndpoint, validateTeamsPublicUrl, FORMAT_VALIDATORS } from "../src/settings.js";
import { matchRoute } from "../src/roles.js";
import { mcpSetup, type McpHarness } from "./mcp-helpers.js";
import { UI_TOKEN } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const PATH = "/api/chat/teams/messages";
// Beispiel-Token nur zur Laufzeit zusammengesetzt (kein Token-Muster im Quelltext)
const fakeToken = (): string => ["eyJ", "hbGciOi", "J9"].join("") + "." + ["Zm9y", "ZWlnbg"].join("") + "." + "sig";
const activity = (): Record<string, unknown> => ({ type: "message", channelId: "msteams", serviceUrl: "https://smba.trafficmanager.net/emea/", text: "geheimer Fremdtext" });

type Ingest = (activity: unknown, authorization: string | undefined) => Promise<{ status: string }>;

interface Env {
  m: McpHarness;
  calls: { activity: unknown; authorization: string | undefined }[];
  setIngest(fn: Ingest): void;
  app: ReturnType<typeof createApp>;
  post(body: string, headers?: Record<string, string>): Promise<Response>;
}

async function env(options: { inbound?: boolean; plugin?: boolean; rateLimit?: number } = {}): Promise<Env> {
  const { inbound = true, plugin = true, rateLimit } = options;
  const m = await mcpSetup();
  if (inbound) await m.h.quine.settings.update({ "chat.teams.inbound": true });
  if (rateLimit !== undefined) m.h.quine.config.chatInboundRateLimit = rateLimit;
  const calls: Env["calls"] = [];
  let ingest: Ingest = async () => ({ status: "ok" });
  if (plugin) {
    const instance = {
      service: "teams",
      async ingest(a: unknown, authorization: string | undefined) {
        calls.push({ activity: a, authorization });
        return ingest(a, authorization);
      },
    };
    vi.spyOn(m.h.quine.host, "list").mockReturnValue([{ instance }] as never);
  }
  const app = createApp(m.h.quine);
  return {
    m,
    calls,
    setIngest: (fn) => void (ingest = fn),
    app,
    post: (body, headers = {}) => Promise.resolve(app.request(PATH, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("Teams-Eingang (Entscheidung 0042, Baustein D)", () => {
  it("Einstellung aus (Standard): 404, das Plugin wird nicht aufgerufen", async () => {
    const e = await env({ inbound: false });
    expect((await e.post(JSON.stringify(activity()))).status).toBe(404);
    expect(e.calls).toHaveLength(0);
    expect(e.m.h.quine.host.list).not.toHaveBeenCalled();
    const def = REGISTRY.find((d) => d.key === "chat.teams.inbound");
    expect(def).toMatchObject({ default: false, scope: "global" });
  });

  it("Teams-Plugin nicht geladen: 404", async () => {
    const e = await env({ plugin: false });
    expect((await e.post(JSON.stringify(activity()))).status).toBe(404);
  });

  it("gültige Aktivität: 200, der Empfänger wird einmal gerufen, der Header wird unverändert durchgereicht", async () => {
    const e = await env();
    const token = fakeToken();
    const res = await e.post(JSON.stringify(activity()), { authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    expect(e.calls).toHaveLength(1);
    expect(e.calls[0]?.authorization).toBe(`Bearer ${token}`);
    expect(e.calls[0]?.activity).toMatchObject({ channelId: "msteams" });
  });

  it.each(["ignored", "no-handler"])("%s: 200", async (status) => {
    const e = await env();
    e.setIngest(async () => ({ status }));
    expect((await e.post(JSON.stringify(activity()))).status).toBe(200);
  });

  it("unauthorized: 401 ohne Grund im Körper", async () => {
    const e = await env();
    e.setIngest(async () => ({ status: "unauthorized", reason: "Grund mit Fremdtext" }));
    const res = await e.post(JSON.stringify(activity()), { authorization: `Bearer ${fakeToken()}` });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("Fremdtext");
  });

  it("Fehler des Empfängers: 503, im Log kein Fremdtext und kein Token", async () => {
    const e = await env();
    const token = fakeToken();
    const reported: string[] = [];
    vi.spyOn(e.m.h.quine, "reportError").mockImplementation((error) => void reported.push(String((error as Error).message)));
    e.setIngest(async () => {
      throw new Error(`kaputt ${token} geheimer Fremdtext`);
    });
    const res = await e.post(JSON.stringify(activity()), { authorization: `Bearer ${token}` });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(token);
    expect(reported).toHaveLength(1);
    expect(reported[0]).not.toContain(token);
    expect(reported[0]).not.toContain("Fremdtext");
  });

  it("zu großer Körper: 413 (Content-Length und Streaming), Plugin nicht aufgerufen", async () => {
    const e = await env();
    const big = JSON.stringify({ ...activity(), pad: "x".repeat(MAX_TEAMS_BODY_BYTES) });
    expect((await e.post(big)).status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_TEAMS_BODY_BYTES));
        controller.enqueue(new Uint8Array(10));
        controller.close();
      },
    });
    const res = await e.app.request(PATH, { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    expect(e.calls).toHaveLength(0);
  });

  it("ungültiges JSON oder kein Objekt: 400", async () => {
    const e = await env();
    expect((await e.post("{nein")).status).toBe(400);
    expect((await e.post("[1]")).status).toBe(400);
    expect(e.calls).toHaveLength(0);
  });

  it("Ratenbegrenzung: 429 vor dem Plugin-Aufruf", async () => {
    const e = await env({ rateLimit: 2 });
    expect((await e.post(JSON.stringify(activity()))).status).toBe(200);
    expect((await e.post(JSON.stringify(activity()))).status).toBe(200);
    const res = await e.post(JSON.stringify(activity()));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(e.calls).toHaveLength(2);
  });

  it("erreichbar ohne Sitzung und ohne UI-Token, auch mit auth-Plugin; andere /api-Routen bleiben gesperrt", async () => {
    const e = await env();
    expect(e.m.h.quine.config.uiToken).toBe(UI_TOKEN);
    expect(e.m.h.quine.auth).toBeDefined();
    expect((await e.post(JSON.stringify(activity()))).status).toBe(200);
    expect((await e.app.request("/api/projects")).status).toBe(401);
    expect(matchRoute("POST", PATH)).toMatchObject({ right: "public" });
  });

  it("nur POST: GET auf der Route ist kein Eingang", async () => {
    const e = await env();
    expect((await e.app.request(PATH, { headers: { authorization: `Bearer ${UI_TOKEN}` } })).status).not.toBe(200);
    expect(e.calls).toHaveLength(0);
  });
});

describe("chat.teams.publicUrl", () => {
  const def = REGISTRY.find((d) => d.key === "chat.teams.publicUrl");
  it("Standard leer, global, nur https://", () => {
    expect(def).toMatchObject({ default: "", scope: "global", format: "teams-public-url" });
    expect(FORMAT_VALIDATORS["teams-public-url"]).toBe(validateTeamsPublicUrl);
    for (const ok of ["", "https://quine.example.org", "https://quine.example.org/", "https://quine.example.org/pfad"]) expect(validateTeamsPublicUrl(ok), ok).toBeNull();
    for (const bad of ["http://quine.example.org", "http://localhost:3001", "http://127.0.0.1", "quine.example.org", "https://a b.example.org", "https://user:pw@quine.example.org", "https://quine.example.org/?x=1", "https://quine.example.org/#f", "ftp://quine.example.org", " https://quine.example.org"])
      expect(validateTeamsPublicUrl(bad), bad).not.toBeNull();
  });

  it("ungültige Werte werden über die Einstellungen abgelehnt", async () => {
    const e = await env();
    await expect(e.m.h.quine.settings.update({ "chat.teams.publicUrl": "http://quine.example.org" })).rejects.toThrow();
    await e.m.h.quine.settings.update({ "chat.teams.publicUrl": "https://quine.example.org" });
    expect(def?.schema.safeParse("https://quine.example.org").success).toBe(true);
    expect(def?.schema.safeParse("http://x.example.org").success).toBe(false);
  });

  it("Messaging-Endpunkt ohne doppelten Schrägstrich", () => {
    expect(teamsMessagingEndpoint("")).toBeUndefined();
    expect(teamsMessagingEndpoint("  ")).toBeUndefined();
    expect(teamsMessagingEndpoint("https://q.example.org")).toBe("https://q.example.org/api/chat/teams/messages");
    expect(teamsMessagingEndpoint("https://q.example.org/")).toBe("https://q.example.org/api/chat/teams/messages");
    expect(teamsMessagingEndpoint("https://q.example.org/quine//")).toBe("https://q.example.org/quine/api/chat/teams/messages");
  });

  it("Einstellungsansicht nennt den Messaging-Endpunkt erst mit gesetzter Adresse", async () => {
    const e = await env();
    expect((await e.m.h.quine.settings.view()).teamsMessagingEndpoint).toBeUndefined();
    await e.m.h.quine.settings.update({ "chat.teams.publicUrl": "https://quine.example.org/" });
    expect((await e.m.h.quine.settings.view()).teamsMessagingEndpoint).toBe("https://quine.example.org/api/chat/teams/messages");
  });
});

describe("eigener Port für den Teams-Eingang", () => {
  const open: RunningServer[] = [];
  afterEach(async () => {
    while (open.length > 0) await open.pop()?.close();
  });

  it("ohne Einstellung lauscht kein zweiter Port", async () => {
    const e = await env();
    const server = await listen(e.m.h.quine, { port: 0, host: "127.0.0.1" });
    open.push(server);
    expect(server.chatInboundPort).toBeUndefined();
  });

  it("bedient nur diese Route; alles andere ist 404; Schalter und Plugin gelten auch hier", async () => {
    const e = await env();
    const server = await listen(e.m.h.quine, { port: 0, host: "127.0.0.1", chatInboundPort: 0, chatInboundHost: "127.0.0.1" });
    open.push(server);
    const port = server.chatInboundPort as number;
    expect(port).toBeGreaterThan(0);
    expect(port).not.toBe(server.port);
    for (const path of ["/health", "/api/projects", "/api/settings", "/worker/claim", "/events", "/", "/mcp"]) {
      for (const method of ["GET", "POST"]) expect((await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${UI_TOKEN}` } })).status, `${method} ${path}`).toBe(404);
    }
    const url = `http://127.0.0.1:${port}${PATH}`;
    const ok = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(activity()) });
    expect(ok.status).toBe(200);
    expect(e.calls).toHaveLength(1);
    await e.m.h.quine.settings.update({ "chat.teams.inbound": false });
    expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(404);
    expect(e.calls).toHaveLength(1);
  });
});
