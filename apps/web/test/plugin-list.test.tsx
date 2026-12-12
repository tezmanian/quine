// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PluginSummary } from "@/lib/types";
import { ctxDe } from "./helpers/i18n";

const nav = vi.hoisted(() => ({ search: new URLSearchParams(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: nav.replace }),
  usePathname: () => "/plugins",
  useSearchParams: () => nav.search,
  notFound: () => {
    throw new Error("not-found");
  },
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({}), headers: async () => ({ get: () => null }) }));
const api = vi.hoisted(() => ({ listPlugins: vi.fn(), getPluginConfig: vi.fn(), getPluginHistory: vi.fn(), setPluginConfig: vi.fn(), createFirstAdmin: vi.fn() }));
vi.mock("@/lib/api", () => api);
vi.mock("@/lib/auth-mode", () => ({ getAuthState: async () => "inactive" }));
vi.mock("@/i18n/server", () => ({ getT: async () => ctxDe }));

const { PluginTable } = await import("@/components/plugin-table");
const { I18nProvider } = await import("@/i18n/provider");
const { getCatalog } = await import("@/i18n/messages");
const { CurrentUserProvider } = await import("@/components/current-user");
const { filterAndSortPlugins, parsePluginParams, pluginParamsQuery, pluginHints: pluginHint, pluginHref } = await import("@/lib/plugin-list");
const { default: PluginPage } = await import("@/app/(app)/plugins/[...name]/page");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const plugins: PluginSummary[] = [
  { name: "@quine/plugin-scm-fake", displayName: "Fake SCM", version: "1.0.0", extensionPoint: "scm", status: "loaded", enabled: true, secrets: [{ name: "TOKEN", set: false }], secretsMissing: 1, restartRequired: true },
  { name: "@quine/plugin-agent-x", version: "2.0.0", extensionPoint: "agent", status: "loaded", secrets: [{ name: "KEY", set: true }], secretsMissing: 0 },
  { name: "@quine/plugin-broken", extensionPoint: "tracker", status: "failed", error: { code: "load_failed", message: "kaputt" } },
  { name: "@quine/plugin-auth-local", extensionPoint: "auth", status: "loaded", enabled: true, authStatus: { enabled: true, effective: false, hasAdmin: false, bootstrapAdmin: false } },
];

const mount = (node: React.ReactNode, actions: Record<string, boolean>) => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() =>
    createRoot(host).render(
      <I18nProvider locale="de" catalog={getCatalog("de")}>
        <CurrentUserProvider user={{ actions: actions as never }}>{node}</CurrentUserProvider>
      </I18nProvider>,
    ),
  );
  return host;
};
const names = (host: HTMLElement) => [...host.querySelectorAll("[data-testid=plugin-row]")].map((r) => r.getAttribute("data-plugin"));

beforeEach(() => {
  nav.search = new URLSearchParams();
  nav.replace.mockReset();
});

describe("Plugin-Liste (Logik)", () => {
  it("sucht nach Name, filtert nach Erweiterungspunkt und Status, sortiert", () => {
    const p = (o: object) => ({ ...parsePluginParams(new URLSearchParams()), ...o });
    expect(filterAndSortPlugins(plugins, p({ q: "fake" })).map((x) => x.name)).toEqual(["@quine/plugin-scm-fake"]);
    expect(filterAndSortPlugins(plugins, p({ point: "agent" })).map((x) => x.name)).toEqual(["@quine/plugin-agent-x"]);
    expect(filterAndSortPlugins(plugins, p({ status: "failed" })).map((x) => x.name)).toEqual(["@quine/plugin-broken"]);
    expect(filterAndSortPlugins(plugins, p({ sort: "extensionPoint" })).map((x) => x.extensionPoint)).toEqual(["agent", "auth", "scm", "tracker"]);
    expect(filterAndSortPlugins(plugins, p({ sort: "extensionPoint", dir: "desc" })).map((x) => x.extensionPoint)).toEqual(["tracker", "scm", "auth", "agent"]);
  });

  it("URL-Zustand: Standard ist leer, Unbekanntes fällt zurück", () => {
    expect(pluginParamsQuery(parsePluginParams(new URLSearchParams()))).toBe("");
    expect(parsePluginParams(new URLSearchParams("sort=quatsch&dir=x")).sort).toBe("name");
    expect(pluginParamsQuery(parsePluginParams(new URLSearchParams("point=scm&status=loaded")))).toBe("?point=scm&status=loaded");
  });

  it("Hinweise und Link", () => {
    expect(pluginHint(plugins[0]!)).toEqual(["restart"]);
    expect(pluginHint(plugins[2]!)).toEqual(["loadError"]);
    expect(pluginHint(plugins[3]!)).toEqual(["noAdmin"]);
    expect(pluginHref("@quine/plugin-x")).toBe("/plugins/%40quine/plugin-x");
  });
});

