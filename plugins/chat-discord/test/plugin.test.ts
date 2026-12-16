import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, isHostAllowed, parseManifest } from "@quine/core";
import type { Logger } from "@quine/plugin-sdk";
import { DiscordChat, MAX_ATTEMPTS, MAX_QUEUE, SKIP_AFTER_MS, parseSettings, type InboundEvent } from "../src/index.js";
import { DiscordClient } from "../src/client.js";
import { dispatch, fakeApi, fakeSockets, interaction, json, manualClock, message, ready, settle, silentLog, token } from "./helpers.js";

const BOT = "900000000000000001";

function make(queue: Parameters<typeof fakeApi>[0] = {}, settings = {}, extra: { sleep?: (ms: number, s: AbortSignal) => Promise<void>; now?: () => number } = {}) {
  const api = fakeApi({ "GET /gateway/bot": [json({ url: "wss://gateway.discord.gg" })], ...queue });
  const log = silentLog();
  const { factory, sockets } = fakeSockets();
  const sleep = manualClock();
  const timer = manualClock();
  const chat = new DiscordChat({
    client: new DiscordClient({ secrets: async () => token(), fetch: api.fetch }),
    log,
    settings,
    sleep: extra.sleep ?? (async () => undefined),
    ...(extra.now ? { now: extra.now } : {}),
    gateway: { createSocket: factory, sleep: sleep.fn, timer: timer.fn, random: () => 0 },
  });
  const events: InboundEvent[] = [];
  const handler = vi.fn(async (e: InboundEvent) => void events.push(e));
  /** meldet den Empfänger an und liefert die Verbindung nach READY */
  const connect = async (h: (e: InboundEvent) => Promise<void> = handler) => {
    chat.onMessage(h);
    await settle();
    const socket = sockets[0]!;
    socket.hello();
    socket.serverSend(ready());
    await settle();
    return socket;
  };
  return { api, chat, log, sockets, events, handler, connect, sleep };
}

let seq = 1;
const msg = (over: Record<string, unknown> = {}) => dispatch("MESSAGE_CREATE", message(over), ++seq);

describe("Gesprächs-Erweiterung", () => {
  it("capabilities und Kennung", () => {
    const { chat } = make();
    expect(chat.capabilities()).toEqual({ threads: true, buttons: true, edit: false, files: false });
    expect(chat).toMatchObject({ id: "chat-discord", service: "discord" });
  });

  it("reply: Antwort per message_reference, Buttons nur approve/reject, Verweis der gesendeten Nachricht", async () => {
    const t = make({ "POST /channels/700000000000000001/messages": [json({ id: "800000000000000099", channel_id: "700000000000000001" })] });
    const r = await t.chat.reply("700000000000000001:800000000000000010", "Plan bereit", { buttons: [{ id: "approve", label: "Freigeben" }, { id: "reject", label: "Ablehnen" }] });
    expect(r).toEqual({ ref: "700000000000000001:800000000000000099" });
    expect(t.api.calls[0]?.body).toMatchObject({ content: "Plan bereit", allowed_mentions: { parse: [] }, message_reference: { message_id: "800000000000000010" } });
    expect(JSON.stringify(t.api.calls[0]?.body["components"])).toContain("qn:reject");
    await expect(t.chat.reply("kaputt", "x")).rejects.toThrow("Ungültiger Verweis");
    expect(t.api.calls).toHaveLength(1);
  });

  it("listReplies: nur Antworten auf den Verweis, seit `since`; Ids bleiben Zeichenketten", async () => {
    const t = make();
    const s = await t.connect();
    s.serverSend(msg({ id: "800000000000000011", content: "a", message_reference: { message_id: "800000000000000003" }, timestamp: "2026-08-06T07:06:40.000Z" }));
    s.serverSend(msg({ id: "800000000000000012", content: "b", message_reference: { message_id: "800000000000000003" }, timestamp: "2026-08-06T07:08:00.000Z" }));
    s.serverSend(msg({ id: "800000000000000013", content: "c", message_reference: { message_id: "800000000000000004" } }));
    await settle();
    const ref = "700000000000000001:800000000000000003";
    expect((await t.chat.listReplies(ref)).map((m) => m.ref)).toEqual(["700000000000000001:800000000000000011", "700000000000000001:800000000000000012"]);
    expect((await t.chat.listReplies(ref, "2026-08-06T07:07:00.000Z")).map((m) => m.id)).toEqual(["800000000000000012"]);
    expect(await t.chat.listReplies("7:7")).toEqual([]);
    await t.chat.stop();
  });

  it("notify: mit notifyChannelId (nur bei angemeldetem Empfänger), sonst nichts", async () => {
    const off = make();
    off.chat.onMessage(undefined);
    await off.chat.notify({ title: "t", body: "b", level: "info" });
    expect(off.api.calls).toEqual([]);
    const on = make({}, { notifyChannelId: "123456789012345678" });
    await on.chat.notify({ title: "Titel", body: "Text", level: "action" });
    expect(on.api.calls).toEqual([]); // Chat aus (kein Empfänger): nichts senden
    await on.connect();
    await on.chat.notify({ title: "Titel", body: "Text", url: "https://q.example/tasks/1", level: "action" });
    expect(on.api.calls.at(-1)).toMatchObject({ method: "POST", path: "/channels/123456789012345678/messages", body: { content: "Titel\nText\nhttps://q.example/tasks/1" } });
    await on.chat.stop();
    const unset = make();
    await unset.connect();
    await unset.chat.notify({ title: "t", body: "b", level: "info" });
    expect(unset.api.calls.filter((c) => c.method === "POST")).toEqual([]);
    await unset.chat.stop();
  });
});

