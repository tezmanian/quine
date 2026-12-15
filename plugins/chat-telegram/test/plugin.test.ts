import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, isHostAllowed, parseManifest } from "@quine/core";
import type { Logger, PluginContext } from "@quine/plugin-sdk";
import factory, {
  CALLBACK_PREFIX,
  MAX_ATTEMPTS,
  MAX_RECENT,
  SKIP_AFTER_MS,
  TelegramChat,
  parseSettings,
  type InboundEvent,
} from "../src/index.js";
import { TelegramClient, TelegramError } from "../src/client.js";
import { fakeApi, json, msg, noSleep, ok, silentLog, token, update } from "./helpers.js";

const me = ok({ id: 999, is_bot: true, username: "QuineBot" });

function make(queue: Parameters<typeof fakeApi>[0] = {}, settings = {}, now?: () => number) {
  const api = fakeApi({ getMe: [me], ...queue });
  const log = silentLog();
  const sleep = noSleep();
  const chat = new TelegramChat({ client: new TelegramClient({ secrets: async () => token(), fetch: api.fetch }), log, sleep, settings, ...(now ? { now } : {}) });
  const events: InboundEvent[] = [];
  const handler = vi.fn(async (e: InboundEvent) => void events.push(e));
  return { api, chat, log, sleep, events, handler };
}

describe("Manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("../quine-plugin.json", import.meta.url), "utf8"));

  it("Erweiterungspunkt trigger, nur api.telegram.org und das Secret TELEGRAM_BOT_TOKEN, Konfiguration ohne Secrets", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-chat-telegram", extensionPoint: "trigger", permissions: { network: ["api.telegram.org"], secrets: ["TELEGRAM_BOT_TOKEN"] } });
    expect(Object.keys(manifest.configSchema.properties)).toEqual(["pollTimeoutSeconds", "maxBackoffSeconds", "notifyChatId"]);
    expect(JSON.stringify(manifest)).not.toMatch(/\d{6,}:[A-Za-z0-9_-]{20,}/);
  });

  it("Fabrik: liest das Token nicht beim Laden; Konfiguration wird übernommen", () => {
    const secrets = vi.fn(async () => token());
    const ctx = { config: { pollTimeoutSeconds: 10, maxBackoffSeconds: 5, notifyChatId: "-1" }, secrets, log: silentLog(), events: { emit: () => undefined } } as unknown as PluginContext;
    const plugin = factory(ctx) as TelegramChat;
    expect(secrets).not.toHaveBeenCalled();
    expect(plugin.service).toBe("telegram");
    expect(plugin.settings).toEqual({ pollTimeoutSeconds: 10, maxBackoffSeconds: 5, notifyChatId: "-1" });
    expect(plugin.running).toBe(false); // ohne Empfänger wird nichts abgefragt
    expect(parseSettings({ pollTimeoutSeconds: "x" })).toEqual({});
  });
});

