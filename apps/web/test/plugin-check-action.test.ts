import { beforeEach, describe, expect, it, vi } from "vitest";

const api = { checkPlugin: vi.fn() };
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/i18n/server", () => ({ getT: async () => ({ t: (key: string) => key, format: {} }) }));
vi.mock("@/lib/api", () => ({ checkPlugin: (...a: unknown[]) => api.checkPlugin(...a) }));

const { checkPluginAction } = await import("@/app/actions");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

beforeEach(() => api.checkPlugin.mockReset());

describe("checkPluginAction", () => {
  it("gibt nur Code, Teilprüfungen, Version und Benutzer zurück (keine Rohtexte)", async () => {
    api.checkPlugin.mockResolvedValue({ name: "n", ok: true, code: "ok", text: "interner Text", version: "1.0", user: "bot", checks: [{ id: "token", status: "ok", text: "Token gültig (Benutzer bot)" }] });
    const r = await checkPluginAction(undefined, form({ plugin: "@quine/plugin-scm-gitea" }));
    expect(api.checkPlugin).toHaveBeenCalledWith("@quine/plugin-scm-gitea");
    expect(r).toEqual({ ok: true, pluginCheck: { ok: true, code: "ok", version: "1.0", user: "bot", checks: [{ id: "token", status: "ok" }] } });
    expect(JSON.stringify(r)).not.toContain("interner Text");
  });

  it("ohne Plugin-Namen: Fehler ohne Aufruf", async () => {
    expect((await checkPluginAction(undefined, form({}))).ok).toBe(false);
    expect(api.checkPlugin).not.toHaveBeenCalled();
  });
});
