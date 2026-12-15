// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { createT } from "@/i18n/translate";
import { getCatalog } from "@/i18n/messages";
import { ServerError } from "@/lib/server-client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({ serverFetch: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/server-client", async (orig) => ({ ...(await orig<typeof import("@/lib/server-client")>()), serverFetch: server.serverFetch }));
vi.mock("@/i18n/server", async () => ({ getT: async () => ({ t: (await import("@/i18n/translate")).createT("de", (await import("@/i18n/messages")).getCatalog("de")) }) }));

const { ChatOriginBadge, chatOriginText } = await import("@/components/chat-origin");
const { getChatOrigin } = await import("@/lib/api");

const t = createT("de", getCatalog("de"));
const render = async (el: unknown): Promise<string> => {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(el as never));
  const html = host.innerHTML;
  await act(async () => root.unmount());
  return html;
};

describe("Herkunftsmarke an der Aufgabe", () => {
  it("Text: Dienst und Kanal bzw. Direktnachricht; ohne Herkunft nichts", () => {
    expect(chatOriginText({ service: "telegram", channel: "telegram:-1001", direct: false }, t)).toBe("aus dem Chat: telegram · -1001");
    expect(chatOriginText({ service: "telegram", channel: "-1001", direct: false }, t)).toBe("aus dem Chat: telegram · -1001");
    expect(chatOriginText({ service: "telegram", direct: true }, t)).toContain("Direktnachricht");
    expect(chatOriginText(undefined, t)).toBeUndefined();
  });

  it("die Komponente rendert die Marke bzw. nichts", async () => {
    const el = await ChatOriginBadge({ origin: { service: "telegram", channel: "telegram:-1001", direct: false } });
    expect(await render(el)).toContain("aus dem Chat: telegram · -1001");
    expect(await render(await ChatOriginBadge({ origin: { service: "telegram", direct: true } }))).toContain("Direktnachricht");
    expect(await ChatOriginBadge({ origin: undefined })).toBeNull();
  });

  it("getChatOrigin: Herkunft, null → undefined, 404 → undefined, andere Fehler weiter", async () => {
    server.serverFetch.mockResolvedValueOnce({ origin: { service: "telegram", direct: true } });
    expect(await getChatOrigin("t1")).toEqual({ service: "telegram", direct: true });
    expect(server.serverFetch).toHaveBeenCalledWith("/api/tasks/t1/chat");
    server.serverFetch.mockResolvedValueOnce({ origin: null });
    expect(await getChatOrigin("t1")).toBeUndefined();
    server.serverFetch.mockRejectedValueOnce(new ServerError(404, "not_found", "x"));
    expect(await getChatOrigin("t1")).toBeUndefined();
    server.serverFetch.mockRejectedValueOnce(new ServerError(500, "boom", "x"));
    await expect(getChatOrigin("t1")).rejects.toBeInstanceOf(ServerError);
  });
});
