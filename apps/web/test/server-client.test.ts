import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publicWsUrl, serverFetch, ServerError, serverUrl } from "@/lib/server-client";

const TOKEN = "ui-token-geheim-123456";
const calls: { url: string; init: RequestInit }[] = [];

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): void {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  });
}

beforeEach(() => {
  calls.length = 0;
  process.env["QUINE_SERVER_URL"] = "http://server.test:3001/";
  process.env["QUINE_UI_TOKEN"] = TOKEN;
  delete process.env["QUINE_SERVER_PUBLIC_URL"];
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["QUINE_SERVER_URL"];
  delete process.env["QUINE_UI_TOKEN"];
});

describe("server-client (nur im Next.js-Server)", () => {
  it("schickt das UI-Token als Bearer-Header, nie in der URL; Anfrage ohne Cache", async () => {
    mockFetch(() => Response.json([{ id: "p1" }]));
    expect(await serverFetch("/api/projects")).toEqual([{ id: "p1" }]);
    expect(calls[0]?.url).toBe("http://server.test:3001/api/projects");
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.url).not.toContain(TOKEN);
    expect(calls[0]?.init.cache).toBe("no-store");
  });

  it("ohne QUINE_UI_TOKEN kein Authorization-Header; Body als JSON", async () => {
    delete process.env["QUINE_UI_TOKEN"];
    mockFetch(() => Response.json({ ok: true }, { status: 201 }));
    await serverFetch("/api/tasks", { method: "POST", body: { title: "x" } });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["authorization"]).toBeUndefined();
    expect(headers["content-type"]).toBe("application/json");
    expect(calls[0]?.init.body).toBe('{"title":"x"}');
  });

  it("Fehler des Servers werden zu ServerError mit Status, Code und Meldung im Klartext", async () => {
    mockFetch(() => Response.json({ error: { code: "repo_host_not_allowed", message: "Der Host evil.test ist nicht erlaubt", details: ["a"] } }, { status: 400 }));
    const error = (await serverFetch("/api/projects", { method: "POST", body: {} }).catch((e: unknown) => e)) as ServerError;
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ status: 400, code: "repo_host_not_allowed", message: "Der Host evil.test ist nicht erlaubt", details: ["a"] });
  });

  it("das Token steht in keiner Fehlermeldung, auch wenn der Server oder das Netz es wiedergeben", async () => {
    mockFetch(() => Response.json({ error: { code: "x", message: `Token ${TOKEN} abgelehnt` } }, { status: 401 }));
    expect(((await serverFetch("/api/x").catch((e: unknown) => e)) as Error).message).not.toContain(TOKEN);
    mockFetch(() => {
      throw new TypeError(`fetch failed (authorization: Bearer ${TOKEN})`);
    });
    const unreachable = (await serverFetch("/api/x").catch((e: unknown) => e)) as ServerError;
    expect(unreachable).toMatchObject({ status: 0, code: "unreachable" });
    expect(unreachable.message).not.toContain(TOKEN);
    expect(unreachable.message).toContain("nicht erreichbar");
  });

  it("Antwort ohne JSON bei Fehler: Meldung mit Statuscode", async () => {
    mockFetch(() => new Response("Bad Gateway", { status: 502 }));
    expect(((await serverFetch("/api/x").catch((e: unknown) => e)) as ServerError).message).toBe("HTTP 502");
  });

  it("Adressen: Standard 3001; WebSocket-Adresse aus der Server-Adresse oder QUINE_SERVER_PUBLIC_URL", () => {
    expect(serverUrl()).toBe("http://server.test:3001");
    expect(publicWsUrl()).toBe("ws://server.test:3001/events");
    process.env["QUINE_SERVER_PUBLIC_URL"] = "https://quine.example.org/";
    expect(publicWsUrl()).toBe("wss://quine.example.org/events");
    delete process.env["QUINE_SERVER_URL"];
    delete process.env["QUINE_SERVER_PUBLIC_URL"];
    expect(serverUrl()).toBe("http://127.0.0.1:3001");
  });
});
