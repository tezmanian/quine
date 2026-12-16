import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, isHostAllowed, parseManifest } from "@quine/core";
import type { Logger, PluginContext } from "@quine/plugin-sdk";
import factory, { SlackChat, decodeText, parseSettings, type InboundEvent } from "../src/index.js";
import { SlackClient } from "../src/client.js";
import { backoffMs } from "../src/socket.js";
import { FakeSocket, appToken, botToken, eventsApi, fail, factory as socketFactory, fakeApi, json, message, noSleep, ok, secrets, silentLog } from "./helpers.js";

function make(queue: Parameters<typeof fakeApi>[0] = {}, settings = {}) {
  const api = fakeApi(queue);
  const log = silentLog();
  const sleep = noSleep();
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const setTimer = (fn: () => void, ms: number) => {
    const t = { fn, ms, cancelled: false };
    timers.push(t);
    return () => void (t.cancelled = true);
  };
  const chat = new SlackChat({ client: new SlackClient({ secrets, fetch: api.fetch }), log, sleep, setTimer, socketFactory: socketFactory(), settings });
  const events: InboundEvent[] = [];
  const handler = vi.fn(async (e: InboundEvent) => void events.push(e));
  return { api, chat, log, sleep, timers, events, handler };
}

beforeEach(() => {
  FakeSocket.all = [];
});

/** Wartet, bis die `n`-te Verbindung offen ist */
const socketAt = async (n: number): Promise<FakeSocket> => {
  await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThanOrEqual(n));
  return FakeSocket.all[n - 1] as FakeSocket;
};

describe("Manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("../quine-plugin.json", import.meta.url), "utf8"));

  it("Erweiterungspunkt trigger, nur slack.com, die beiden Secrets, Konfiguration ohne Secrets", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-chat-slack", extensionPoint: "trigger", permissions: { network: ["slack.com", "*.slack.com"], secrets: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"] } });
    expect(Object.keys(manifest.configSchema.properties)).toEqual(["maxBackoffSeconds", "notifyChannelId"]);
    expect(JSON.stringify(manifest)).not.toMatch(/xox[a-z]-|xapp-/);
  });

  it("Fabrik: liest die Tokens nicht beim Laden; Konfiguration wird übernommen", () => {
    const read = vi.fn(secrets);
    const ctx = { config: { maxBackoffSeconds: 5, notifyChannelId: "C9" }, secrets: read, log: silentLog(), events: { emit: () => undefined } } as unknown as PluginContext;
    const plugin = factory(ctx) as SlackChat;
    expect(read).not.toHaveBeenCalled();
    expect(plugin.service).toBe("slack");
    expect(plugin.settings).toEqual({ maxBackoffSeconds: 5, notifyChannelId: "C9" });
    expect(plugin.running).toBe(false); // ohne Empfänger keine Verbindung
    expect(parseSettings({ maxBackoffSeconds: "x" })).toEqual({});
  });
});

