import { describe, expect, it } from "vitest";
import { API_BASE, TelegramClient, TelegramError, TOKEN_SECRET, scrub } from "../src/client.js";
import { fakeApi, json, ok, token } from "./helpers.js";

const make = (queue = {}, secret: string | undefined = token()) => {
  const api = fakeApi(queue);
  const client = new TelegramClient({ secrets: async (name) => (name === TOKEN_SECRET ? secret : undefined), fetch: api.fetch });
  return { api, client };
};

describe("TelegramClient.getUpdates", () => {
  it("schickt Offset, Wartezeit und erlaubte Update-Arten; das Token steht nur im Pfad", async () => {
    const { api, client } = make({ getUpdates: [ok([{ update_id: 7 }])] });
    expect(await client.getUpdates({ offset: 7, timeoutSeconds: 25 })).toEqual([{ update_id: 7 }]);
    expect(api.calls[0]?.url).toBe(`${API_BASE}/bot${token()}/getUpdates`);
    expect(api.calls[0]?.body).toEqual({ timeout: 25, offset: 7, allowed_updates: ["message", "callback_query"] });
    await client.getUpdates({ timeoutSeconds: 1 });
    expect(api.calls[1]?.body).not.toHaveProperty("offset");
  });

  it("liest das Token erst beim Aufruf (nie beim Anlegen) und fordert nichts ohne Token", async () => {
    let reads = 0;
    const api = fakeApi();
    const client = new TelegramClient({ secrets: async () => (reads++, undefined), fetch: api.fetch });
    expect(reads).toBe(0);
    await expect(client.getMe()).rejects.toMatchObject({ name: "TelegramError", status: 401 });
    expect(api.calls).toEqual([]);
  });
});

describe("Fehler enthalten nie das Token", () => {
  it("Netzfehler, deren Text das Token (auch URL-kodiert) enthält", async () => {
    const t = token();
    const { client } = make({ getMe: [new Error(`connect ECONNREFUSED https://api.telegram.org/bot${t}/getMe ${encodeURIComponent(t)}`)] });
    const error = await client.getMe().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramError);
    const message = (error as Error).message;
    expect(message).not.toContain(t);
    expect(message).not.toContain(encodeURIComponent(t));
    expect(message).toContain("nicht erreichbar");
  });

  it("Antwort der API mit Token in der Beschreibung, 401 und 429 mit retry_after", async () => {
    const t = token();
    const a = (await make({ getMe: [json({ ok: false, error_code: 401, description: `Unauthorized ${t}\nzweite Zeile` }, 401)] }).client.getMe().catch((e: unknown) => e)) as TelegramError;
    expect(a.message).not.toContain(t);
    expect(a.message).not.toContain("zweite Zeile");
    expect(a).toMatchObject({ status: 401, fatal: true });
    const b = (await make({ getMe: [json({ ok: false, error_code: 429, description: "Too Many Requests: retry after 7", parameters: { retry_after: 7 } }, 429)] }).client.getMe().catch((e: unknown) => e)) as TelegramError;
    expect(b).toMatchObject({ status: 429, retryAfter: 7, fatal: false });
    expect(b.message).toContain("Ratenbegrenzung");
  });

  it("Antwort ohne JSON und mit fremdem Inhalt wird als Daten behandelt", async () => {
    const { client } = make({ getMe: [new Response("<html>Bad Gateway</html>", { status: 502 })] });
    await expect(client.getMe()).rejects.toMatchObject({ status: 502 });
    const weird = make({ getMe: [json({ ok: false, description: 42, parameters: "x" }, 500)] });
    await expect(weird.client.getMe()).rejects.toMatchObject({ status: 500 });
  });

  it("scrub ersetzt alle Vorkommen", () => {
    expect(scrub("a abc b abc", "abc")).toBe("a *** b ***");
    expect(scrub("a", undefined)).toBe("a");
    expect(scrub("a", "")).toBe("a");
  });
});

describe("TelegramClient.sendMessage", () => {
  it("antwortet mit reply_to_message_id, reinem Text (kein parse_mode) und Inline-Buttons", async () => {
    const { api, client } = make({ sendMessage: [ok({ message_id: 5, chat: { id: -1001, type: "supergroup" } })] });
    const sent = await client.sendMessage({ chatId: "-1001", text: "Hallo *fett* <b>x</b>", replyTo: 10, buttons: [{ text: "Freigeben", callback_data: "qn:approve" }, { text: "Ablehnen", callback_data: "qn:reject" }] });
    expect(sent.message_id).toBe(5);
    const body = api.calls[0]?.body;
    expect(body).toMatchObject({ chat_id: "-1001", text: "Hallo *fett* <b>x</b>", reply_to_message_id: 10, allow_sending_without_reply: true, disable_web_page_preview: true });
    expect(body).not.toHaveProperty("parse_mode");
    expect(body?.["reply_markup"]).toEqual({ inline_keyboard: [[{ text: "Freigeben", callback_data: "qn:approve" }, { text: "Ablehnen", callback_data: "qn:reject" }]] });
  });

  it("ohne Antwort-Bezug und Buttons; Text auf 4096 Zeichen gekürzt", async () => {
    const { api, client } = make({ sendMessage: [ok({ message_id: 1, chat: { id: 1, type: "private" } })] });
    await client.sendMessage({ chatId: "1", text: "x".repeat(5000) });
    const body = api.calls[0]?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty("reply_to_message_id");
    expect(body).not.toHaveProperty("reply_markup");
    expect((body["text"] as string).length).toBe(4096);
  });

  it("answerCallbackQuery", async () => {
    const { api, client } = make();
    await client.answerCallbackQuery("cb1");
    expect(api.calls[0]).toMatchObject({ method: "answerCallbackQuery", body: { callback_query_id: "cb1" } });
  });
});
