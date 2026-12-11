// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginSummary } from "@/lib/types";

const api = vi.hoisted(() => ({ listPlugins: vi.fn(), getPluginConfig: vi.fn(), setPluginConfig: vi.fn(), createFirstAdmin: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({}), headers: async () => ({ get: () => null }) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => api);
vi.mock("@/lib/auth-mode", () => ({ getAuthState: async () => "inactive" }));

const { savePluginConfigAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");
const { PluginConfigForm } = await import("@/components/plugin-config-form");
const { I18nProvider } = await import("@/i18n/provider");
const { getCatalog } = await import("@/i18n/messages");
const { CurrentUserProvider } = await import("@/components/current-user");
const { fieldsFromSchema } = await import("@/lib/config-form");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NAME = "@quine/plugin-auth-local";
const schema = { type: "object", properties: { enabled: { type: "boolean", default: false } }, additionalProperties: false };
const summary = (authStatus: PluginSummary["authStatus"]): PluginSummary => ({
  name: NAME,
  status: "loaded",
  extensionPoint: "auth",
  configSchema: schema,
  ...(authStatus ? { authStatus } : {}),
});
const NO_ADMIN = { enabled: false, effective: false, hasAdmin: false, bootstrapAdmin: false };
const PASSWORD = "ein-sehr-langes-passwort";

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  f.set("plugin", NAME);
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

beforeEach(() => {
  for (const m of Object.values(api)) m.mockReset();
  api.getPluginConfig.mockResolvedValue({ name: NAME, config: { enabled: false }, active: null, restartRequired: false });
  api.setPluginConfig.mockResolvedValue({ name: NAME, config: { enabled: true }, active: null, restartRequired: true });
  api.createFirstAdmin.mockResolvedValue({ login: "root", restartRequired: true });
});

describe("savePluginConfigAction: Aussperr-Schutz", () => {
  it("legt den Admin zuerst an, speichert danach", async () => {
    api.listPlugins.mockResolvedValue([summary(NO_ADMIN)]);
    const calls: string[] = [];
    api.createFirstAdmin.mockImplementation(async () => void calls.push("admin"));
    api.setPluginConfig.mockImplementation(async () => {
      calls.push("config");
      return { restartRequired: true };
    });
    const r = await savePluginConfigAction(undefined, form({ enabled: "on", adminLogin: "root", adminPassword: PASSWORD, adminPasswordConfirm: PASSWORD }));
    expect(r.ok).toBe(true);
    expect(calls).toEqual(["admin", "config"]);
    expect(api.createFirstAdmin).toHaveBeenCalledWith("root", PASSWORD);
  });

  it("ohne Login/Passwort, zu kurz oder ungleich: nichts wird angelegt oder eingeschaltet", async () => {
    api.listPlugins.mockResolvedValue([summary(NO_ADMIN)]);
    for (const extra of [{}, { adminLogin: "root", adminPassword: "kurz", adminPasswordConfirm: "kurz" }, { adminLogin: "root", adminPassword: PASSWORD, adminPasswordConfirm: PASSWORD + "x" }]) {
      const r = await savePluginConfigAction(undefined, form({ enabled: "on", ...extra }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(Object.keys(r.fieldErrors ?? {}).length).toBeGreaterThan(0);
    }
    expect(api.createFirstAdmin).not.toHaveBeenCalled();
    expect(api.setPluginConfig).not.toHaveBeenCalled();
  });

  it("scheitert das Anlegen, wird nichts eingeschaltet und das Passwort steht in keiner Antwort", async () => {
    api.listPlugins.mockResolvedValue([summary(NO_ADMIN)]);
    api.createFirstAdmin.mockRejectedValue(new ServerError(409, "users_exist", "Es gibt schon Benutzer"));
    const r = await savePluginConfigAction(undefined, form({ enabled: "on", adminLogin: "root", adminPassword: PASSWORD, adminPasswordConfirm: PASSWORD }));
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(api.setPluginConfig).not.toHaveBeenCalled();
  });

  it("mit Admin oder Bootstrap, bei schon eingeschaltetem Plugin oder beim Ausschalten: kein Admin nötig", async () => {
    for (const status of [{ ...NO_ADMIN, hasAdmin: true }, { ...NO_ADMIN, bootstrapAdmin: true }]) {
      api.listPlugins.mockResolvedValue([summary(status)]);
      expect((await savePluginConfigAction(undefined, form({ enabled: "on" }))).ok).toBe(true);
    }
    api.listPlugins.mockResolvedValue([summary(NO_ADMIN)]);
    expect((await savePluginConfigAction(undefined, form({}))).ok).toBe(true); // ausschalten
    expect(api.createFirstAdmin).not.toHaveBeenCalled();
  });
});

describe("PluginConfigForm: erster Admin", () => {
  const render = (authStatus: PluginSummary["authStatus"], values: Record<string, unknown> = { enabled: false }, plugin = NAME) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <I18nProvider locale="de" catalog={getCatalog("de")}>
          <CurrentUserProvider user={{ actions: { configurePlugins: true } as never }}>
            <PluginConfigForm plugin={plugin} fields={fieldsFromSchema(schema)} values={values} {...(authStatus ? { authStatus } : {})} />
          </CurrentUserProvider>
        </I18nProvider>,
      ),
    );
    return host;
  };

  it("zeigt die Admin-Felder erst beim Anhaken von enabled", () => {
    const host = render(NO_ADMIN);
    expect(host.querySelector("[data-testid=first-admin]")).toBeNull();
    const box = document.getElementById(`${NAME}-enabled`);
    act(() => box?.click());
    expect(host.querySelector("[data-testid=first-admin]")).not.toBeNull();
    expect(host.querySelectorAll("input[type=password]")).toHaveLength(2);
  });

  it("mit Admin keine Felder", () => {
    const host = render({ ...NO_ADMIN, hasAdmin: true });
    act(() => document.getElementById(`${NAME}-enabled`)?.click());
    expect(host.querySelector("[data-testid=first-admin]")).toBeNull();
  });

  it("bei anderen auth-Plugins ohne Admin: Hinweis mit den Schritten", () => {
    const host = render(NO_ADMIN, { enabled: false }, "@quine/plugin-auth-github");
    expect(host.querySelector("[data-testid=auth-steps]")?.textContent).toContain("QUINE_BOOTSTRAP_ADMIN");
    expect(host.querySelector("[data-testid=first-admin]")).toBeNull();
  });
});