describe("MESSAGE_CREATE", () => {
  it("Erwähnung des Bots am Anfang wird zu @quine; Absender, Kanal, Verweise und Zeit", async () => {
    const t = make();
    const s = await t.connect();
    s.serverSend(msg());
    await settle();
    expect(t.events).toEqual([
      {
        service: "discord",
        id: "800000000000000010",
        channel: "700000000000000001",
        direct: false,
        sender: { id: "500000000000000042", name: "Bob", bot: false },
        text: "@quine Baue X",
        ref: "700000000000000001:800000000000000010",
        at: "2026-08-06T07:06:40.000Z",
      },
    ]);
    s.serverSend(msg({ id: "800000000000000011", content: "<@!900000000000000001> Y" }));
    s.serverSend(msg({ id: "800000000000000012", content: "Hallo <@900000000000000001>" }));
    await settle();
    expect(t.events.map((e) => e.text)).toEqual(["@quine Baue X", "@quine Y", "Hallo <@900000000000000001>"]);
    await t.chat.stop();
  });

  it("Bots und eigene Nachrichten sind bot=true, Webhooks, leerer Text und fremde Formen werden verworfen", async () => {
    const t = make();
    const s = await t.connect();
    s.serverSend(msg({ id: "1", author: { id: "55", username: "b", bot: true } }));
    s.serverSend(msg({ id: "2", author: { id: BOT, username: "quine" } }));
    s.serverSend(msg({ id: "3", webhook_id: "77" }));
    s.serverSend(msg({ id: "4", content: "" }));
    s.serverSend(msg({ id: "5", author: undefined }));
    s.serverSend(dispatch("MESSAGE_CREATE", "kein objekt" as unknown as Record<string, unknown>, 99));
    s.serverSend(dispatch("TYPING_START", {}, 100));
    await settle();
    expect(t.events.map((e) => [e.id, e.sender.bot])).toEqual([["1", true], ["2", true]]);
    await t.chat.stop();
  });

  it("Direktnachricht (ohne guild_id) und Antwort im Thread (message_reference)", async () => {
    const t = make();
    const s = await t.connect();
    s.serverSend(msg({ id: "21", guild_id: undefined, content: "freigeben" }));
    s.serverSend(msg({ id: "22", content: "freigeben", message_reference: { message_id: "800000000000000003", channel_id: "700000000000000009" } }));
    s.serverSend(msg({ id: "23", content: "x", message_reference: { message_id: "800000000000000003" } }));
    await settle();
    expect(t.events[0]).toMatchObject({ direct: true });
    expect(t.events[1]).toMatchObject({ direct: false, replyTo: "700000000000000009:800000000000000003" });
    expect(t.events[2]).toMatchObject({ replyTo: "700000000000000001:800000000000000003" });
    await t.chat.stop();
  });
});

