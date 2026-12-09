import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAuthStateCache } from "@/lib/auth-mode";
import { forwardedForOf, requireSession, publicWsUrl, serverFetch, serverFetchStream, ServerError, serverUrl } from "@/lib/server-client";

// Cookies und Header der Anfrage: standardmäßig leer; Tests setzen `request`.
const request = vi.hoisted(() => ({ cookies: {} as Record<string, string>, headers: {} as Record<string, string> }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name in request.cookies ? { name, value: request.cookies[name] } : undefined) }),
  headers: async () => ({ get: (name: string) => request.headers[name] ?? null }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url}` });
  },
}));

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
  request.cookies = {};
  request.headers = {};
  process.env["QUINE_SERVER_URL"] = "http://server.test:3001/";
  process.env["QUINE_UI_TOKEN"] = TOKEN;
  delete process.env["QUINE_SERVER_PUBLIC_URL"];
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["QUINE_SERVER_URL"];
  delete process.env["QUINE_UI_TOKEN"];
});

describe("X-Forwarded-For nur mit QUINE_TRUST_PROXY=1", () => {
  const h = { get: (name: string) => (name === "x-forwarded-for" ? "203.0.113.7, 10.0.0.1" : null) };
  it("ohne die Variable (oder mit einem anderen Wert als 1) wird nichts weitergereicht", () => {
    expect(forwardedForOf(h, {})).toBeUndefined();
    expect(forwardedForOf(h, { QUINE_TRUST_PROXY: "true" })).toBeUndefined();
    expect(forwardedForOf(h, { QUINE_TRUST_PROXY: "0" })).toBeUndefined();
  });
  it("mit QUINE_TRUST_PROXY=1 geht der Wert unverändert weiter; fehlender Header: nichts", () => {
    expect(forwardedForOf(h, { QUINE_TRUST_PROXY: "1" })).toBe("203.0.113.7, 10.0.0.1");
    expect(forwardedForOf({ get: () => null }, { QUINE_TRUST_PROXY: "1" })).toBeUndefined();
  });
  it("serverFetch schickt den Header nur, wenn forwardedFor gesetzt ist", async () => {
    mockFetch(() => new Response("{}", { status: 200 }));
    await serverFetch("/api/x", { session: null });
    await serverFetch("/api/x", { session: null, forwardedFor: "203.0.113.7" });
    expect((calls[0]?.init.headers as Record<string, string>)["x-forwarded-for"]).toBeUndefined();
    expect((calls[1]?.init.headers as Record<string, string>)["x-forwarded-for"]).toBe("203.0.113.7");
  });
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
    expect(unreachable.details).toEqual({ address: serverUrl() });
    expect(JSON.stringify(unreachable.details)).not.toContain(TOKEN);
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

  describe("Sitzung (auth-Plugin, Entscheidung 0017)", () => {
    const SESSION = "sitzung-geheim-abcdef";

    it("hängt das Sitzungstoken aus dem Cookie als X-Quine-Session an, zusätzlich zum UI-Token", async () => {
      request.cookies["quine_auth"] = SESSION;
      mockFetch(() => Response.json({}));
      await serverFetch("/api/me");
      const headers = calls[0]?.init.headers as Record<string, string>;
      expect(headers["x-quine-session"]).toBe(SESSION);
      expect(headers["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(calls[0]?.url).not.toContain(SESSION);
    });

    it("ohne Cookie kein Sitzungs-Header; `session: null` ignoriert das Cookie (Anmeldung)", async () => {
      mockFetch(() => Response.json({}));
      await serverFetch("/api/me");
      expect((calls[0]?.init.headers as Record<string, string>)["x-quine-session"]).toBeUndefined();
      request.cookies["quine_auth"] = SESSION;
      await serverFetch("/api/auth/providers", { session: null });
      expect((calls[1]?.init.headers as Record<string, string>)["x-quine-session"]).toBeUndefined();
    });

    it("auch der Strom (Downloads) trägt die Sitzung", async () => {
      request.cookies["quine_auth"] = SESSION;
      mockFetch(() => new Response("patch"));
      await serverFetchStream("/api/runs/r1/patch");
      expect((calls[0]?.init.headers as Record<string, string>)["x-quine-session"]).toBe(SESSION);
    });

    it("das Sitzungstoken steht in keiner Fehlermeldung", async () => {
      request.cookies["quine_auth"] = SESSION;
      mockFetch(() => Response.json({ error: { code: "x", message: `Sitzung ${SESSION} kaputt` } }, { status: 500 }));
      expect(((await serverFetch("/api/x").catch((e: unknown) => e)) as Error).message).not.toContain(SESSION);
      mockFetch(() => {
        throw new TypeError(`fetch failed (x-quine-session: ${SESSION})`);
      });
      expect(((await serverFetch("/api/x").catch((e: unknown) => e)) as Error).message).not.toContain(SESSION);
    });

    it("401 mit Sitzung: Weiterleitung über /auth/expired zur Anmeldung, mit dem Pfad der Anfrage", async () => {
      request.cookies["quine_auth"] = SESSION;
      request.headers["x-quine-path"] = "/tasks/7?a=1";
      mockFetch(() => Response.json({ error: { code: "unauthorized", message: "Sitzung abgelaufen" } }, { status: 401 }));
      const error = (await serverFetch("/api/tasks").catch((e: unknown) => e)) as { digest?: string };
      expect(error.digest).toBe(`NEXT_REDIRECT;replace;/auth/expired?next=${encodeURIComponent("/tasks/7?a=1")}`);
    });

    it("401 ohne Sitzung oder mit redirectOn401: false bleibt ein ServerError", async () => {
      mockFetch(() => Response.json({ error: { code: "unauthorized", message: "nein" } }, { status: 401 }));
      expect(await serverFetch("/api/x").catch((e: unknown) => e)).toMatchObject({ status: 401, code: "unauthorized" });
      request.cookies["quine_auth"] = SESSION;
      expect(await serverFetch("/api/x", { redirectOn401: false }).catch((e: unknown) => e)).toMatchObject({ status: 401 });
    });

    it("403 wird ein ServerError mit der Meldung des Servers (kein Weiterleiten)", async () => {
      request.cookies["quine_auth"] = SESSION;
      mockFetch(() => Response.json({ error: { code: "forbidden", message: "Dafür fehlt die Rolle" } }, { status: 403 }));
      expect(await serverFetch("/api/projects", { method: "POST", body: {} }).catch((e: unknown) => e)).toMatchObject({ status: 403, message: "Dafür fehlt die Rolle" });
    });

    it("serverFetchStream: POST mit Strom als Body, Sitzungsheader, duplex half; Fehler ohne Token", async () => {
      request.cookies["quine_auth"] = SESSION;
      mockFetch(() => Response.json({ error: { code: "x", message: `Token ${TOKEN} und Sitzung ${SESSION}` } }, { status: 413 }));
      const body = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array([1, 2])), c.close()) });
      const error = (await serverFetchStream("/api/import/preview", { method: "POST", body, headers: { "content-type": "application/gzip" }, timeoutMs: 5000 }).catch((e: unknown) => e)) as ServerError;
      expect(error).toMatchObject({ status: 413, code: "x" });
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain(SESSION);
      const init = calls[0]?.init as RequestInit & { duplex?: string };
      expect(init.method).toBe("POST");
      expect(init.body).toBe(body);
      expect(init.duplex).toBe("half");
      const headers = init.headers as Record<string, string>;
      expect(headers["x-quine-session"]).toBe(SESSION);
      expect(headers["content-type"]).toBe("application/gzip");
      expect(headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    });

    it("serverFetchStream mit Text als Body setzt kein duplex; ohne init bleibt es ein GET", async () => {
      mockFetch(() => new Response("ok"));
      await serverFetchStream("/api/export", { method: "POST", body: "{}" });
      await serverFetchStream("/api/x");
      expect((calls[0]?.init as { duplex?: string }).duplex).toBeUndefined();
      expect(calls[1]?.init.method).toBe("GET");
    });

    it("requireSession: bei aktiver Anmeldung ohne Cookie wird verweigert, ohne den Server für die Aktion aufzurufen", async () => {
      resetAuthStateCache();
      mockFetch((url) => (url.endsWith("/api/auth/providers") ? Response.json([{ id: "a" }]) : new Response("x")));
      expect(await requireSession().catch((e: unknown) => e)).toMatchObject({ status: 401, code: "unauthenticated" });
      expect(await serverFetchStream("/api/export", { method: "POST", requireSession: true }).catch((e: unknown) => e)).toMatchObject({ status: 401 });
      expect(calls.every((c) => c.url.endsWith("/api/auth/providers"))).toBe(true);
      request.cookies["quine_auth"] = SESSION;
      expect(await requireSession()).toBe(SESSION);
    });

    it("requireSession ohne auth-Plugin: kein Cookie nötig, das UI-Token gilt wie bisher", async () => {
      resetAuthStateCache();
      mockFetch((url) => (url.endsWith("/api/auth/providers") ? Response.json([]) : new Response("x")));
      expect(await requireSession()).toBeUndefined();
      await serverFetchStream("/api/export", { method: "POST", requireSession: true });
      expect(calls.at(-1)?.url).toContain("/api/export");
    });
  });
});
