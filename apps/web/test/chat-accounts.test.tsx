// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { ServerError } from "@/lib/server-client";
import type { ChatAccountView } from "@/lib/chat-accounts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ issueChatBindCode: vi.fn(), unbindChatAccount: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => ({ get: () => null }) }));
vi.mock("@/lib/api", () => api);

const actions = await import("@/app/(app)/profile/chat/actions");
const { ChatAccountRow, IssueChatCodeForm } = await import("@/components/chat-accounts");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
// Beispielcode nur zur Laufzeit zusammengesetzt
const sampleCode = (): string => ["AB", "CD"].join("") + "-" + ["EF", "GH"].join("");

beforeEach(() => {
  api.issueChatBindCode.mockReset();
  api.unbindChatAccount.mockReset();
});

describe("Server Actions", () => {
  it("fordert den Code für den Dienst an und gibt ihn nur im Zustand zurück", async () => {
    const code = sampleCode();
    api.issueChatBindCode.mockResolvedValue({ service: "telegram", code, expiresAt: "2026-12-15T10:10:00Z" });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const r = await actions.issueChatCodeAction(undefined, form({ service: "telegram" }));
    expect(api.issueChatBindCode).toHaveBeenCalledWith("telegram");
    expect(r).toMatchObject({ ok: true, code: { service: "telegram", code } });
    expect(r.message).not.toContain(code);
    expect(JSON.stringify(log.mock.calls)).not.toContain(code);
    log.mockRestore();
  });

  it("unbekannter Dienst wird nicht an den Server geschickt", async () => {
    const r = await actions.issueChatCodeAction(undefined, form({ service: "irc" }));
    expect(r.ok).toBe(false);
    expect(api.issueChatBindCode).not.toHaveBeenCalled();
  });

  it("Token mit eingeschränkter Höchstrolle (403): freundliche Meldung, kein Code", async () => {
    api.issueChatBindCode.mockRejectedValue(new ServerError(403, "forbidden", "Verboten"));
    const r = await actions.issueChatCodeAction(undefined, form({ service: "telegram" }));
    expect(r.ok).toBe(false);
    expect(r.code).toBeUndefined();
    expect(r.error).toBeTruthy();
  });

  it("löst ein Konto über die Kennung; ohne Kennung ein Fehler; Serverfehler als Text", async () => {
    api.unbindChatAccount.mockResolvedValue(undefined);
    expect(await actions.unbindChatAccountAction(undefined, form({ id: "a1" }))).toMatchObject({ ok: true });
    expect(api.unbindChatAccount).toHaveBeenCalledWith("a1");
    expect((await actions.unbindChatAccountAction(undefined, form({}))).ok).toBe(false);
    api.unbindChatAccount.mockRejectedValue(new ServerError(404, "not_found", "Chat-Konto nicht gefunden"));
    expect((await actions.unbindChatAccountAction(undefined, form({ id: "a2" }))).ok).toBe(false);
  });
});

describe("Komponenten", () => {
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

  it("zeigt den Code einmal mit Gültigkeit und Anleitung; eine frische Komponente zeigt ihn nicht mehr", async () => {
    const code = sampleCode();
    api.issueChatBindCode.mockResolvedValue({ service: "telegram", code, expiresAt: "2026-12-15T10:10:00Z" });
    await mount(createElement(IssueChatCodeForm, { services: ["telegram", "slack"] }));
    expect(host.querySelector("[data-testid=chat-code-box]")).toBeNull();
    await act(async () => {
      host.querySelector<HTMLFormElement>("form")!.requestSubmit();
    });
    await act(async () => undefined);
    expect(host.querySelector("[data-testid=chat-code-value]")?.textContent).toBe(code);
    const hint = host.querySelector("[data-testid=chat-code-hint]")?.textContent ?? "";
    expect(hint).toContain("Direktnachricht");
    expect(hint).toContain("10 Minuten");
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount(createElement(IssueChatCodeForm, { services: ["telegram"] }));
    expect(host.textContent).not.toContain(code);
  });

  it("die Zeile zeigt Dienst und Konto mit Lösen-Knopf", async () => {
    const account: ChatAccountView = { id: "a1", service: "telegram", subject: "9002", name: "bob" };
    await mount(createElement("table", null, createElement("tbody", null, createElement(ChatAccountRow, { account }))));
    const text = host.textContent ?? "";
    expect(text).toContain("telegram");
    expect(text).toContain("bob (9002)");
    expect(host.querySelector("[data-testid=unbind-chat-account-a1]")).not.toBeNull();
  });

  it("Lösen fragt nach und ruft die Aktion nur nach Bestätigung", async () => {
    api.unbindChatAccount.mockResolvedValue(undefined);
    const account: ChatAccountView = { id: "a1", service: "telegram", subject: "9002" };
    await mount(createElement("table", null, createElement("tbody", null, createElement(ChatAccountRow, { account }))));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(async () => {
      host.querySelector<HTMLFormElement>("form")!.requestSubmit();
    });
    expect(api.unbindChatAccount).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await act(async () => {
      host.querySelector<HTMLFormElement>("form")!.requestSubmit();
    });
    await act(async () => undefined);
    expect(api.unbindChatAccount).toHaveBeenCalledWith("a1");
    confirm.mockRestore();
  });
});