describe("Umschläge → Ereignisse", () => {
  const tr = async (event: Record<string, unknown>, t = make()) => t.chat.translate(eventsApi("e1", event));

  it("Erwähnung am Anfang wird @quine; Kanal, Absender, Zeit; id aus Kanal und ts (Nachricht und Erwähnung zählen einmal)", async () => {
    const a = await tr(message());
    const b = await tr(message({ type: "app_mention", channel_type: undefined }));
    expect(a).toEqual({ service: "slack", id: "msg:C1:1786000000.000100", channel: "C1", direct: false, sender: { id: "U42", name: "U42", bot: false }, text: "@quine Baue X", ref: "C1:1786000000.000100", at: "2026-08-06T07:06:40.000Z" });
    expect(b?.id).toBe(a?.id);
  });

  it("Direktnachricht und Antwort im Thread (replyTo = Wurzel)", async () => {
    const dm = await tr(message({ channel: "D1", channel_type: "im", text: "ABCD-EFGH" }));
    expect(dm).toMatchObject({ direct: true, channel: "D1", text: "ABCD-EFGH" });
    const reply = await tr(message({ ts: "1786000100.000200", thread_ts: "1786000000.000100", text: "freigeben" }));
    expect(reply).toMatchObject({ replyTo: "C1:1786000000.000100", ref: "C1:1786000100.000200" });
    const root = await tr(message({ thread_ts: "1786000000.000100" })); // Wurzel selbst: kein replyTo
    expect(root).not.toHaveProperty("replyTo");
  });

  it("Fremdtext: Kodierung von Slack wird zu Klartext, nichts bleibt als Erwähnung oder Link stehen", async () => {
    const e = await tr(message({ text: "<@UBOT> neu <@U9|eve> <#C5|allg> <!here> <!subteam^S1|team> <https://x.example/a?b=1&amp;c=2|Link> <mailto:a@b.c> &lt;@UBOT&gt; &amp;lt;" }));
    expect(e?.text).toBe("@quine neu @eve #allg here team Link (https://x.example/a?b=1&c=2) mailto:a@b.c <@UBOT> &lt;");
    expect(decodeText("<@U1>")).toBe("@U1");
    // die Erwähnung zählt nur am Anfang
    expect((await tr(message({ text: "hallo <@UBOT>" })))?.text).toBe("hallo @UBOT");
  });

  it("Bots: andere Bots mit Kennzeichen, eigene Nachrichten (user und bot_id) und Bearbeitungen/Löschungen/Beitritte ignoriert", async () => {
    expect(await tr(message({ user: undefined, bot_id: "B7", subtype: "bot_message", username: "Robo" }))).toMatchObject({ sender: { id: "B7", name: "Robo", bot: true } });
    expect(await tr(message({ user: "U7", bot_id: "B7" }))).toMatchObject({ sender: { bot: true } });
    expect(await tr(message({ user: "UBOT" }))).toBeUndefined();
    expect(await tr(message({ user: undefined, bot_id: "BBOT", subtype: "bot_message" }))).toBeUndefined();
    for (const subtype of ["message_changed", "message_deleted", "channel_join", "message_replied"]) expect(await tr(message({ subtype }))).toBeUndefined();
    expect(await tr(message({ user: undefined }))).toBeUndefined(); // kein Absender
    expect(await tr(message({ text: "" }))).toBeUndefined();
    expect(await tr({ type: "reaction_added" })).toBeUndefined();
  });

  it("Slash-Befehl: Text /quine …, Anker im Kanal wird zum Thread; Wiederholung legt keinen zweiten Anker an", async () => {
    const t = make({ "chat.postMessage": [ok({ channel: "C1", ts: "1786000500.000100" })] });
    const envelope = { type: "slash_commands", envelope_id: "s1", payload: { command: "/quine", text: "neu Projekt: Baue <X>", user_id: "U42", user_name: "bob", channel_id: "C1", trigger_id: "T1" } };
    const first = await t.chat.translate(envelope);
    expect(first).toEqual({ service: "slack", id: "cmd:T1", channel: "C1", direct: false, sender: { id: "U42", name: "bob", bot: false }, text: "/quine neu Projekt: Baue X", ref: "C1:1786000500.000100" });
    const again = await t.chat.translate(envelope);
    expect(again?.ref).toBe(first?.ref);
    expect(t.api.calls.filter((c) => c.method === "chat.postMessage")).toHaveLength(1);
    // Antwort geht in den Thread des Ankers
    await t.chat.reply(first?.ref as string, "ok");
    expect(t.api.calls.at(-1)?.body).toMatchObject({ thread_ts: "1786000500.000100" });
    // Direktnachricht
    expect(await t.chat.translate({ ...envelope, payload: { ...envelope.payload, channel_id: "D1", trigger_id: "T2" } })).toMatchObject({ direct: true });
  });

  it("Slash-Befehl: scheitert der Anker, wirft die Verarbeitung (keine Bestätigung)", async () => {
    const t = make({ "chat.postMessage": [fail("not_in_channel")] });
    await expect(t.chat.translate({ type: "slash_commands", envelope_id: "s1", payload: { text: "neu x", user_id: "U1", channel_id: "C1", trigger_id: "T1" } })).rejects.toThrow("not_in_channel");
  });

  it("Button: qn:approve / qn:reject mit Verweis auf die Nachricht; fremde Aktionen und Arten ignoriert", async () => {
    const t = make();
    const click = (actionId: string, over: Record<string, unknown> = {}) => ({
      type: "interactive",
      envelope_id: "i1",
      payload: { type: "block_actions", trigger_id: "TR1", user: { id: "U42", username: "bob" }, channel: { id: "C1" }, container: { message_ts: "1786000600.000300" }, message: { ts: "1786000600.000300", thread_ts: "1786000000.000100" }, actions: [{ action_id: actionId }], ...over },
    });
    expect(await t.chat.translate(click("qn:approve"))).toEqual({ service: "slack", id: "btn:TR1", channel: "C1", direct: false, sender: { id: "U42", name: "bob", bot: false }, text: "", ref: "C1:1786000600.000300", button: "approve" });
    expect(await t.chat.translate(click("qn:reject"))).toMatchObject({ button: "reject" });
    expect(await t.chat.translate(click("qn:merge"))).toBeUndefined();
    expect(await t.chat.translate(click("evil:approve"))).toBeUndefined();
    expect(await t.chat.translate(click("qn:approve", { type: "view_submission" }))).toBeUndefined();
    expect(await t.chat.translate({ type: "something_else", envelope_id: "x", payload: {} })).toBeUndefined();
    // Antwort auf die Nachricht mit dem Button geht in den Thread der Wurzel
    await t.chat.reply("C1:1786000600.000300", "ok");
    expect(t.api.calls.at(-1)?.body).toMatchObject({ thread_ts: "1786000000.000100" });
  });
});