describe("Abfrage (getUpdates)", () => {
  it("übersetzt Nachrichten: Gruppe, Antwort-auf, Absender getrennt vom Chat, @botname → @quine", async () => {
    // eine einzelne Abfrage ohne Schleife
    const lone = make({ getUpdates: [ok([update(5, msg({ text: "@QuineBot Baue X", reply_to_message: { message_id: 3 } }))])] });
    lone.chat["handler"] = lone.handler;
    await lone.chat.pollOnce();
    expect(lone.events).toEqual([
      { service: "telegram", id: "5", channel: "-1001", direct: false, sender: { id: "42", name: "Bob B", bot: false }, text: "@quine Baue X", ref: "-1001:10", replyTo: "-1001:3", at: "2026-08-06T07:06:40.000Z" },
    ]);
  });

  it("Direktnachricht, Bots (auch der eigene) und Callback-Buttons", async () => {
    const t = make({
      getUpdates: [
        ok([
          update(1, msg({ chat: { id: 42, type: "private" }, text: "ABCD-EFGH" })),
          update(2, msg({ from: { id: 7, is_bot: true, first_name: "Robo" } })),
          update(3, msg({ from: { id: 999, first_name: "Quine" } })),
          { update_id: 4, callback_query: { id: "cb", from: { id: 42, first_name: "Bob" }, data: `${CALLBACK_PREFIX}approve`, message: msg({ message_id: 77 }) } },
        ]),
      ],
    });
    t.chat["handler"] = t.handler;
    expect((await t.chat.pollOnce()).processed).toBe(4);
    expect(t.events.map((e) => [e.id, e.direct, e.sender.bot, e.button])).toEqual([["1", true, false, undefined], ["2", false, true, undefined], ["3", false, true, undefined], ["4", false, false, "approve"]]);
    expect(t.events[3]).toMatchObject({ ref: "-1001:77", text: "", channel: "-1001" });
    expect(t.api.calls.map((c) => c.method)).toEqual(["getMe", "getUpdates", "answerCallbackQuery"]);
  });

  it("ignoriert, was der Server nie sehen soll: Kanalbeiträge, anonyme Admins, Text fehlt, fremde Button-Daten, andere Update-Arten", async () => {
    const t = make({
      getUpdates: [
        ok([
          update(1, msg({ chat: { id: -5, type: "channel" } })),
          update(2, msg({ sender_chat: { id: -9, type: "supergroup" } })),
          update(3, msg({ from: undefined })),
          update(4, msg({ text: undefined })),
          { update_id: 5, callback_query: { id: "cb", from: { id: 1 }, data: "evil:approve", message: msg() } },
          { update_id: 6, callback_query: { id: "cb", from: { id: 1 }, data: "qn:merge", message: msg() } },
          { update_id: 7, edited_message: msg() },
        ]),
      ],
    });
    t.chat["handler"] = t.handler;
    expect((await t.chat.pollOnce()).processed).toBe(0);
    expect(t.handler).not.toHaveBeenCalled();
    // trotzdem bestätigt (nächster Offset 8)
    await t.chat.pollOnce();
    expect(t.api.calls.filter((c) => c.method === "getUpdates").at(-1)?.body["offset"]).toBe(8);
  });

  it("Offset: erst nach erfolgreicher Verarbeitung; ein scheiterndes Update wird erst nach MAX_ATTEMPTS Versuchen und SKIP_AFTER_MS übersprungen", async () => {
    let clock = 1_000_000;
    const t = make({ getUpdates: [ok([update(10, msg()), update(11, msg({ message_id: 11 }))])] }, {}, () => clock);
    const failing = vi.fn(async (e: InboundEvent) => {
      if (e.id === "10") throw new Error("kaputt");
      t.events.push(e);
    });
    t.chat["handler"] = failing;
    // viele schnelle Fehlversuche (wie bei einem kurzen Ausfall): nie übersprungen, Offset bleibt
    for (let i = 1; i <= MAX_ATTEMPTS + 5; i++) {
      clock += 1_000;
      await expect(t.chat.pollOnce()).rejects.toThrow("kaputt");
      expect(t.api.calls.filter((c) => c.method === "getUpdates").at(-1)?.body).not.toHaveProperty("offset");
    }
    expect(t.events).toEqual([]);
    // lange Zeit, aber erst nach der Frist: übersprungen, das nächste Update läuft
    clock += SKIP_AFTER_MS;
    await t.chat.pollOnce();
    expect(t.events.map((e) => e.id)).toEqual(["11"]);
    expect(t.log.lines.some((l) => l.startsWith("error") && l.includes("übersprungen"))).toBe(true);
    await t.chat.pollOnce();
    expect(t.api.calls.filter((c) => c.method === "getUpdates").at(-1)?.body["offset"]).toBe(12);
  });

  it("ein Update, das lange, aber seltener als MAX_ATTEMPTS scheitert, wird nicht übersprungen", async () => {
    let clock = 0;
    const t = make({ getUpdates: [ok([update(20, msg())])] }, {}, () => clock);
    t.chat["handler"] = vi.fn(async () => {
      throw new Error("kaputt");
    });
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      clock += SKIP_AFTER_MS;
      await expect(t.chat.pollOnce()).rejects.toThrow("kaputt");
    }
    expect(t.api.calls.filter((c) => c.method === "getUpdates").every((c) => !("offset" in c.body))).toBe(true);
  });

  it("nach einem Erfolg beginnt die Frist für ein später scheiterndes Update neu", async () => {
    let clock = 0;
    let fail = true;
    const t = make({ getUpdates: [ok([update(30, msg())])] }, {}, () => clock);
    t.chat["handler"] = vi.fn(async (e: InboundEvent) => {
      if (fail) throw new Error("kaputt");
      t.events.push(e);
    });
    await expect(t.chat.pollOnce()).rejects.toThrow("kaputt");
    fail = false;
    clock += 1_000;
    await t.chat.pollOnce();
    expect(t.events.map((e) => e.id)).toEqual(["30"]);
    expect(t.chat["attempts"].size).toBe(0);
  });

  it("ein Update vor dem Offset (doppelte Lieferung) wird nicht noch einmal verarbeitet", async () => {
    const t = make({ getUpdates: [ok([update(5, msg())]), ok([update(5, msg()), update(6, msg({ message_id: 12 }))])] });
    t.chat["handler"] = t.handler;
    await t.chat.pollOnce();
    await t.chat.pollOnce();
    expect(t.events.map((e) => e.id)).toEqual(["5", "6"]);
  });

  it("wurde der Empfänger abgemeldet, bestätigt die Abfrage nichts mehr", async () => {
    const t = make({ getUpdates: [ok([update(5, msg())])] });
    await t.chat.pollOnce(); // kein Empfänger
    await t.chat.pollOnce();
    expect(t.api.calls.filter((c) => c.method === "getUpdates").every((c) => !("offset" in c.body))).toBe(true);
  });
});