describe("INTERACTION_CREATE", () => {
  it("Button → Ereignis mit button; die Interaktion wird mit Typ 6 beantwortet", async () => {
    const t = make();
    const s = await t.connect();
    s.serverSend(dispatch("INTERACTION_CREATE", interaction(), 50));
    s.serverSend(dispatch("INTERACTION_CREATE", interaction({ id: "400000000000000002", data: { custom_id: "qn:reject" }, member: undefined, user: { id: "500000000000000043", username: "carol" }, guild_id: undefined }), 51));
    await settle();
    expect(t.events[0]).toEqual({
      service: "discord",
      id: "400000000000000001",
      channel: "700000000000000001",
      direct: false,
      sender: { id: "500000000000000042", name: "bobby", bot: false },
      text: "",
      ref: "700000000000000001:800000000000000020",
      button: "approve",
    });
    expect(t.events[1]).toMatchObject({ button: "reject", direct: true, sender: { id: "500000000000000043" } });
    const acks = t.api.calls.filter((c) => c.path.startsWith("/interactions/"));
    expect(acks.map((c) => c.body)).toEqual([{ type: 6 }, { type: 6 }]);
    expect(acks[0]?.path).toBe(`/interactions/400000000000000001/${interaction()["token"] as string}/callback`);
    await t.chat.stop();
  });

  it("fremde Buttons, andere Typen und unvollständige Interaktionen werden ignoriert und nicht beantwortet", async () => {
    const t = make();
    const s = await t.connect();
    for (const over of [{ data: { custom_id: "qn:merge" } }, { data: { custom_id: "andere:approve" } }, { type: 2 }, { message: undefined }, { member: undefined, user: undefined }]) s.serverSend(dispatch("INTERACTION_CREATE", interaction(over), 60));
    await settle();
    expect(t.events).toEqual([]);
    expect(t.api.calls.filter((c) => c.path.startsWith("/interactions/"))).toEqual([]);
    await t.chat.stop();
  });

  it("Fehler bei der Antwort auf die Interaktion bricht die Verarbeitung nicht ab", async () => {
    const t = make({ [`POST /interactions/400000000000000001/${interaction()["token"] as string}/callback`]: [json({ message: "Unknown interaction" }, 404)] });
    const s = await t.connect();
    s.serverSend(dispatch("INTERACTION_CREATE", interaction(), 50));
    await settle();
    expect(t.events).toHaveLength(1);
    expect(t.log.lines.some((l) => l.startsWith("warn") && l.includes("404"))).toBe(true);
    await t.chat.stop();
  });
});