describe("PluginTable", () => {
  it("zeigt Spalten, Badges und Aktionen; ohne Recht „Ansehen“", () => {
    const host = mount(<PluginTable plugins={plugins} />, {});
    expect(names(host)).toEqual(["@quine/plugin-agent-x", "@quine/plugin-auth-local", "@quine/plugin-broken", "@quine/plugin-scm-fake"]);
    const row = host.querySelector("[data-plugin='@quine/plugin-scm-fake']")!;
    expect(row.textContent).toContain("Fake SCM");
    expect(row.textContent).toContain("fehlen 1");
    expect(row.textContent).toContain("Neustart nötig");
    expect(row.querySelector("[data-testid=plugin-enabled]")?.textContent).toBe("ja");
    expect(host.querySelector("[data-plugin='@quine/plugin-agent-x'] [data-testid=plugin-enabled]")?.textContent).toBe("–");
    expect(host.querySelector("[data-plugin='@quine/plugin-agent-x']")?.textContent).toContain("alle gesetzt");
    expect(host.querySelector("[data-plugin='@quine/plugin-broken']")?.textContent).toContain("Ladefehler");
    expect(host.querySelector("[data-plugin='@quine/plugin-auth-local'] [data-testid=no-admin-badge]")).not.toBeNull();
    const link = row.querySelector("a")!;
    expect(link.textContent).toBe("Ansehen");
    expect(link.getAttribute("href")).toBe("/plugins/%40quine/plugin-scm-fake");
  });

  it("mit plugins.manage heißt die Aktion „Bearbeiten“", () => {
    const host = mount(<PluginTable plugins={plugins} />, { configurePlugins: true });
    expect(host.querySelector("[data-testid=plugin-action]")?.textContent).toBe("Bearbeiten");
  });

  it("Filter aus der URL wirken; Eingaben schreiben in die URL", () => {
    nav.search = new URLSearchParams("point=scm");
    const host = mount(<PluginTable plugins={plugins} />, {});
    expect(names(host)).toEqual(["@quine/plugin-scm-fake"]);
    const select = host.querySelector<HTMLSelectElement>("[data-testid=plugin-status]")!;
    act(() => {
      select.value = "failed";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(nav.replace).toHaveBeenCalledWith("/plugins?point=scm&status=failed");
  });
});

describe("Detailseite", () => {
  const render = async (user: Record<string, boolean>) => {
    const el = await PluginPage({ params: Promise.resolve({ name: ["%40quine", "plugin-scm-fake"] }) });
    return mount(el as React.ReactElement, user);
  };
  const schema = { type: "object", properties: { defaultBase: { type: "string" } } };
  beforeEach(() => {
    for (const m of Object.values(api)) m.mockReset();
    api.listPlugins.mockResolvedValue([{ ...plugins[0]!, configSchema: schema, permissions: { network: ["api.example.com"] } }]);
    api.getPluginConfig.mockResolvedValue({ name: plugins[0]!.name, config: { defaultBase: "main" }, active: { defaultBase: "main" }, restartRequired: true });
    api.getPluginHistory.mockResolvedValue([{ id: "1", at: "2026-12-12T10:00:00Z", actor: { kind: "user", id: "u", name: "Ada" }, action: "plugin.configure", result: "ok", detail: "defaultBase" }]);
  });

  it("zeigt Kopf, Netz-Freigaben, Geheimnisse ohne Werte, Neustart-Hinweis, Formular und Verlauf", async () => {
    const host = await render({ configurePlugins: true });
    const head = host.querySelector("[data-testid=plugin-head]")!;
    expect(head.textContent).toContain("geladen");
    expect(head.textContent).toContain("1.0.0");
    expect(head.textContent).toContain("api.example.com");
    expect(head.textContent).toContain("TOKEN");
    expect(head.textContent).toContain("nicht gesetzt");
    expect(host.querySelector("[data-testid=restart-hint]")).not.toBeNull();
    expect(host.querySelector("[data-testid='plugin-config-@quine/plugin-scm-fake']")).not.toBeNull();
    expect(host.querySelector("[data-testid=plugin-history]")?.textContent).toContain("Ada");
    expect(api.listPlugins).toHaveBeenCalled();
  });

  it("ohne Recht: kein Formular; ohne Verlauf (kein admin): kein Verlaufsblock", async () => {
    api.getPluginHistory.mockResolvedValue(null);
    const host = await render({});
    expect(host.querySelector("[data-testid=no-permission]")).not.toBeNull();
    expect(host.querySelector("[data-testid='plugin-config-@quine/plugin-scm-fake']")).toBeNull();
    expect(host.querySelector("[data-testid=plugin-history]")).toBeNull();
  });

  it("Ladefehler mit Code und Meldung; unbekanntes Plugin: 404", async () => {
    api.listPlugins.mockResolvedValue([plugins[2]]);
    const el = await PluginPage({ params: Promise.resolve({ name: ["@quine", "plugin-broken"] }) });
    const html = renderToStaticMarkup(el as React.ReactElement);
    expect(html).toContain("load_failed");
    expect(html).toContain("kaputt");
    await expect(PluginPage({ params: Promise.resolve({ name: ["gibt", "es-nicht"] }) })).rejects.toThrow("not-found");
  });
});
