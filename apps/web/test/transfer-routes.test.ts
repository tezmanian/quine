import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAuthStateCache } from "@/lib/auth-mode";
import { POST as exportPost } from "@/app/api/transfer/export/route";
import { POST as importPost } from "@/app/api/transfer/import/route";
import { POST as previewPost } from "@/app/api/transfer/preview/route";

const request = vi.hoisted(() => ({ cookies: {} as Record<string, string> }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name in request.cookies ? { name, value: request.cookies[name] } : undefined) }),
  headers: async () => ({ get: () => null }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url}` });
  },
}));

const TOKEN = "ui-token-geheim-123456";
const SESSION = "sitzung-geheim-abcdef";
const ALL_ACTIONS = { transferData: true };

interface Call {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}
const calls: Call[] = [];
let providers: unknown[] = [];
let me: { actions: Record<string, boolean> } = { actions: ALL_ACTIONS };
let transfer: (path: string) => Response = () => new Response("{}");

beforeEach(() => {
  calls.length = 0;
  request.cookies = {};
  providers = [];
  me = { actions: ALL_ACTIONS };
  transfer = () => Response.json({});
  resetAuthStateCache();
  process.env["QUINE_SERVER_URL"] = "http://server.test:3001";
  process.env["QUINE_UI_TOKEN"] = TOKEN;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method ?? "GET", headers: { ...(init.headers as Record<string, string>) }, body: init.body });
    if (path === "/api/auth/providers") return Response.json(providers);
    if (path === "/api/me") return Response.json(me);
    return transfer(path);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["QUINE_SERVER_URL"];
  delete process.env["QUINE_UI_TOKEN"];
});

const transferCalls = (): Call[] => calls.filter((c) => c.path.startsWith("/api/export") || c.path.startsWith("/api/import"));

function req(path: string, init: { body?: string; type?: string; headers?: Record<string, string> } = {}): NextRequest {
  return new NextRequest(`http://web.test${path}`, {
    method: "POST",
    headers: { host: "web.test", "content-type": init.type ?? "application/x-www-form-urlencoded", ...(init.headers ?? {}) },
    body: init.body ?? "project=p1&tasks=p1",
  });
}
const exportReq = (body = "project=p1&tasks=p1", headers?: Record<string, string>) => req("/api/transfer/export", { body, ...(headers ? { headers } : {}) });
const previewReq = (headers?: Record<string, string>) => req("/api/transfer/preview", { type: "application/gzip", body: "gzipdata", ...(headers ? { headers } : {}) });
const importReq = (headers?: Record<string, string>) => req("/api/transfer/import", { type: "application/json", body: JSON.stringify({ importId: "a".repeat(32), decisions: {} }), ...(headers ? { headers } : {}) });

const ROUTES = [
  ["Export", () => exportPost(exportReq())],
  ["Vorschau", () => previewPost(previewReq())],
  ["Import", () => importPost(importReq())],
] as const;

describe("Torwächter", () => {
  for (const [name, run] of ROUTES) {
    it(`${name}: als viewer 403, die Transfer-Route des Servers wird nicht aufgerufen`, async () => {
      providers = [{ id: "auth" }];
      request.cookies["quine_auth"] = SESSION;
      me = { actions: { transferData: false } };
      const res = await run();
      expect(res.status).toBe(403);
      expect(transferCalls()).toEqual([]);
    });

    it(`${name}: als admin tragen alle Aufrufe (auch /api/me) den Sitzungsheader`, async () => {
      providers = [{ id: "auth" }];
      request.cookies["quine_auth"] = SESSION;
      const res = await run();
      expect(res.status).toBeLessThan(400);
      expect(transferCalls().length).toBe(1);
      for (const c of calls.filter((x) => x.path !== "/api/auth/providers")) expect(c.headers["x-quine-session"]).toBe(SESSION);
    });

    it(`${name}: bei aktiver Anmeldung ohne Cookie 401 und kein Aufruf mit dem UI-Token`, async () => {
      providers = [{ id: "auth" }];
      const res = await run();
      expect(res.status).toBe(401);
      expect(calls.filter((c) => c.path !== "/api/auth/providers")).toEqual([]);
    });

    it(`${name}: ohne auth-Plugin geht der Aufruf mit dem UI-Token wie bisher`, async () => {
      const res = await run();
      expect(res.status).toBeLessThan(400);
      expect(transferCalls().length).toBe(1);
      expect(transferCalls()[0]?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(transferCalls()[0]?.headers["x-quine-session"]).toBeUndefined();
    });
  }

  it("fremder Ursprung → 403, ohne Serveraufruf", async () => {
    for (const headers of [{ origin: "http://evil.test" } as Record<string, string>, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "null" }]) {
      expect((await exportPost(exportReq("project=p1", headers))).status).toBe(403);
      expect((await previewPost(previewReq(headers))).status).toBe(403);
      expect((await importPost(importReq(headers))).status).toBe(403);
    }
    expect(calls.filter((c) => c.path !== "/api/auth/providers")).toEqual([]);
  });

  it("derselbe Ursprung ist erlaubt (Origin oder Sec-Fetch-Site, auch hinter einem Proxy)", async () => {
    expect((await exportPost(exportReq("project=p1", { origin: "http://web.test" }))).status).toBe(200);
    expect((await exportPost(exportReq("project=p1", { "sec-fetch-site": "same-origin" }))).status).toBe(200);
    expect((await exportPost(exportReq("project=p1", { origin: "https://quine.example.org", "x-forwarded-host": "quine.example.org" }))).status).toBe(200);
  });
});