describe("Verbindung (Socket Mode)", () => {
  it("ohne Empfänger keine Verbindung; Anmelden öffnet sie mit dem App-Token; Abmelden schließt sie", async () => {
    const t = make();
    await t.chat.start(async () => undefined);
    expect(t.chat.running).toBe(false);
    expect(t.api.calls).toEqual([]);
    t.chat.onMessage(t.handler);
    expect(t.chat.running).toBe(true);
    const socket = await socketAt(1);
    expect(socket.url).toBe("wss://wss-primary.slack.com/link/?ticket=abc");
    expect(t.api.calls[0]?.headers["authorization"]).toBe(`Bearer ${appToken()}`);
    socket.hello();
    t.chat.onMessage(undefined);
    await vi.waitFor(() => expect(t.chat.running).toBe(false));
    expect(socket.closed).toBe(true);
  });

  it("bestätigt erst nach erfolgreicher Verarbeitung durch den Server", async () => {
    const t = make();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    t.chat.onMessage(async (e) => {
      await gate;
      t.events.push(e);
    });
    const socket = await socketAt(1);
    socket.hello();
    socket.receive(eventsApi("env-1", message()));
    await new Promise((r) => setTimeout(r, 20));
    expect(socket.sent).toEqual([]); // Handler läuft noch
    release();
    await vi.waitFor(() => expect(socket.sent).toEqual([{ envelope_id: "env-1" }]));
    expect(t.events.map((e) => e.id)).toEqual(["msg:C1:1786000000.000100"]);
    await t.chat.stop();
  });

  it("scheitert die Verarbeitung, gibt es keine Bestätigung (Slack stellt erneut zu); danach geht es weiter; Meldung ohne Token", async () => {
    const t = make();
    let fails = true;
    t.chat.onMessage(async (e) => {
      if (fails) throw new Error(`kaputt ${appToken()}`);
      t.events.push(e);
    });
    const socket = await socketAt(1);
    socket.hello();
    socket.receive(eventsApi("env-1", message()));
    await vi.waitFor(() => expect(t.log.lines.some((l) => l.includes("keine Bestätigung"))).toBe(true));
    expect(socket.sent).toEqual([]);
    expect(t.log.lines.join("\n")).not.toContain(appToken());
    fails = false;
    socket.receive(eventsApi("env-1", message())); // erneute Zustellung
    await vi.waitFor(() => expect(socket.sent).toEqual([{ envelope_id: "env-1" }]));
    await t.chat.stop();
  });

  it("Umschläge ohne Ereignis (fremde Art, eigene Nachricht) werden bestätigt; Umschläge ohne envelope_id nicht", async () => {
    const t = make();
    t.chat.onMessage(t.handler);
    const socket = await socketAt(1);
    socket.hello();
    socket.receive(eventsApi("a", message({ user: "UBOT" })));
    socket.receive({ type: "events_api", payload: {} });
    socket.emit("message", "kein json");
    socket.receive({ type: "slash_commands", envelope_id: "b", payload: {} });
    await vi.waitFor(() => expect(socket.sent).toEqual([{ envelope_id: "a" }, { envelope_id: "b" }]));
    expect(t.handler).not.toHaveBeenCalled();
    await t.chat.stop();
  });

  it("Umschläge werden der Reihe nach verarbeitet", async () => {
    const t = make();
    t.chat.onMessage(t.handler);
    const socket = await socketAt(1);
    socket.hello();
    socket.receive(eventsApi("1", message({ ts: "1786000001.000100" })));
    socket.receive(eventsApi("2", message({ ts: "1786000002.000100" })));
    await vi.waitFor(() => expect(socket.sent).toEqual([{ envelope_id: "1" }, { envelope_id: "2" }]));
    expect(t.events.map((e) => e.ref)).toEqual(["C1:1786000001.000100", "C1:1786000002.000100"]);
    await t.chat.stop();
  });

  it("disconnect: sofort neu verbinden, ohne Pause", async () => {
    const t = make();
    t.chat.onMessage(t.handler);
    const first = await socketAt(1);
    first.hello();
    first.receive({ type: "disconnect", reason: "refresh_requested" });
    const second = await socketAt(2);
    expect(first.closed).toBe(true);
    expect(t.sleep).not.toHaveBeenCalled();
    second.hello();
    second.receive(eventsApi("env-2", message()));
    await vi.waitFor(() => expect(second.sent).toEqual([{ envelope_id: "env-2" }]));
    await t.chat.stop();
  });

  it("abgebrochene Verbindung: Pause 1 s nach einer begrüßten, danach 2, 3 … s (ohne hello, bis maxBackoffSeconds)", async () => {
    const t = make({}, { maxBackoffSeconds: 3 });
    t.chat.onMessage(t.handler);
    const first = await socketAt(1);
    first.hello();
    first.emit("close");
    for (let n = 2; n <= 5; n++) (await socketAt(n)).emit("error");
    await vi.waitFor(() => expect(t.sleep.mock.calls.length).toBeGreaterThanOrEqual(5));
    await t.chat.stop();
    expect(t.sleep.mock.calls.slice(0, 5).map((c) => c[0])).toEqual([1000, 2000, 3000, 3000, 3000]);
  });

  it("keine Begrüßung innerhalb der Frist: Verbindung wird verworfen und neu aufgebaut", async () => {
    const t = make();
    t.chat.onMessage(t.handler);
    const first = await socketAt(1);
    await vi.waitFor(() => expect(t.timers.length).toBe(1));
    expect(t.timers[0]?.ms).toBe(30_000);
    t.timers[0]?.fn();
    await socketAt(2);
    expect(first.closed).toBe(true);
    (await socketAt(2)).hello();
    expect(t.timers[1]?.cancelled).toBe(true); // hello bricht den Zeitgeber ab
    await t.chat.stop();
  });

  it("Fehler beim Öffnen: Pause verdoppelt sich; Ratenbegrenzung gilt; ungültiges Token meldet nur einmal", async () => {
    const t = make({ "apps.connections.open": [json({ ok: false }, 429, { "retry-after": "7" }), new Error(`netz ${appToken()}`), fail("invalid_auth")] });
    t.chat.onMessage(t.handler);
    await vi.waitFor(() => expect(t.sleep.mock.calls.length).toBeGreaterThanOrEqual(5));
    await t.chat.stop();
    expect(t.sleep.mock.calls.slice(0, 5).map((c) => c[0])).toEqual([7000, 2000, 60_000, 60_000, 60_000]);
    expect(t.log.lines.filter((l) => l.startsWith("error"))).toHaveLength(1);
    expect(t.log.lines.join("\n")).not.toContain(appToken());
    expect(FakeSocket.all).toEqual([]);
    expect(backoffMs(undefined, 20, 60)).toBe(60_000);
  });
});

