// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { ServerError } from "@/lib/server-client";
import { DEFAULT_TOKEN_DAYS, MAX_TOKEN_DAYS, allowedTokenRoles, parseTokenForm, type ApiTokenView } from "@/lib/api-tokens";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ createApiToken: vi.fn(), revokeApiToken: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => ({ get: () => null }) }));
vi.mock("@/lib/api", () => api);

const actions = await import("@/app/(app)/profile/api-tokens/actions");
const { CreateApiTokenForm, ApiTokenRow } = await import("@/components/api-tokens");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

beforeEach(() => {
  api.createApiToken.mockReset();
  api.revokeApiToken.mockReset();
});

describe("Rollenwahl und Eingaben", () => {
  it("die Auswahl reicht höchstens bis zur eigenen Rolle", () => {
    expect(allowedTokenRoles("viewer")).toEqual(["viewer"]);
    expect(allowedTokenRoles("member")).toEqual(["viewer", "member"]);
    expect(allowedTokenRoles("maintainer")).toEqual(["viewer", "member", "maintainer"]);
    expect(allowedTokenRoles("admin")).toEqual(["viewer", "member", "maintainer", "admin"]);
  });

  it("parseTokenForm: Name Pflicht, Rolle begrenzt, Ablauf 1 bis 90 Tage, Standard viewer und 30 Tage", () => {
    expect(parseTokenForm({ name: " Claude ", role: "", days: "" }, "member")).toEqual({ ok: true, body: { name: "Claude", role: "viewer", expiresInDays: DEFAULT_TOKEN_DAYS } });
    expect(parseTokenForm({ name: "x", role: "member", days: "90" }, "member")).toMatchObject({ ok: true });
    expect(parseTokenForm({ name: "", role: "viewer", days: "5" }, "admin")).toEqual({ ok: false, error: "name" });
    expect(parseTokenForm({ name: "x", role: "admin", days: "5" }, "member")).toEqual({ ok: false, error: "role" });
    expect(parseTokenForm({ name: "x", role: "root", days: "5" }, "admin")).toEqual({ ok: false, error: "role" });
    for (const days of ["0", "91", "-1", "2.5", "abc"]) expect(parseTokenForm({ name: "x", role: "viewer", days }, "admin"), days).toEqual({ ok: false, error: "days" });
    expect(MAX_TOKEN_DAYS).toBe(90);
  });
});

describe("Server Actions", () => {
  it("legt an und gibt das Token einmal im Zustand zurück", async () => {
    api.createApiToken.mockResolvedValue({ token: "qat_geheim", info: { id: "t1", name: "Claude" } });
    const r = await actions.createApiTokenAction("member", undefined, form({ name: "Claude", role: "member", days: "14" }));
    expect(api.createApiToken).toHaveBeenCalledWith({ name: "Claude", role: "member", expiresInDays: 14 });
    expect(r).toMatchObject({ ok: true, token: "qat_geheim", tokenName: "Claude" });
    // Der Zustand der Aktion ist der einzige Ort des Tokens: Die Meldung nennt es nicht.
    expect(r.message).not.toContain("qat_geheim");
  });

  it("eine höhere Rolle als die eigene wird gar nicht erst an den Server geschickt", async () => {
    const r = await actions.createApiTokenAction("viewer", undefined, form({ name: "x", role: "admin", days: "5" }));
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toContain("Rolle");
    expect(api.createApiToken).not.toHaveBeenCalled();
    expect(r.token).toBeUndefined();
  });

  it("Fehler des Servers kommen als Text, ohne Token", async () => {
    api.createApiToken.mockRejectedValue(new ServerError(409, "too_many_tokens", "Höchstens 20 Tokens je Benutzer"));
    const r = await actions.createApiTokenAction("admin", undefined, form({ name: "x", role: "viewer", days: "5" }));
    expect(r.ok).toBe(false);
    expect(r.token).toBeUndefined();
  });

  it("widerruft; ohne Kennung ein Fehler", async () => {
    api.revokeApiToken.mockResolvedValue(undefined);
    expect(await actions.revokeApiTokenAction(undefined, form({ id: "t1" }))).toMatchObject({ ok: true });
    expect(api.revokeApiToken).toHaveBeenCalledWith("t1");
    expect((await actions.revokeApiTokenAction(undefined, form({}))).ok).toBe(false);
  });
});

describe("Seite", () => {
  let host: HTMLElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const mount = async (el: ReactElement) => {
    await act(async () => {
      root.render(createElement(I18nProvider, { locale: "de", catalog: getCatalog("de"), children: el }));
    });
  };

  it("das Formular bietet nur Rollen bis zur eigenen, Standard viewer und 30 Tage", async () => {
    await mount(createElement(CreateApiTokenForm, { ownRole: "member" }));
    const options = [...host.querySelectorAll<HTMLOptionElement>("#token-role option")].map((o) => o.value);
    expect(options).toEqual(["viewer", "member"]);
    expect(host.querySelector<HTMLSelectElement>("#token-role")?.value).toBe("viewer");
    const days = host.querySelector<HTMLInputElement>("#token-days");
    expect(days?.max).toBe("90");
    expect(days?.value).toBe("30");
  });

  it("zeigt das Token einmal mit Warnung und Kopieren; ein neuer Aufruf der Seite zeigt es nicht mehr", async () => {
    api.createApiToken.mockResolvedValue({ token: "qat_einmalig", info: { id: "t1", name: "Claude" } });
    await mount(createElement(CreateApiTokenForm, { ownRole: "viewer" }));
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>("#token-name")!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "Claude");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLFormElement>("form")!.requestSubmit();
    });
    await act(async () => undefined);
    expect(host.querySelector("[data-testid=api-token-value]")?.textContent).toBe("qat_einmalig");
    expect(host.querySelector("[data-testid=api-token-box]")?.textContent).toContain("nur dieses eine Mal");
    expect(host.querySelector("[data-testid=copy-api-token]")).not.toBeNull();
    // Neuer Aufruf (frische Komponente): kein Token mehr
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount(createElement(CreateApiTokenForm, { ownRole: "viewer" }));
    expect(host.textContent).not.toContain("qat_einmalig");
    expect(host.querySelector("[data-testid=api-token-box]")).toBeNull();
  });

  it("die Zeile zeigt Name, Rolle, Ablauf und zuletzt benutzt, nie das Token", async () => {
    const token: ApiTokenView = { id: "t1", name: "Claude", userId: "u1", ownerName: "Ada", role: "member", createdAt: "2026-12-01T10:00:00Z", expiresAt: "2026-12-31T10:00:00Z", expired: false };
    await mount(createElement("table", null, createElement("tbody", null, createElement(ApiTokenRow, { token, showOwner: true }))));
    const text = host.textContent ?? "";
    expect(text).toContain("Claude");
    expect(text).toContain("Ada");
    expect(text).toContain("nie");
    expect(host.querySelector("[data-testid=revoke-api-token-Claude]")).not.toBeNull();
  });
});
