import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/runs/[id]/patch/route";
import { getRun, listRuns } from "@/lib/api";
import { ctxDe, ctxEn } from "./helpers/i18n";
import { formatBytes, patchFileName, patchInstructions, showsPatch } from "@/lib/patch";
import { ServerError, serverFetchStream } from "@/lib/server-client";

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
  process.env["QUINE_SERVER_URL"] = "http://server.test:3001";
  process.env["QUINE_UI_TOKEN"] = TOKEN;
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["QUINE_SERVER_URL"];
  delete process.env["QUINE_UI_TOKEN"];
});

describe("Hilfen für den Patch", () => {
  it("Dateiname wie beim Server: quine-<Aufgabe>-<Lauf>.patch, nur sichere Zeichen", () => {
    expect(patchFileName("t1", "r1")).toBe("quine-t1-r1.patch");
    expect(patchFileName("0190-ab", "../x y")).toBe("quine-0190-ab-___x_y.patch");
  });

  it("Größenformat", () => {
    expect(formatBytes(0, ctxDe.format)).toBe("0 B");
    expect(formatBytes(512, ctxDe.format)).toBe("512 B");
    expect(formatBytes(1536, ctxDe.format)).toBe("1,5 kB");
    expect(formatBytes(1536, ctxEn.format)).toBe("1.5 kB");
    expect(formatBytes(2.5 * 1024 * 1024, ctxDe.format)).toBe("2,5 MB");
    expect(formatBytes(-1, ctxDe.format)).toBe("?");
    expect(formatBytes(Number.NaN, ctxDe.format)).toBe("?");
  });

  it("angezeigt wird nur bei gescheiterten Läufen mit Patch", () => {
    const patch = { bytes: 10, createdAt: "2026-12-07T10:00:00.000Z" };
    expect(showsPatch({ status: "failed", patch })).toBe(true);
    expect(showsPatch({ status: "failed", patch: null })).toBe(false);
    for (const status of ["succeeded", "running", "queued", "cancelled", "limit-paused"] as const) expect(showsPatch({ status, patch })).toBe(false);
  });

  it("Anleitung nennt git am (Commits) und git apply (offene Änderungen) mit dem Dateinamen", () => {
    expect(patchInstructions("quine-t-r.patch")).toEqual({ am: "git am quine-t-r.patch", apply: "git apply quine-t-r.patch" });
  });
});

describe("Zugriff auf den Server", () => {
  it("getRun und listRuns: bei gescheiterten Läufen kommt der Patch dazu, die Liste des Servers bleibt unverändert", async () => {
    const patch = { bytes: 5, createdAt: "2026-12-07T10:00:00.000Z" };
    mockFetch((url) => {
      if (url.endsWith("/api/tasks/t1/runs")) return Response.json([{ id: "r1", status: "failed" }, { id: "r2", status: "succeeded" }, { id: "r3", status: "failed" }]);
      if (url.endsWith("/api/runs/r1")) return Response.json({ id: "r1", status: "failed", patch });
      return Response.json({ error: { code: "not_found", message: "weg" } }, { status: 404 });
    });
    const runs = await listRuns("t1");
    expect(runs.map((r) => [r.id, r.patch])).toEqual([["r1", patch], ["r2", null], ["r3", null]]); // r3: Abfrage scheitert, kein Patch
    expect(calls.map((c) => new URL(c.url).pathname).sort()).toEqual(["/api/runs/r1", "/api/runs/r3", "/api/tasks/t1/runs"]);
    expect((await getRun("r1")).patch).toEqual(patch);
  });

  it("serverFetchStream: Token als Header, nie in der URL; Fehler werden ServerError ohne Token", async () => {
    mockFetch(() => new Response("x"));
    await serverFetchStream("/api/runs/r1/patch");
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.url).not.toContain(TOKEN);
    mockFetch(() => Response.json({ error: { code: "not_found", message: `Patch ${TOKEN} weg` } }, { status: 404 }));
    const error = (await serverFetchStream("/api/runs/r1/patch").catch((e: unknown) => e)) as ServerError;
    expect(error).toMatchObject({ status: 404, code: "not_found" });
    expect(error.message).not.toContain(TOKEN);
  });
});

describe("Download-Route /api/runs/:id/patch", () => {
  const ask = (id: string) => GET(new Request("http://web.test/api/runs/x/patch") as never, { params: Promise.resolve({ id }) });

  it("reicht Inhalt und Dateinamen durch; im Ergebnis für den Browser steht das UI-Token nirgends", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255, 254, 100]);
    mockFetch(
      () => new Response(bytes, { headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="quine-t-r.patch"', "content-length": "6" } }),
    );
    const res = await ask("r/1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="quine-t-r.patch"');
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    expect(JSON.stringify([...res.headers.entries()])).not.toContain(TOKEN);
    expect(calls[0]?.url).toBe("http://server.test:3001/api/runs/r%2F1/patch");
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  it("kein Patch: 404 mit Meldung; Server nicht erreichbar: 502; kein Token in der Antwort", async () => {
    mockFetch(() => Response.json({ error: { code: "not_found", message: "Patch r1 nicht gefunden" } }, { status: 404 }));
    const missing = await ask("r1");
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain(TOKEN);
    mockFetch(() => {
      throw new TypeError(`fetch failed ${TOKEN}`);
    });
    const down = await ask("r1");
    expect(down.status).toBe(502);
    expect(await down.text()).not.toContain(TOKEN);
  });
});

describe("logFileName", () => {
  it("quine-<Aufgabe>-<Lauf>.log.txt, unsichere Zeichen werden ersetzt", async () => {
    const { logFileName } = await import("@/lib/run-log");
    expect(logFileName("t1", "r-2")).toBe("quine-t1-r-2.log.txt");
    expect(logFileName('a/../"b', "c d")).toBe("quine-a_____b-c_d.log.txt");
  });
});

describe("GET /api/runs/[id]/log (Web-Route)", () => {
  it("reicht Text und Header durch; das UI-Token bleibt im Next-Server", async () => {
    const { GET: LOG } = await import("@/app/api/runs/[id]/log/route");
    mockFetch(() => new Response("zeile\n", { headers: { "content-disposition": 'attachment; filename="x.log.txt"', "content-type": "text/plain" } }));
    const res = await LOG(undefined as never, { params: Promise.resolve({ id: "r1" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="x.log.txt"');
    expect(await res.text()).toBe("zeile\n");
    expect(calls[0]?.url).toBe("http://server.test:3001/api/runs/r1/log");
  });
  it("Verbindungsfehler: 502", async () => {
    const { GET: LOG } = await import("@/app/api/runs/[id]/log/route");
    mockFetch(() => { throw new Error("down"); });
    expect((await LOG(undefined as never, { params: Promise.resolve({ id: "r1" }) })).status).toBe(502);
  });
});