describe("Gesprächs-Erweiterung", () => {
  it("capabilities: Threads und Buttons, kein Bearbeiten, keine Dateien", () => {
    expect(make().chat.capabilities()).toEqual({ threads: true, buttons: true, edit: false, files: false });
  });

  it("reply: im Thread der Nachricht, Verweis der gesendeten; Buttons nur freigeben/ablehnen", async () => {
    const t = make({ "chat.postMessage": [ok({ channel: "C1", ts: "1786000900.000500" })] });
    const r = await t.chat.reply("C1:1786000000.000100", "Plan <wartet>", { buttons: [{ id: "approve", label: "Freigeben" }, { id: "reject", label: "Ablehnen" }, { id: "merge", label: "Mergen" }] });
    expect(r).toEqual({ ref: "C1:1786000900.000500" });
    const body = t.api.calls[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({ channel: "C1", thread_ts: "1786000000.000100", text: "Plan &lt;wartet&gt;", mrkdwn: false });
    const actions = (body["blocks"] as { type: string; elements?: { action_id: string }[] }[])[1];
    expect(actions?.elements?.map((e) => e.action_id)).toEqual(["qn:approve", "qn:reject"]);
    // Antwort auf die eigene Antwort bleibt im selben Thread
    await t.chat.reply("C1:1786000900.000500", "noch eins");
    expect(t.api.calls[1]?.body).toMatchObject({ thread_ts: "1786000000.000100" });
    expect(t.api.calls[1]?.body).not.toHaveProperty("blocks");
    await expect(t.chat.reply("kein verweis", "x")).rejects.toThrow("Ungültiger Verweis");
    await expect(t.chat.reply("C1:1:5", "x")).rejects.toThrow("Ungültiger Verweis");
  });

  it("listReplies: liest den Verlauf bei Slack, ohne Wurzel, seit `since`, mit Absendern und Klartext", async () => {
    const messages = [
      { ts: "1786000000.000100", user: "U42", text: "Wurzel" },
      { ts: "1786000100.000200", thread_ts: "1786000000.000100", user: "U42", text: "<@UBOT> ja <@U9|eve>" },
      { ts: "1786000200.000300", thread_ts: "1786000000.000100", user: "UBOT", text: "Plan" },
    ];
    const t = make({ "conversations.replies": [ok({ messages })] });
    const all = await t.chat.listReplies("C1:1786000000.000100");
    expect(all.map((m) => [m.ref, m.sender.bot, m.text])).toEqual([["C1:1786000100.000200", false, "@UBOT ja @eve"], ["C1:1786000200.000300", true, "Plan"]]);
    expect(all[0]).toMatchObject({ id: "msg:C1:1786000100.000200", replyTo: "C1:1786000000.000100", at: "2026-08-06T07:08:20.000Z" });
    const later = await t.chat.listReplies("C1:1786000000.000100", "2026-08-06T07:08:21.000Z");
    expect(later.map((m) => m.ref)).toEqual(["C1:1786000200.000300"]);
    expect(t.api.calls.at(-1)?.body).toMatchObject({ channel: "C1", ts: "1786000000.000100", oldest: "1786000101.000000" });
    await expect(t.chat.listReplies("x")).rejects.toThrow("Ungültiger Verweis");
  });

  it("notify (Notifier): nur mit notifyChannelId, sonst nichts", async () => {
    const off = make();
    await off.chat.notify({ title: "t", body: "b", level: "info" });
    expect(off.api.calls).toEqual([]);
    const on = make({}, { notifyChannelId: "C77" });
    await on.chat.notify({ title: "Titel", body: "Text", url: "https://q.example/tasks/1", level: "action" });
    expect(on.api.calls[0]).toMatchObject({ method: "chat.postMessage", body: { channel: "C77", text: "Titel\nText\nhttps://q.example/tasks/1" } });
    expect(on.api.calls[0]?.body).not.toHaveProperty("thread_ts");
  });

  it("stop (TriggerSource) meldet den Empfänger ab", async () => {
    const t = make();
    t.chat.onMessage(t.handler);
    await t.chat.stop();
    expect(t.chat.running).toBe(false);
    await expect(t.chat.handle({ type: "events_api", envelope_id: "x", payload: {} })).rejects.toThrow("Kein Empfänger");
  });
});

describe("Verdrahtung mit dem Server (Plan-Bindung)", () => {
  /** Nachbildung des Servers: merkt sich gesendete Nachrichten (`link`) und prüft wie `ChatService`, ob sich eine Antwort auf die Plan-Nachricht bezieht */
  function server(t: ReturnType<typeof make>) {
    const planMessages = new Set<string>();
    return {
      planMessages,
      /** Plan-Nachricht senden wie `ChatService.say` (mit Buttons) */
      async sendPlan(thread: string): Promise<string> {
        const { ref } = await t.chat.reply(thread, "Plan wartet auf Freigabe", { buttons: [{ id: "approve", label: "Freigeben" }, { id: "reject", label: "Ablehnen" }] });
        planMessages.add(ref);
        return ref;
      },
      /** Wie `thread()`: Antwort per Wort bezieht sich auf `replyTo`, Button auf `ref` */
      isCurrentPlan(e: InboundEvent): boolean {
        const planRef = e.button !== undefined ? e.ref : e.replyTo;
        return planRef !== undefined && planMessages.has(planRef);
      },
    };
  }

  it("Antwort „freigeben“ im Thread bezieht sich auf die Plan-Nachricht (nicht auf die Wurzel); Button auf seine Nachricht", async () => {
    const t = make({ "chat.postMessage": [ok({ channel: "C1", ts: "1786000500.000100" }), ok({ channel: "C1", ts: "1786000600.000100" })] });
    const s = server(t);
    const root = "C1:1786000000.000100";
    await t.chat.reply(root, "Aufgabe angelegt"); // Bestätigung ohne Buttons
    const plan = await s.sendPlan(root);
    expect(plan).toBe("C1:1786000600.000100");
    const word = await t.chat.translate(eventsApi("e1", message({ ts: "1786000700.000100", thread_ts: "1786000000.000100", text: "freigeben" })));
    expect(word?.replyTo).toBe(plan);
    expect(s.isCurrentPlan(word as InboundEvent)).toBe(true);
    const reject = await t.chat.translate(eventsApi("e2", message({ ts: "1786000800.000100", thread_ts: "1786000000.000100", text: "ablehnen Zu groß" })));
    expect(reject).toMatchObject({ replyTo: plan, text: "ablehnen Zu groß" });
    const button = await t.chat.translate({ type: "interactive", envelope_id: "e3", payload: { type: "block_actions", trigger_id: "T1", user: { id: "U42" }, channel: { id: "C1" }, message: { ts: "1786000600.000100", thread_ts: "1786000000.000100" }, actions: [{ action_id: "qn:approve" }] } });
    expect(s.isCurrentPlan(button as InboundEvent)).toBe(true);
  });

  it("ein neuer Plan ersetzt den Bezug; nach einem Neustart kommt er aus dem Verlauf bei Slack", async () => {
    const t = make({ "chat.postMessage": [ok({ channel: "C1", ts: "1786000500.000100" }), ok({ channel: "C1", ts: "1786000900.000100" })] });
    const s = server(t);
    const root = "C1:1786000000.000100";
    const first = await s.sendPlan(root);
    const second = await s.sendPlan(root);
    const reply = message({ ts: "1786001000.000100", thread_ts: "1786000000.000100", text: "freigeben" });
    const e = await t.chat.translate(eventsApi("e1", reply));
    expect(e?.replyTo).toBe(second);
    expect(s.isCurrentPlan(e as InboundEvent) && e?.replyTo !== first).toBe(true);
    // Neustart: nichts im Speicher, der Verlauf enthält die Plan-Nachrichten des Bots (mit Buttons) und eine Nachricht ohne
    const blocks = [{ type: "actions", elements: [{ type: "button", action_id: "qn:approve" }] }];
    const fresh = make({
      "conversations.replies": [ok({ messages: [{ ts: "1786000000.000100", user: "U42", text: "x" }, { ts: "1786000500.000100", user: "UBOT", text: "Plan", blocks }, { ts: "1786000900.000100", user: "UBOT", text: "Plan 2", blocks }, { ts: "1786000950.000100", user: "UBOT", text: "Danke" }, { ts: "1786000960.000100", user: "U42", text: "gefälscht", blocks }] })],
    });
    const after = await fresh.chat.translate(eventsApi("e2", reply));
    expect(after?.replyTo).toBe("C1:1786000900.000100");
    // Verlauf nicht lesbar oder ohne Plan-Nachricht: die Wurzel
    const none = make({ "conversations.replies": [fail("channel_not_found")] });
    expect((await none.chat.translate(eventsApi("e3", reply)))?.replyTo).toBe(root);
  });

  describe("Anlegen als Antwort in einem Thread (Bezug ohne Plan)", () => {
    const root = "C1:1786000000.000100";
    const create = message({ ts: "1786000100.000100", thread_ts: "1786000000.000100", text: "<@UBOT> neu Baue Y" });
    const createRef = "C1:1786000100.000100";
    const confirmed = "C1:1786000200.000100"; // Antwort des Servers „Aufgabe angelegt“, vom Server mit der Aufgabe verknüpft
    const answer = message({ ts: "1786000300.000100", thread_ts: "1786000000.000100", text: "Antwort auf die Rückfrage" });
    const mentionAnswer = message({ ts: "1786000350.000100", thread_ts: "1786000000.000100", text: "<@UBOT> 1: ja" });
    const later = message({ ts: "1786000400.000100", thread_ts: "1786000000.000100", text: "2: nein" });
    const confirm = { "chat.postMessage": [ok({ channel: "C1", ts: "1786000200.000100" })] };

    it("(a) Bezug ist die Bestätigung „Aufgabe angelegt“, nicht die Wurzel; (d) ohne Bestätigung bleibt es die Wurzel", async () => {
      const t = make(confirm);
      expect((await t.chat.translate(eventsApi("e1", create)))?.replyTo).toBe(root);
      expect((await t.chat.reply(createRef, "Aufgabe angelegt: Baue Y\nhttps://quine.example/tasks/1")).ref).toBe(confirmed);
      expect((await t.chat.translate(eventsApi("e2", answer)))?.replyTo).toBe(confirmed);
      const plain = make();
      expect((await plain.chat.translate(eventsApi("e3", answer)))?.replyTo).toBe(root);
      // (e) Wurzel selbst: weiter ohne replyTo
      expect(await t.chat.translate(eventsApi("e4", message({ thread_ts: "1786000000.000100" })))).not.toHaveProperty("replyTo");
    });

    it("(b) nach einem Neustart kommt der Bezug aus dem Verlauf (erste eigene Bestätigung)", async () => {
      const t = make({ "conversations.replies": [ok({ messages: [{ ts: "1786000000.000100", user: "U42", text: "x" }, { ts: "1786000100.000100", user: "U42", text: "<@UBOT> neu Baue Y" }, { ts: "1786000200.000100", user: "UBOT", text: "Aufgabe angelegt: Baue Y" }, { ts: "1786000250.000100", user: "U42", text: "Kommentar" }, { ts: "1786000260.000100", user: "UBOT", text: "Aufgabe angelegt: Baue Z" }] })] });
      expect((await t.chat.translate(eventsApi("e1", answer)))?.replyTo).toBe(confirmed);
      expect((await t.chat.translate(eventsApi("e2", later)))?.replyTo).toBe(confirmed); // gemerkt, kein zweiter Verlaufsabruf
    });

    it("(c) mit Plan-Nachricht hat der Plan Vorrang", async () => {
      const t = make({ "chat.postMessage": [ok({ channel: "C1", ts: "1786000200.000100" }), ok({ channel: "C1", ts: "1786000250.000100" })] });
      await t.chat.translate(eventsApi("e1", create));
      await t.chat.reply(createRef, "Aufgabe angelegt: Baue Y");
      const { ref } = await t.chat.reply(root, "Plan", { buttons: [{ id: "approve", label: "Freigeben" }] });
      expect((await t.chat.translate(eventsApi("e2", answer)))?.replyTo).toBe(ref);
    });

    it("(f) Aufgabe an der Wurzel: Antwort mit Erwähnung ändert den Bezug nicht", async () => {
      const t = make(confirm);
      expect(await t.chat.translate(eventsApi("e0", message({ text: "<@UBOT> Baue X" })))).not.toHaveProperty("replyTo");
      await t.chat.reply(root, "Aufgabe angelegt: Baue X");
      expect((await t.chat.translate(eventsApi("e1", mentionAnswer)))?.replyTo).toBe(confirmed);
      expect((await t.chat.translate(eventsApi("e2", later)))?.replyTo).toBe(confirmed);
    });

    it("(g) Erwähnung und zweites `neu` nach dem Anlegen ändern den Bezug nicht; eine spätere Bestätigung auch nicht", async () => {
      const t = make({ "chat.postMessage": [ok({ channel: "C1", ts: "1786000200.000100" }), ok({ channel: "C1", ts: "1786000380.000100" })] });
      await t.chat.translate(eventsApi("e1", create));
      await t.chat.reply(createRef, "Aufgabe angelegt: Baue Y");
      expect((await t.chat.translate(eventsApi("e2", mentionAnswer)))?.replyTo).toBe(confirmed);
      expect((await t.chat.translate(eventsApi("e3", message({ ts: "1786000370.000100", thread_ts: "1786000000.000100", text: "<@UBOT> neu Baue Z" }))))?.replyTo).toBe(confirmed);
      await t.chat.reply("C1:1786000370.000100", "Aufgabe angelegt: Baue Z");
      expect((await t.chat.translate(eventsApi("e4", later)))?.replyTo).toBe(confirmed);
    });

    it("(h) erste Anlage scheitert (Rückfrage nach dem Projekt, Konto nicht gebunden), zweite gelingt: Bezug ist die zweite", async () => {
      const t = make({ "chat.postMessage": [ok({ channel: "C1", ts: "1786000110.000100" }), ok({ channel: "C1", ts: "1786000310.000100" })] });
      await t.chat.translate(eventsApi("e1", create));
      await t.chat.reply(createRef, "In welchem Projekt? Schreib: @quine <Projekt>: <Text>");
      expect((await t.chat.translate(eventsApi("e2", message({ ts: "1786000300.000100", thread_ts: "1786000000.000100", text: "<@UBOT> Web: Baue Y" }))))?.replyTo).toBe(root);
      await t.chat.reply("C1:1786000300.000100", "Aufgabe angelegt: Baue Y");
      expect((await t.chat.translate(eventsApi("e3", later)))?.replyTo).toBe("C1:1786000310.000100");
    });

    it("(i) Verlauf nicht lesbar: Bezug ist die Wurzel", async () => {
      const t = make({ "conversations.replies": [fail("channel_not_found")] });
      expect((await t.chat.translate(eventsApi("e1", answer)))?.replyTo).toBe(root);
    });
  });
});

describe("Verbindungsüberwachung", () => {
  it("lange keine Nachricht nach dem hello: Verbindung wird verworfen und sofort neu aufgebaut; jede Nachricht setzt die Frist zurück", async () => {
    const t = make();
    t.chat.onMessage(t.handler);
    const first = await socketAt(1);
    first.hello();
    await vi.waitFor(() => expect(t.timers.length).toBe(2)); // hello-Frist (abgebrochen) und Überwachung
    expect(t.timers[0]?.cancelled).toBe(true);
    expect(t.timers[1]?.cancelled).toBe(false);
    first.receive(eventsApi("env-1", message({ user: "UBOT" })));
    await vi.waitFor(() => expect(t.timers.length).toBe(3));
    expect(t.timers[1]?.cancelled).toBe(true);
    t.timers[2]?.fn(); // Frist verstrichen, ohne dass close oder error kam
    await socketAt(2);
    expect(first.closed).toBe(true);
    expect(t.sleep).not.toHaveBeenCalled();
    expect(t.log.lines.some((l) => l.startsWith("warn") && l.includes("lange keine Nachricht"))).toBe(true);
    await t.chat.stop();
  });
});

describe("Laden über den Plugin-Host", () => {
  const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
  const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

  it("Konfiguration: Standardwerte, Grenzen, Unbekanntes wird abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ maxBackoffSeconds: 60, notifyChannelId: "" });
    expect(v.validate(manifest, { maxBackoffSeconds: 5, notifyChannelId: "C0123ABCDEF" })).toMatchObject({ maxBackoffSeconds: 5, notifyChannelId: "C0123ABCDEF" });
    for (const bad of [{ maxBackoffSeconds: 0 }, { maxBackoffSeconds: 601 }, { notifyChannelId: "abc" }, { notifyChannelId: "X123" }, { token: "x" }]) expect(() => v.validate(manifest, bad)).toThrow(ConfigError);
  });

  it("liefert Dienst slack mit den Methoden der Gesprächs-Erweiterung; Rechte nur slack.com und Unterdomänen; ohne Empfänger keine Verbindung (gebautes Plugin nötig: pnpm build)", async () => {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource({}), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-chat-slack");
    if (!ours) throw new Error("Plugin nicht gefunden");
    const loaded = await host.load(ours, { maxBackoffSeconds: 10 });
    const instance = loaded.instance as unknown as SlackChat;
    expect(instance).toMatchObject({ id: "chat-slack", service: "slack" });
    for (const name of ["capabilities", "reply", "listReplies", "onMessage", "start", "stop", "notify"] as const) expect(typeof instance[name]).toBe("function");
    expect(instance.running).toBe(false);
    expect(instance.settings.maxBackoffSeconds).toBe(10);
    const granted = host.permissionsOf("@quine/plugin-chat-slack");
    if (!granted) throw new Error("keine Rechte");
    expect(isHostAllowed(granted, "slack.com")).toBe(true);
    expect(isHostAllowed(granted, "wss-primary.slack.com")).toBe(true);
    expect(isHostAllowed(granted, "example.org")).toBe(false);
    expect(botToken()).not.toBe("");
  });
});