describe("Schleife und Wartezeiten", () => {
  /** Lässt die Schleife laufen, bis `until` wahr ist, und stoppt sie dann */
  async function runUntil(t: ReturnType<typeof make>, until: () => boolean): Promise<void> {
    t.chat.onMessage(async (e) => void t.events.push(e));
    await vi.waitFor(() => expect(until()).toBe(true));
    await t.chat.stop();
  }

  it("Fehler: Pause verdoppelt sich ab einer Sekunde bis maxBackoffSeconds, nach Erfolg wieder von vorn; Meldungen ohne Token", async () => {
    const t = make({ getUpdates: [new Error("netz weg"), new Error("netz weg"), new Error("netz weg"), new Error("netz weg"), ok([update(1, msg())]), ok([])] }, { maxBackoffSeconds: 3 });
    await runUntil(t, () => t.events.length === 1);
    expect(t.sleep.mock.calls.slice(0, 4).map((c) => c[0])).toEqual([1000, 2000, 3000, 3000]);
    expect(t.log.lines.join("\n")).not.toContain(token());
    expect(t.log.lines.some((l) => l.startsWith("warn") && l.includes("nicht erreichbar"))).toBe(true);
  });

  it("429: es gilt retry_after von Telegram (höchstens maxBackoffSeconds)", async () => {
    const t = make({ getUpdates: [json({ ok: false, error_code: 429, description: "x", parameters: { retry_after: 7 } }, 429), ok([update(1, msg())]), ok([])] });
    await runUntil(t, () => t.events.length === 1);
    expect(t.sleep.mock.calls[0]?.[0]).toBe(7000);
    expect(t.chat.backoffMs(new TelegramError("x", { status: 429, retryAfter: 600 }))).toBe(60_000);
  });

  it("ungültiges Token: eine Fehlermeldung (kein Dauerlärm), lange Pause", async () => {
    const t = make({ getMe: [json({ ok: false, error_code: 401, description: "Unauthorized" }, 401)] });
    t.chat.onMessage(t.handler);
    await vi.waitFor(() => expect(t.sleep.mock.calls.length).toBeGreaterThanOrEqual(3));
    await t.chat.stop();
    expect(t.sleep.mock.calls[0]?.[0]).toBe(60_000);
    expect(t.log.lines.filter((l) => l.startsWith("error"))).toHaveLength(1);
    expect(t.handler).not.toHaveBeenCalled();
  });

  it("ohne Empfänger wird nichts abgefragt; Abmelden stoppt die Schleife", async () => {
    const t = make({ getUpdates: [ok([])] });
    await t.chat.start(async () => undefined);
    expect(t.chat.running).toBe(false);
    expect(t.api.calls).toEqual([]);
    t.chat.onMessage(t.handler);
    expect(t.chat.running).toBe(true);
    await vi.waitFor(() => expect(t.api.calls.some((c) => c.method === "getUpdates")).toBe(true));
    t.chat.onMessage(undefined);
    await vi.waitFor(() => expect(t.chat.running).toBe(false));
  });
});

