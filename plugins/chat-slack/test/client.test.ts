import { describe, expect, it } from "vitest";
import { API_BASE, APP_TOKEN_SECRET, BOT_TOKEN_SECRET, SlackClient, SlackError, escapeText, scrub } from "../src/client.js";
import { appToken, botToken, fail, fakeApi, json, ok } from "./helpers.js";

const make = (queue = {}, bot: string | undefined = botToken(), app: string | undefined = appToken()) => {
  const api = fakeApi(queue);
  const client = new SlackClient({ secrets: async (name) => (name === BOT_TOKEN_SECRET ? bot : name === APP_TOKEN_SECRET ? app : undefined), fetch: api.fetch });
  return { api, client };
};

describe("Aufrufe", () => {
  it("apps.connections.open nutzt das App-Token, auth.test und chat.postMessage das Bot-Token (Header, nie im Rumpf oder Pfad)", async () => {
    const { api, client } = make();
    expect(await client.openConnection()).toBe("wss://wss-primary.slack.com/link/?ticket=abc");
    expect(await client.authTest()).toEqual({ userId: "UBOT", botId: "BBOT" });
    await client.postMessage({ channel: "C1", text: "hallo" });
    expect(api.calls.map((c) => c.url)).toEqual([`${API_BASE}/apps.connections.open`, `${API_BASE}/auth.test`, `${API_BASE}/chat.postMessage`]);
    expect(api.calls.map((c) => c.headers["authorization"])).toEqual([`Bearer ${appToken()}`, `Bearer ${botToken()}`, `Bearer ${botToken()}`]);
    for (const c of api.calls) {
      expect(c.url).not.toContain(botToken());
      expect(c.raw).not.toContain(botToken());
      expect(c.raw).not.toContain(appToken());
    }
  });

  it("postMessage: Text entschärft, kein mrkdwn, thread_ts; Buttons als Block mit action_id", async () => {
    const { api, client } = make();
    const sent = await client.postMessage({ channel: "C1", text: "a <@U1> & <!here> <http://x|y>", threadTs: "1.2", buttons: [{ action_id: "qn:approve", text: "Freigeben" }, { action_id: "qn:reject", text: "Ablehnen" }] });
    expect(sent).toEqual({ channel: "C1", ts: "1786000500.000100" });
    const body = api.calls[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({ channel: "C1", thread_ts: "1.2", mrkdwn: false, text: "a &lt;@U1&gt; &amp; &lt;!here&gt; &lt;http://x|y&gt;" });
    expect(JSON.stringify(body["blocks"])).toBe(
      JSON.stringify([
        { type: "section", text: { type: "plain_text", text: "a <@U1> & <!here> <http://x|y>", emoji: false } },
        { type: "actions", elements: [{ type: "button", action_id: "qn:approve", text: { type: "plain_text", text: "Freigeben", emoji: false }, value: "qn:approve" }, { type: "button", action_id: "qn:reject", text: { type: "plain_text", text: "Ablehnen", emoji: false }, value: "qn:reject" }] },
      ]),
    );
    await client.postMessage({ channel: "C1", text: "ohne" });
    expect(api.calls[1]?.body).not.toHaveProperty("blocks");
    expect(api.calls[1]?.body).not.toHaveProperty("thread_ts");
  });

  it("replies: Kanal, Thread und oldest als Formular", async () => {
    const { api, client } = make({ "conversations.replies": [ok({ messages: [{ ts: "1.1" }, { nope: true }] })] });
    expect(await client.replies({ channel: "C1", ts: "1.1", oldest: "5.000000" })).toEqual([{ ts: "1.1" }]);
    expect(api.calls[0]?.body).toMatchObject({ channel: "C1", ts: "1.1", oldest: "5.000000" });
    expect(escapeText("<&>")).toBe("&lt;&amp;&gt;");
  });

  it("liest die Tokens erst beim Aufruf und fordert nichts ohne Token", async () => {
    let reads = 0;
    const api = fakeApi();
    const client = new SlackClient({ secrets: async () => (reads++, undefined), fetch: api.fetch });
    expect(reads).toBe(0);
    await expect(client.authTest()).rejects.toMatchObject({ name: "SlackError", code: "not_authed", fatal: true });
    expect(api.calls).toEqual([]);
  });

  it("ungültige Antworten der API: nicht lesbar, keine Adresse, keine Kennung", async () => {
    await expect(make({ "auth.test": [new Response("<html>", { status: 502 })] }).client.authTest()).rejects.toMatchObject({ status: 502 });
    await expect(make({ "apps.connections.open": [ok({ url: "http://x" })] }).client.openConnection()).rejects.toThrow("keine Adresse");
    await expect(make({ "auth.test": [ok({})] }).client.authTest()).rejects.toThrow("keine Bot-Kennung");
    await expect(make({ "chat.postMessage": [ok({})] }).client.postMessage({ channel: "C1", text: "x" })).rejects.toThrow("keine Nachrichtenkennung");
  });
});

describe("Fehler", () => {
  it("Ratenbegrenzung: Retry-After wird übernommen", async () => {
    const { client } = make({ "chat.postMessage": [json({ ok: false, error: "ratelimited" }, 429, { "retry-after": "7" })] });
    const error = await client.postMessage({ channel: "C1", text: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SlackError);
    expect(error).toMatchObject({ status: 429, code: "ratelimited", retryAfter: 7, fatal: false });
  });

  it("invalid_auth und not_authed sind fatal, andere Fehler nicht", async () => {
    for (const code of ["invalid_auth", "not_authed"]) {
      const error = await make({ "auth.test": [fail(code)] }).client.authTest().catch((e: unknown) => e);
      expect(error).toMatchObject({ code, fatal: true });
      expect((error as Error).message).toContain("ungültig");
    }
    expect(await make({ "auth.test": [fail("channel_not_found")] }).client.authTest().catch((e: unknown) => e)).toMatchObject({ code: "channel_not_found", fatal: false });
  });

  it("Meldungen enthalten nie ein Token (Netzfehler, Fehlertext der API, URL-kodiert, beide Tokens)", async () => {
    const b = botToken();
    const a = appToken();
    const net = await make({ "auth.test": [new Error(`connect ECONNREFUSED ${b} ${encodeURIComponent(a)}\nzweite Zeile`)] }).client.authTest().catch((e: unknown) => e);
    const api = await make({ "auth.test": [fail(`bad ${a}`)] }).client.authTest().catch((e: unknown) => e);
    for (const error of [net, api]) {
      const message = (error as Error).message;
      for (const t of [a, b, encodeURIComponent(a)]) expect(message).not.toContain(t);
    }
    expect((net as Error).message).toContain("nicht erreichbar");
    expect((net as Error).message).not.toContain("zweite Zeile");
    expect(scrub(`x ${a} ${b}`, [a, b, undefined])).toBe("x *** ***");
    expect(await make().client.clean(`fehler ${a}\nmehr`)).toBe("fehler ***");
  });
});
