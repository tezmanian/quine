import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/runs/[id]/log/route";
import { logFileName } from "@/lib/run-log";

const TOKEN = "ui-token-geheim-123456";
const calls: { url: string; init: RequestInit }[] = [];

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): void {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  });
}

const ask = (id: string) => GET(undefined as never, { params: Promise.resolve({ id }) });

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

describe("logFileName", () => {
  it("quine-<Aufgabe>-<Lauf>.log.txt, unsichere Zeichen werden ersetzt", () => {
    expect(logFileName("t1", "r-2")).toBe("quine-t1-r-2.log.txt");
    expect(logFileName('a/../"b', "c d")).toBe("quine-a_____b-c_d.log.txt");
  });
});

describe("GET /api/runs/[id]/log (Web-Route)", () => {
  it("reicht Text und Header durch; das UI-Token bleibt im Next-Server", async () => {
    mockFetch(() => new Response("zeile\n", { headers: { "content-disposition": 'attachment; filename="x.log.txt"', "content-type": "text/plain", "content-length": "6" } }));
    const res = await ask("r/1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="x.log.txt"');
    expect(res.headers.get("content-length")).toBe("6");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe("zeile\n");
    expect(JSON.stringify([...res.headers.entries()])).not.toContain(TOKEN);
    expect(calls[0]?.url).toBe("http://server.test:3001/api/runs/r%2F1/log");
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  it("Serverstatus 404 wird weitergegeben, ohne Token", async () => {
    mockFetch(() => Response.json({ error: { code: "not_found", message: `Lauf ${TOKEN} weg` } }, { status: 404 }));
    const res = await ask("r1");
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(TOKEN);
  });

  it("Verbindungsfehler: 502 ohne Token", async () => {
    mockFetch(() => {
      throw new TypeError(`fetch failed ${TOKEN}`);
    });
    const res = await ask("r1");
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(TOKEN);
  });
});