describe("Gesprächs-Erweiterung", () => {
  it("capabilities: Threads und Buttons, kein Bearbeiten, keine Dateien", () => {
    expect(make().chat.capabilities()).toEqual({ threads: true, buttons: true, edit: false, files: false });
  });

  it("reply: antwortet auf die Nachricht, liefert den Verweis der gesendeten; Buttons nur freigeben/ablehnen", async () => {
    const t = make({ sendMessage: [ok({ message_id: 55, chat: { id: -1001, type: "supergroup" } })] });
    const r = await t.chat.reply("-1001:10", "Plan wartet", { buttons: [{ id: "approve", label: "Freigeben" }, { id: "reject", label: "Ablehnen" }, { id: "merge", label: "Mergen" }] });
    expect(r).toEqual({ ref: "-1001:55" });
    const body = t.api.calls[0]?.body;
    expect(body).toMatchObject({ chat_id: "-1001", reply_to_message_id: 10, text: "Plan wartet" });
    expect(JSON.stringify(body?.["reply_markup"])).toBe(JSON.stringify({ inline_keyboard: [[{ text: "Freigeben", callback_data: "qn:approve" }, { text: "Ablehnen", callback_data: "qn:reject" }]] }));
    await expect(t.chat.reply("kein verweis", "x")).rejects.toThrow("Ungültiger Verweis");
    await expect(t.chat.reply("-1001:10:5", "x")).rejects.toThrow("Ungültiger Verweis");
  });

  it("listReplies: nur, was das Polling gesehen hat, gefiltert nach Thread und Zeit; begrenzt", async () => {
    const t = make({ getUpdates: [ok([update(1, msg({ message_id: 11, date: 1_786_000_000, reply_to_message: { message_id: 3 } })), update(2, msg({ message_id: 12, date: 1_786_000_100, reply_to_message: { message_id: 3 } })), update(3, msg({ message_id: 13, reply_to_message: { message_id: 4 } }))])] });
    t.chat["handler"] = t.handler;
    await t.chat.pollOnce();
    expect((await t.chat.listReplies("-1001:3")).map((m) => m.ref)).toEqual(["-1001:11", "-1001:12"]);
    expect((await t.chat.listReplies("-1001:3", "2026-08-06T07:06:41.000Z")).map((m) => m.ref)).toEqual(["-1001:12"]);
    expect(await t.chat.listReplies("-1001:99")).toEqual([]);
    expect(MAX_RECENT).toBeGreaterThan(0);
  });

  it("notify (Notifier): nur mit notifyChatId, sonst nichts", async () => {
    const off = make();
    await off.chat.notify({ title: "t", body: "b", level: "info" });
    expect(off.api.calls).toEqual([]);
    const on = make({}, { notifyChatId: "-77" });
    await on.chat.notify({ title: "Titel", body: "Text", url: "https://q.example/tasks/1", level: "action" });
    expect(on.api.calls[0]).toMatchObject({ method: "sendMessage", body: { chat_id: "-77", text: "Titel\nText\nhttps://q.example/tasks/1" } });
  });

  it("stop (TriggerSource) meldet den Empfänger ab", async () => {
    const t = make({ getUpdates: [ok([])] });
    t.chat.onMessage(t.handler);
    await t.chat.stop();
    expect(t.chat.running).toBe(false);
  });
});

describe("Laden über den Plugin-Host", () => {
  const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
  const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

  it("Konfiguration: Standardwerte, Grenzen, Unbekanntes wird abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ pollTimeoutSeconds: 25, maxBackoffSeconds: 60, notifyChatId: "" });
    expect(v.validate(manifest, { pollTimeoutSeconds: 50, notifyChatId: "-1001" })).toMatchObject({ pollTimeoutSeconds: 50, notifyChatId: "-1001" });
    for (const bad of [{ pollTimeoutSeconds: 0 }, { pollTimeoutSeconds: 51 }, { maxBackoffSeconds: 601 }, { notifyChatId: "abc" }, { token: "x" }]) expect(() => v.validate(manifest, bad)).toThrow(ConfigError);
  });

  it("liefert Dienst telegram mit den Methoden der Gesprächs-Erweiterung; Rechte nur api.telegram.org; ohne Empfänger keine Abfrage (gebautes Plugin nötig: pnpm build)", async () => {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource({}), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-chat-telegram");
    if (!ours) throw new Error("Plugin nicht gefunden");
    const loaded = await host.load(ours, { pollTimeoutSeconds: 10 });
    const instance = loaded.instance as unknown as TelegramChat;
    expect(instance).toMatchObject({ id: "chat-telegram", service: "telegram" });
    for (const name of ["capabilities", "reply", "listReplies", "onMessage", "start", "stop", "notify"] as const) expect(typeof instance[name]).toBe("function");
    expect(instance.running).toBe(false);
    expect(instance.settings.pollTimeoutSeconds).toBe(10);
    const granted = host.permissionsOf("@quine/plugin-chat-telegram");
    if (!granted) throw new Error("keine Rechte");
    expect(isHostAllowed(granted, "api.telegram.org")).toBe(true);
    expect(isHostAllowed(granted, "example.org")).toBe(false);
  });
});