describe("Export", () => {
  it("reicht Datei, Dateiname und Länge durch; weder UI-Token noch Sitzungstoken stehen in der Antwort", async () => {
    providers = [{ id: "auth" }];
    request.cookies["quine_auth"] = SESSION;
    transfer = () =>
      new Response("GZIP-INHALT", { headers: { "content-type": "application/gzip", "content-length": "11", "content-disposition": 'attachment; filename="quine-export-2026-12-08.json.gz"' } });
    const res = await exportPost(exportReq("project=p1&tasks=p1&events=p1&global=on"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="quine-export-2026-12-08.json.gz"');
    expect(res.headers.get("content-length")).toBe("11");
    expect(await res.text()).toBe("GZIP-INHALT");
    expect([...res.headers.values()].join("\n")).not.toContain(TOKEN);
    expect([...res.headers.values()].join("\n")).not.toContain(SESSION);
    const sent = transferCalls()[0];
    expect(sent?.method).toBe("POST");
    expect(JSON.parse(sent?.body as string)).toEqual({ projects: [{ id: "p1", tasks: true, events: true }], global: true, plugins: false, users: false });
  });

  it("nichts ausgewählt oder ungültige Felder: Weiterleitung mit Code, ohne Serveraufruf", async () => {
    for (const [body, code] of [["", "nothing_selected"], ["evil=1&project=p1", "invalid_form"]] as const) {
      const res = await exportPost(exportReq(body));
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`/admin/transfer?exportError=${code}`);
    }
    expect(transferCalls()).toEqual([]);
  });

  const fail = (status: number, code: string, message: string, details?: unknown) => () => Response.json({ error: { code, message, details } }, { status });
  it.each([
    [400, "validation_failed", "Nichts ausgewählt", "nothing_selected"],
    [413, "export_too_large", "zu groß", "export_too_large"],
    [409, "export_running", "läuft schon", "export_running"],
    [500, "boom", "Interner Fehler mit Wert supergeheim", "failed"],
  ])("Serverfehler %i wird zur 303-Weiterleitung mit Code %s, ohne Servermeldung", async (status, code, message, expected) => {
    transfer = fail(status, code, message);
    const res = await exportPost(exportReq());
    expect(res.status).toBe(303);
    const location = res.headers.get("location") ?? "";
    expect(location).toBe(`/admin/transfer?exportError=${expected}`);
    expect(location).not.toContain("supergeheim");
    expect(await res.text()).toBe("");
  });

  it("422 secret_in_export: nur der Name des Secrets in der Weiterleitung, nie der Wert", async () => {
    transfer = fail(422, "secret_in_export", "Der Export enthält bekannte Secrets (QUINE_UI_TOKEN) wert-123", { secrets: ["QUINE_UI_TOKEN"] });
    const res = await exportPost(exportReq());
    expect(res.status).toBe(303);
    const url = new URL(res.headers.get("location") ?? "", "http://web.test");
    expect(url.searchParams.get("exportError")).toBe("secret_in_export");
    expect(url.searchParams.get("secret")).toBe("QUINE_UI_TOKEN");
    expect(url.toString()).not.toContain("wert-123");
  });

  it("Server nicht erreichbar → Code unreachable", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (new URL(url).pathname === "/api/auth/providers") return Response.json([]);
      if (new URL(url).pathname === "/api/me") return Response.json(me);
      throw new TypeError(`fetch failed ${TOKEN}`);
    });
    const res = await exportPost(exportReq());
    expect(res.headers.get("location")).toBe("/admin/transfer?exportError=unreachable");
  });
});

describe("Vorschau und Import", () => {
  it("Vorschau schickt die Datei als application/gzip mit duplex half und gibt JSON zurück", async () => {
    transfer = () => Response.json({ importId: "a".repeat(32) });
    const res = await previewPost(previewReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ importId: "a".repeat(32) });
    const c = transferCalls()[0];
    expect(c?.path).toBe("/api/import/preview");
    expect(c?.headers["content-type"]).toBe("application/gzip");
  });

  it("413 und 409 des Servers werden durchgereicht (ohne Token in der Meldung)", async () => {
    transfer = () => Response.json({ error: { code: "upload_too_large", message: `zu groß ${TOKEN}` } }, { status: 413 });
    const res = await previewPost(previewReq());
    expect(res.status).toBe(413);
    expect(JSON.stringify(await res.json())).not.toContain(TOKEN);
    transfer = () => Response.json({ error: { code: "import_running", message: "läuft" } }, { status: 409 });
    expect((await importPost(importReq())).status).toBe(409);
  });

  it("Import schickt importId und Entscheidungen als JSON; 404 import_expired wird durchgereicht", async () => {
    transfer = () => Response.json({ imported: {} });
    expect((await importPost(importReq())).status).toBe(200);
    expect(JSON.parse(transferCalls()[0]?.body as string)).toEqual({ importId: "a".repeat(32), decisions: {} });
    transfer = () => Response.json({ error: { code: "import_expired", message: "abgelaufen" } }, { status: 404 });
    const res = await importPost(importReq());
    expect(res.status).toBe(404);
    // Text zum Code in der Sprache der Anfrage (Deutsch ohne Cookie)
    expect(await res.json()).toEqual({ error: { code: "import_expired", message: "Die Importdatei ist abgelaufen oder unbekannt, bitte erneut hochladen" } });
    request.cookies["quine-lang"] = "en";
    expect(await (await importPost(importReq())).json()).toEqual({ error: { code: "import_expired", message: "The import file has expired or is unknown, please upload it again" } });
    // unbekannter Code: Text des Servers
    transfer = () => Response.json({ error: { code: "etwas_neues", message: "Servertext" } }, { status: 422 });
    expect(await (await importPost(importReq())).json()).toEqual({ error: { code: "etwas_neues", message: "Servertext" } });
  });
});
