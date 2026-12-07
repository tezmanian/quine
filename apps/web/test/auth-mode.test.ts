import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_STATE_TTL_MS, getAuthState, resetAuthStateCache } from "@/lib/auth-mode";

const env = { QUINE_SERVER_URL: "http://server.test:3001/", QUINE_UI_TOKEN: "ui-token-123" };
const reply = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status }));

beforeEach(() => resetAuthStateCache());

describe("getAuthState", () => {
  it("Anbieter vorhanden: active; leer: inactive; das UI-Token geht als Bearer mit", async () => {
    const f = reply([{ id: "github", displayName: "GitHub", kind: "redirect" }]);
    expect(await getAuthState({ fetch: f as unknown as typeof fetch, env, now: () => 0 })).toBe("active");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://server.test:3001/api/auth/providers");
    expect((init.headers as Record<string, string>)["authorization"]).toBe("Bearer ui-token-123");
    resetAuthStateCache();
    expect(await getAuthState({ fetch: reply([]) as unknown as typeof fetch, env, now: () => 0 })).toBe("inactive");
  });

  it("jeder Anbieter in der Liste (redirect oder form) macht die Anmeldung aktiv", async () => {
    expect(await getAuthState({ fetch: reply([{ id: "x", displayName: "X", kind: "form" }]) as unknown as typeof fetch, env })).toBe("active");
  });

  it("merkt sich das Ergebnis 30 s", async () => {
    const f = reply([]);
    let t = 1000;
    const deps = { fetch: f as unknown as typeof fetch, env, now: () => t };
    await getAuthState(deps);
    t += AUTH_STATE_TTL_MS - 1;
    await getAuthState(deps);
    expect(f).toHaveBeenCalledTimes(1);
    t += 2;
    await getAuthState(deps);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("Server nicht erreichbar oder Fehlerantwort: unknown, nicht gemerkt (fail closed)", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await getAuthState({ fetch: down as unknown as typeof fetch, env })).toBe("unknown");
    expect(await getAuthState({ fetch: reply({ error: "x" }, 500) as unknown as typeof fetch, env })).toBe("unknown");
    expect(await getAuthState({ fetch: reply({ nicht: "liste" }) as unknown as typeof fetch, env })).toBe("unknown");
    const ok = reply([]);
    expect(await getAuthState({ fetch: ok as unknown as typeof fetch, env })).toBe("inactive");
  });

  it("meldet einmal, dass QUINE_WEB_PASSWORD abgeschaltet ist, nur bei aktivem Plugin und gesetztem Passwort", async () => {
    const warn = vi.fn();
    const active = reply([{ id: "a", displayName: "A", kind: "redirect" }]);
    await getAuthState({ fetch: active as unknown as typeof fetch, env: { ...env, QUINE_WEB_PASSWORD: "geheim" }, now: () => 0, warn });
    await getAuthState({ fetch: active as unknown as typeof fetch, env: { ...env, QUINE_WEB_PASSWORD: "geheim" }, now: () => 10 * AUTH_STATE_TTL_MS, warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("QUINE_WEB_PASSWORD ist abgeschaltet");
    expect(warn.mock.calls[0]?.[0]).not.toContain("geheim");
    resetAuthStateCache();
    const quiet = vi.fn();
    await getAuthState({ fetch: active as unknown as typeof fetch, env, warn: quiet });
    expect(quiet).not.toHaveBeenCalled();
  });
});
