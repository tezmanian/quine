// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider, type CurrentUser } from "@/components/current-user";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Beispiel-Token nur zur Laufzeit zusammengesetzt; es darf nirgends im DOM stehen
const TOKEN = ["tok", "en", "abc123xyz"].join("");

const actions = vi.hoisted(() => ({
  checkPluginAction: vi.fn(async (_prev: unknown, _form: FormData): Promise<Record<string, unknown>> => ({
    ok: false,
    pluginCheck: {
      ok: false,
      code: "insufficient_scope",
      version: "1.22.1",
      user: "<b>bot</b>",
      checks: [
        { id: "reachable", status: "ok" },
        { id: "version", status: "ok" },
        { id: "token", status: "ok" },
        { id: "rights", status: "failed" },
      ],
    },
  })),
}));
vi.mock("@/app/actions", () => actions);

const { PluginConnectionCheck } = await import("@/components/plugin-connection-check");

const GITEA = "@quine/plugin-scm-gitea";
const admin: CurrentUser = { id: "u1", role: "admin", actions: { configurePlugins: true }, projects: {} };
const viewer: CurrentUser = { id: "u2", role: "viewer", actions: {}, projects: {} };

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  actions.checkPluginAction.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = async (user: CurrentUser, el: ReactElement, locale: "de" | "en" = "de"): Promise<void> => {
  await act(async () => {
    root.render(createElement(I18nProvider, { locale, catalog: getCatalog(locale), timeZone: "UTC", children: createElement(CurrentUserProvider, { user, children: el }) }));
  });
};
const q = (id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`);

describe("PluginConnectionCheck", () => {
  it("zeigt Button, Mindestrechte und die CI-Warnung", async () => {
    await show(admin, createElement(PluginConnectionCheck, { plugin: GITEA, configured: true }));
    expect(q("plugin-check-run")?.textContent).toBe("Verbindung testen");
    expect(q("plugin-check-rights")?.textContent).toContain("read:repository");
    expect(q("plugin-check-ci-warning")?.textContent).toContain("geschützte Branches");
    expect(q("plugin-check-not-configured")).toBeNull();
    expect(q("plugin-check-result")).toBeNull();
  });

  it("nicht eingerichtet: Hinweis", async () => {
    await show(admin, createElement(PluginConnectionCheck, { plugin: GITEA, configured: false }));
    expect(q("plugin-check-not-configured")).not.toBeNull();
  });

  it("Klick ruft die Aktion mit dem Plugin-Namen auf (sonst nichts) und zeigt Teilprüfungen und Fehlertext", async () => {
    await show(admin, createElement(PluginConnectionCheck, { plugin: GITEA, configured: true }));
    await act(async () => {
      (q("plugin-check-run") as HTMLButtonElement).click();
    });
    expect(actions.checkPluginAction).toHaveBeenCalledTimes(1);
    const form = actions.checkPluginAction.mock.calls[0]?.[1] as FormData;
    expect([...form.keys()]).toEqual(["plugin"]);
    expect(form.get("plugin")).toBe(GITEA);
    expect(q("plugin-check-result")?.getAttribute("data-code")).toBe("insufficient_scope");
    expect(q("plugin-check-code")?.textContent).toContain("Dem Token fehlt ein Recht");
    expect(["reachable", "version", "token", "rights"].map((id) => q(`plugin-check-part-${id}`)?.getAttribute("data-status"))).toEqual(["ok", "ok", "ok", "failed"]);
    // Version und Benutzer der Instanz erscheinen als Text, nie als HTML
    expect(q("plugin-check-instance")?.textContent).toContain("1.22.1");
    expect(q("plugin-check-instance")?.textContent).toContain("<b>bot</b>");
    expect(q("plugin-check-instance")?.querySelector("b")).toBeNull();
    expect(host.innerHTML).not.toContain(TOKEN);
  });

  it("Fehler der Aktion wird angezeigt; englische Texte", async () => {
    actions.checkPluginAction.mockResolvedValueOnce({ ok: false, error: "Server nicht erreichbar" });
    await show(admin, createElement(PluginConnectionCheck, { plugin: GITEA, configured: true }), "en");
    expect(q("plugin-check-run")?.textContent).toBe("Test connection");
    await act(async () => {
      (q("plugin-check-run") as HTMLButtonElement).click();
    });
    expect(q("plugin-check-error")?.textContent).toBe("Server nicht erreichbar");
  });

  it("ohne Recht configurePlugins und für andere Plugins: nichts", async () => {
    await show(viewer, createElement(PluginConnectionCheck, { plugin: GITEA, configured: true }));
    expect(q("plugin-check")).toBeNull();
    await show(admin, createElement(PluginConnectionCheck, { plugin: "@quine/plugin-storage-sqlite", configured: true }));
    expect(q("plugin-check")).toBeNull();
  });
});