describe("Fehler des Servers (retry-safe-event-handling)", () => {
  it("scheitert die Verarbeitung, kommt dasselbe Ereignis (gleiche Kennung) erneut, ohne das nächste zu überholen", async () => {
    const t = make();
    const seen: string[] = [];
    let fails = 2;
    const s = await t.connect(async (e) => {
      seen.push(e.id);
      if (e.id === "1" && fails-- > 0) throw new Error("Speicher voll");
    });
    s.serverSend(msg({ id: "1" }));
    s.serverSend(msg({ id: "2" }));
    await settle();
    expect(seen).toEqual(["1", "1", "1", "2"]);
    const warns = t.log.lines.filter((l) => l.startsWith("warn"));
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain("Speicher voll");
    await t.chat.stop();
  });

  it("übersprungen wird erst nach MAX_ATTEMPTS Versuchen und SKIP_AFTER_MS; danach geht es weiter", async () => {
    let clock = 0;
    const t = make({}, {}, { now: () => clock, sleep: async () => void (clock += 60_000) });
    const seen: string[] = [];
    const s = await t.connect(async (e) => {
      seen.push(e.id);
      if (e.id === "1") throw new Error("kaputt");
    });
    s.serverSend(msg({ id: "1" }));
    s.serverSend(msg({ id: "2" }));
    await settle();
    // Jeder Versuch kostet eine Minute: erst der Versuch nach einer Stunde (und mehr als MAX_ATTEMPTS) überspringt.
    expect(seen.filter((id) => id === "1")).toHaveLength(SKIP_AFTER_MS / 60_000 + 1);
    expect(seen.filter((id) => id === "1").length).toBeGreaterThan(MAX_ATTEMPTS);
    expect(seen.at(-1)).toBe("2");
    const errors = t.log.lines.filter((l) => l.startsWith("error"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("übersprungen");
    await t.chat.stop();
  });

  it("schnelle Fehlschläge überspringen nichts vor Ablauf der Stunde, auch nicht nach MAX_ATTEMPTS", async () => {
    let clock = 0;
    const t = make({}, {}, { now: () => clock, sleep: async () => void (clock += 1000) });
    let calls = 0;
    const s = await t.connect(async () => {
      if (++calls < MAX_ATTEMPTS + 5) throw new Error("kurz aus");
    });
    s.serverSend(msg({ id: "1" }));
    await settle();
    expect(calls).toBe(MAX_ATTEMPTS + 5);
    expect(t.log.lines.some((l) => l.startsWith("error"))).toBe(false);
    await t.chat.stop();
  });

  it("onMessage(undefined) beendet die Wiederholung und verwirft die Warteschlange", async () => {
    const wait = manualClock();
    const t = make({}, {}, { sleep: wait.fn });
    let calls = 0;
    const s = await t.connect(async () => {
      calls++;
      throw new Error("immer");
    });
    s.serverSend(msg({ id: "1" }));
    await settle();
    expect(calls).toBe(1);
    t.chat.onMessage(undefined);
    await settle();
    expect(wait.pending).toHaveLength(0);
    expect(calls).toBe(1);
    expect(s.closedWith).toBe(1000);
  });

  it("volle Warteschlange: ältestes Ereignis fällt mit einer Fehlermeldung heraus", async () => {
    const wait = manualClock();
    const t = make({}, {}, { sleep: wait.fn });
    const s = await t.connect(async () => {
      throw new Error("blockiert");
    });
    for (let i = 0; i < MAX_QUEUE + 1; i++) s.serverSend(msg({ id: String(1000 + i) }));
    await settle();
    expect(t.log.lines.filter((l) => l.startsWith("error") && l.includes("Warteschlange voll"))).toHaveLength(1);
    await t.chat.stop();
  });
});

describe("Standard aus", () => {
  it("ohne onMessage: keine Verbindung, keine Anfrage, nichts gesendet; start() ändert daran nichts", async () => {
    const t = make({}, { notifyChannelId: "5" });
    await t.chat.start(async () => undefined);
    await settle();
    await t.chat.notify({ title: "t", body: "b", level: "info" });
    expect(t.api.calls).toEqual([]);
    expect(t.sockets).toEqual([]);
    expect(t.chat.running).toBe(false);
  });

  it("onMessage verbindet, stop() trennt und meldet den Empfänger ab", async () => {
    const t = make();
    const s = await t.connect();
    expect(t.chat.running).toBe(true);
    await t.chat.stop();
    expect(t.chat.running).toBe(false);
    expect(s.closedWith).toBe(1000);
    s.serverSend(msg({ id: "9" }));
    await settle();
    expect(t.events).toEqual([]);
  });

  it("fehlendes Secret: eine Fehlermeldung ohne Token, keine Verbindung", async () => {
    const api = fakeApi();
    const log = silentLog();
    const sleep = manualClock();
    const chat = new DiscordChat({ client: new DiscordClient({ secrets: async () => undefined, fetch: api.fetch }), log, gateway: { sleep: sleep.fn, timer: manualClock().fn } });
    chat.onMessage(async () => undefined);
    await settle();
    expect(log.lines.filter((l) => l.startsWith("error"))).toHaveLength(1);
    expect(log.lines[0]).toContain("DISCORD_BOT_TOKEN");
    expect(api.calls).toEqual([]);
    await chat.stop();
  });
});

describe("Laden über den Plugin-Host", () => {
  const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
  const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

  it("Konfiguration: Standardwerte, Grenzen, Unbekanntes wird abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ maxBackoffSeconds: 60, notifyChannelId: "" });
    expect(v.validate(manifest, { maxBackoffSeconds: 5, notifyChannelId: "123456789012345678" })).toMatchObject({ maxBackoffSeconds: 5, notifyChannelId: "123456789012345678" });
    for (const bad of [{ maxBackoffSeconds: 0 }, { maxBackoffSeconds: 601 }, { notifyChannelId: "abc" }, { notifyChannelId: "-1" }, { token: "x" }]) expect(() => v.validate(manifest, bad)).toThrow(ConfigError);
    expect(parseSettings({ maxBackoffSeconds: 5, notifyChannelId: "1", x: 1 })).toEqual({ maxBackoffSeconds: 5, notifyChannelId: "1" });
  });

  it("Rechte: nur Discord-Hosts und DISCORD_BOT_TOKEN, Erweiterungspunkt trigger", () => {
    expect(manifest.extensionPoint).toBe("trigger");
    expect(manifest.permissions.secrets).toEqual(["DISCORD_BOT_TOKEN"]);
    const granted = { network: manifest.permissions.network ?? [], spawn: [], secrets: [], filesystem: "none" as const };
    for (const host of ["discord.com", "gateway.discord.gg", "gateway-us-east1-b.discord.gg"]) expect(isHostAllowed(granted, host)).toBe(true);
    for (const host of ["example.org", "evil-discord.com", "discord.gg"]) expect(isHostAllowed(granted, host)).toBe(false);
  });

  it("liefert Dienst discord mit den Methoden der Gesprächs-Erweiterung; ohne Empfänger keine Verbindung (gebautes Plugin nötig: pnpm build)", async () => {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource({}), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-chat-discord");
    if (!ours) throw new Error("Plugin nicht gefunden");
    const loaded = await host.load(ours, { maxBackoffSeconds: 10 });
    const instance = loaded.instance as unknown as DiscordChat;
    expect(instance).toMatchObject({ id: "chat-discord", service: "discord" });
    for (const name of ["capabilities", "reply", "listReplies", "onMessage", "start", "stop", "notify"] as const) expect(typeof instance[name]).toBe("function");
    expect(instance.running).toBe(false);
    expect(instance.settings.maxBackoffSeconds).toBe(10);
  });
});
