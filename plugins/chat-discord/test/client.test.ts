import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { API_BASE, DiscordClient, DiscordError, MAX_CONTENT, TOKEN_SECRET, buttonComponents, scrub } from "../src/client.js";
import { fakeApi, json, token } from "./helpers.js";

const make = (queue = {}, secret: string | undefined = token()) => {
  const api = fakeApi(queue);
  const client = new DiscordClient({ secrets: async (name) => (name === TOKEN_SECRET ? secret : undefined), fetch: api.fetch });
  return { api, client };
};

describe("Quelltext", () => {
  it("enthält kein Token-Muster (Beispiel-Tokens nur zur Laufzeit zusammengesetzt)", () => {
    const dir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const files = [...readdirSync(join(dir, "src")).map((f) => join(dir, "src", f)), ...readdirSync(join(dir, "test")).map((f) => join(dir, "test", f))];
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toMatch(/[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/);
  });
});

describe("DiscordClient", () => {
  it("liest das Token erst beim Aufruf (nie beim Anlegen); ohne Secret 401 und keine Anfrage", async () => {
    let reads = 0;
    const api = fakeApi();
    const client = new DiscordClient({ secrets: async () => (reads++, undefined), fetch: api.fetch });
    expect(reads).toBe(0);
    await expect(client.getMe()).rejects.toMatchObject({ name: "DiscordError", status: 401, fatal: true });
    expect(api.calls).toEqual([]);
  });

  it("schickt das Token nur im Header Authorization, nie im Pfad", async () => {
    const { api, client } = make({ "GET /users/@me": [json({ id: "1", bot: true })] });
    expect(await client.getMe()).toEqual({ id: "1", bot: true });
    expect(api.calls[0]?.headers["authorization"]).toBe(`Bot ${token()}`);
    expect(api.calls[0]?.path).toBe("/users/@me");
    expect(API_BASE).toBe("https://discord.com/api/v10");
  });

  it("getGatewayUrl liefert die Adresse, sonst Fehler", async () => {
    expect(await make({ "GET /gateway/bot": [json({ url: "wss://gateway.discord.gg" })] }).client.getGatewayUrl()).toBe("wss://gateway.discord.gg");
    await expect(make({ "GET /gateway/bot": [json({})] }).client.getGatewayUrl()).rejects.toBeInstanceOf(DiscordError);
  });

  it("Fehler enthalten nie das Token (Netzfehler, Beschreibung der API, auch URL-kodiert)", async () => {
    const t = token();
    const net = (await make({ "GET /users/@me": [new Error(`connect ECONNREFUSED Bot ${t} ${encodeURIComponent(t)}`)] }).client.getMe().catch((e: unknown) => e)) as Error;
    expect(net).toBeInstanceOf(DiscordError);
    expect(net.message).not.toContain(t);
    expect(net.message).not.toContain(encodeURIComponent(t));
    expect(net.message).toContain("nicht erreichbar");
    const api = (await make({ "GET /users/@me": [json({ message: `401: Unauthorized ${t}\nzweite Zeile`, code: 0 }, 401)] }).client.getMe().catch((e: unknown) => e)) as DiscordError;
    expect(api.message).not.toContain(t);
    expect(api.message).not.toContain("zweite Zeile");
    expect(api).toMatchObject({ status: 401, fatal: true });
  });

  it("429: Retry-After (Header oder Body) wird übernommen, kein fataler Fehler", async () => {
    const a = (await make({ "GET /users/@me": [json({ message: "You are being rate limited.", retry_after: 1.5 }, 429, { "retry-after": "7" })] }).client.getMe().catch((e: unknown) => e)) as DiscordError;
    expect(a).toMatchObject({ status: 429, retryAfter: 7, fatal: false });
    expect(a.message).toContain("Ratenbegrenzung");
    const b = (await make({ "GET /users/@me": [json({ message: "slow down", retry_after: 1.2 }, 429)] }).client.getMe().catch((e: unknown) => e)) as DiscordError;
    expect(b).toMatchObject({ status: 429, retryAfter: 2 });
  });

  it("Antwort ohne JSON und fremder Inhalt gelten als Daten", async () => {
    await expect(make({ "GET /users/@me": [new Response("<html>Bad Gateway</html>", { status: 502 })] }).client.getMe()).rejects.toMatchObject({ status: 502 });
    await expect(make({ "GET /users/@me": [json({ message: 42 }, 500)] }).client.getMe()).rejects.toMatchObject({ status: 500 });
  });
});

describe("sendMessage", () => {
  it("antwortet mit message_reference, leeren allowed_mentions und Buttons nur für approve/reject", async () => {
    const { api, client } = make({ "POST /channels/70/messages": [json({ id: "5", channel_id: "70" })] });
    const sent = await client.sendMessage({ channelId: "70", text: "Hallo @everyone <@1>", replyTo: "10", buttons: [{ id: "approve", label: "Freigeben" }, { id: "reject", label: "Ablehnen" }, { id: "merge", label: "Mergen" }] });
    expect(sent.id).toBe("5");
    const body = api.calls[0]?.body;
    expect(body).toMatchObject({ content: "Hallo @everyone <@1>", allowed_mentions: { parse: [] }, message_reference: { message_id: "10", channel_id: "70", fail_if_not_exists: false } });
    expect(body?.["components"]).toEqual([
      { type: 1, components: [{ type: 2, style: 3, label: "Freigeben", custom_id: "qn:approve" }, { type: 2, style: 4, label: "Ablehnen", custom_id: "qn:reject" }] },
    ]);
  });

  it("ohne Bezug und Buttons; Text auf 2000 Zeichen gekürzt; Ids bleiben Zeichenketten", async () => {
    const { api, client } = make();
    await client.sendMessage({ channelId: "123456789012345678", text: "x".repeat(5000), buttons: [{ id: "merge", label: "m" }] });
    const body = api.calls[0]?.body as Record<string, unknown>;
    expect(api.calls[0]?.path).toBe("/channels/123456789012345678/messages");
    expect(body).not.toHaveProperty("message_reference");
    expect(body).not.toHaveProperty("components");
    expect((body["content"] as string).length).toBe(MAX_CONTENT);
    expect(buttonComponents(undefined)).toEqual([]);
  });
});

describe("acknowledgeInteraction", () => {
  it("antwortet mit Typ 6 (Deferred Update) ohne Bot-Token; das Token der Interaktion steht nie in einer Meldung", async () => {
    const secret = ["inter", "action", "tokenvalue"].join("-");
    const { api, client } = make({ [`POST /interactions/4/${secret}/callback`]: [new Response(null, { status: 204 })] });
    await client.acknowledgeInteraction({ id: "4", token: secret });
    expect(api.calls[0]).toMatchObject({ method: "POST", path: `/interactions/4/${secret}/callback`, body: { type: 6 } });
    expect(api.calls[0]?.headers).not.toHaveProperty("authorization");
    const failing = make({ [`POST /interactions/4/${secret}/callback`]: [json({ message: `Unknown interaction ${secret}` }, 404)] });
    const error = (await failing.client.acknowledgeInteraction({ id: "4", token: secret }).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain(secret);
  });
});

describe("scrub", () => {
  it("ersetzt alle Vorkommen und ignoriert leere Werte", () => {
    expect(scrub("a abc b abc", "abc")).toBe("a *** b ***");
    expect(scrub("a", undefined, "")).toBe("a");
  });
});
