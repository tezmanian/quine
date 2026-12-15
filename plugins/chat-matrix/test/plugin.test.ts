import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, ConfigValidator, PluginHost, envSecretSource, isHostAllowed, parseManifest } from "@quine/core";
import type { Logger, PluginContext } from "@quine/plugin-sdk";
import factory, { MAX_ATTEMPTS, MAX_RECENT, MatrixChat, SKIP_AFTER_MS, parseSettings, type InboundEvent } from "../src/index.js";
import { MatrixClient, MatrixError } from "../src/client.js";
import { HOME, ROOM, fakeApi, json, message, noSleep, silentLog, syncOf, token } from "./helpers.js";

function make(queue: Parameters<typeof fakeApi>[0] = {}, settings = {}, now?: () => number) {
  const api = fakeApi(queue);
  const log = silentLog();
  const sleep = noSleep();
  const client = new MatrixClient({ secrets: async () => token(), homeserverUrl: HOME, fetch: api.fetch, txnId: () => "t1" });
  const chat = new MatrixChat({ client, log, sleep, settings, ...(now ? { now } : {}) });
  const events: InboundEvent[] = [];
  const handler = vi.fn(async (e: InboundEvent) => void events.push(e));
  return { api, chat, log, sleep, events, handler };
}

/** Eine Abfrage mit schon erfolgter erster Synchronisation (ohne Verlauf) */
async function ready(t: ReturnType<typeof make>): Promise<void> {
  t.chat["handler"] = t.handler;
  await t.chat.pollOnce(); // erste Synchronisation
}

describe("Manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("../quine-plugin.json", import.meta.url), "utf8"));

  it("Erweiterungspunkt trigger, Netzfreigabe über homeserverUrl (network leer), nur das Secret MATRIX_ACCESS_TOKEN, Konfiguration ohne Secrets", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-chat-matrix", extensionPoint: "trigger", permissions: { network: [], secrets: ["MATRIX_ACCESS_TOKEN"] } });
    expect(Object.keys(manifest.configSchema.properties)).toEqual(["homeserverUrl", "syncTimeoutSeconds", "maxBackoffSeconds", "botUserId", "notifyRoomId"]);
    expect(JSON.stringify(manifest)).not.toMatch(/syt_[A-Za-z0-9_]{10,}/);
  });

  it("Fabrik: liest das Token nicht beim Laden; Konfiguration wird übernommen", () => {
    const secrets = vi.fn(async () => token());
    const config = { homeserverUrl: HOME, syncTimeoutSeconds: 10, maxBackoffSeconds: 5, botUserId: "@q:example.org", notifyRoomId: "!n:example.org" };
    const ctx = { config, secrets, log: silentLog(), events: { emit: () => undefined } } as unknown as PluginContext;
    const plugin = factory(ctx) as MatrixChat;
    expect(secrets).not.toHaveBeenCalled();
    expect(plugin.service).toBe("matrix");
    expect(plugin.settings).toEqual(config);
    expect(plugin.running).toBe(false); // ohne Empfänger wird nichts abgefragt
    expect(parseSettings({ syncTimeoutSeconds: "x" })).toEqual({});
  });
});

describe("Abfrage (/sync)", () => {
  it("die erste Synchronisation liefert nur den Ausgangspunkt: Verlauf löst nichts aus", async () => {
    const t = make({ "GET sync": [json(syncOf("s1", [message("$old1"), message("$old2")])), json(syncOf("s2", [message("$new")]))] });
    await ready(t);
    expect(t.handler).not.toHaveBeenCalled();
    expect(t.chat["since"]).toBe("s1");
    await t.chat.pollOnce();
    expect(t.events.map((e) => e.id)).toEqual(["$new"]);
    const syncs = t.api.calls.filter((c) => c.method === "GET sync");
    expect(syncs[0]?.query.has("since")).toBe(false);
    expect(syncs[1]?.query.get("since")).toBe("s1");
  });

  it("übersetzt Nachrichten: Raum als Kanal, Verweis <raum>|<ereignis>, Antwort-auf, Zeit, @quine", async () => {
    const t = make({ "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$a:example.org", {}, { body: "Quine: Baue X", "m.relates_to": { "m.in_reply_to": { event_id: "$b:example.org" } } })]))] });
    await ready(t);
    await t.chat.pollOnce();
    expect(t.events).toEqual([
      { service: "matrix", id: "$a:example.org", channel: ROOM, direct: false, sender: { id: "@bob:example.org", name: "bob", bot: false }, text: "@quine Baue X", ref: `${ROOM}|$a:example.org`, replyTo: `${ROOM}|$b:example.org`, at: "2026-08-06T07:06:40.000Z" },
    ]);
  });

  it("Erwähnung: Anzeigename und Matrix-ID am Anfang gelten als @quine, mitten im Text nicht; ohne Anzeigename nur die ID", async () => {
    const t = make({ "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$1", {}, { body: "@quine:example.org Baue" }), message("$2", {}, { body: "quine, Baue" }), message("$3", {}, { body: "Bitte Quine: Baue" }), message("$4", {}, { body: "quinesque Baue" })]))] });
    await ready(t);
    await t.chat.pollOnce();
    expect(t.events.map((e) => e.text)).toEqual(["@quine Baue", "@quine Baue", "Bitte Quine: Baue", "quinesque Baue"]);
    const noName = make({ "GET profile": [json({ errcode: "M_NOT_FOUND" }, 404)], "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$1", {}, { body: "quine: x" }), message("$2", {}, { body: "@quine:example.org: y" })]))] });
    await ready(noName);
    await noName.chat.pollOnce();
    expect(noName.events.map((e) => e.text)).toEqual(["quine: x", "@quine y"]);
  });

  it("alte Antwort-Rückfallzeilen und Bearbeitungen: Rückfall wird entfernt, Bearbeitungen werden ignoriert", async () => {
    const reply = { body: "> <@a:b> Plan\n> mehr\n\nfreigeben", "m.relates_to": { "m.in_reply_to": { event_id: "$p" } } };
    const t = make({ "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$1", {}, reply), message("$2", {}, { body: "* neu", "m.new_content": { msgtype: "m.text", body: "neu" }, "m.relates_to": { rel_type: "m.replace", event_id: "$1" } })]))] });
    await ready(t);
    await t.chat.pollOnce();
    expect(t.events.map((e) => [e.id, e.text])).toEqual([["$1", "freigeben"]]);
  });

  it("Thread-Nachrichten verweisen auf die Wurzel des Threads", async () => {
    const t = make({ "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$1", {}, { body: "ja", "m.relates_to": { rel_type: "m.thread", event_id: "$root" } })]))] });
    await ready(t);
    await t.chat.pollOnce();
    expect(t.events[0]?.replyTo).toBe(`${ROOM}|$root`);
  });

  it("Thread-Rückfall (is_falling_back) verweist auf die Wurzel, eine echte Antwort im Thread auf ihr Ziel", async () => {
    const thread = (extra: Record<string, unknown>) => ({ body: "ja", "m.relates_to": { rel_type: "m.thread", event_id: "$root", "m.in_reply_to": { event_id: "$last" }, ...extra } });
    const t = make({ "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$1", {}, thread({ is_falling_back: true })), message("$2", {}, thread({ is_falling_back: false }))]))] });
    await ready(t);
    await t.chat.pollOnce();
    expect(t.events.map((e) => e.replyTo)).toEqual([`${ROOM}|$root`, `${ROOM}|$last`]);
  });

  it("Eigene Nachrichten und m.notice sind Bots; fremde Arten, Räume ohne !, Text fehlt werden ignoriert", async () => {
    const t = make({
      "GET sync": [
        json({ next_batch: "s1" }),
        json(syncOf("s2", [
          message("$1", { sender: "@quine:example.org" }),
          message("$2", {}, { msgtype: "m.notice", body: "automatisch" }),
          message("$3", {}, { msgtype: "m.image", body: "bild.png" }),
          message("$4", {}, { body: "" }),
          message("$5", { type: "m.room.member" }),
          message("$6", { content: "kein objekt" }),
          { event_id: "$7", type: "m.room.message" },
        ])),
      ],
    });
    await ready(t);
    expect((await t.chat.pollOnce()).processed).toBe(2);
    expect(t.events.map((e) => [e.id, e.sender.bot])).toEqual([["$1", true], ["$2", true]]);
  });

  it("Direktchats nur über m.direct: ein Raum mit zwei Mitgliedern bleibt ein Kanal", async () => {
    const dm = "!dm:example.org";
    const listed = "!listed:example.org";
    const t = make({
      "GET sync": [
        json({ next_batch: "s1", rooms: { join: { [dm]: { summary: { "m.joined_member_count": 2 } } } }, account_data: { events: [{ type: "m.direct", content: { "@bob:example.org": [listed] } }] } }),
        json({ next_batch: "s2", rooms: { join: { [dm]: { timeline: { events: [message("$1")] } }, [listed]: { timeline: { events: [message("$2")] } }, [ROOM]: { timeline: { events: [message("$3")] }, summary: { "m.joined_member_count": 5 } } } } }),
      ],
    });
    await ready(t);
    await t.chat.pollOnce();
    expect(t.events.map((e) => [e.channel, e.direct])).toEqual([[dm, false], [listed, true], [ROOM, false]]);
  });

  it("next_batch rückt erst nach Erfolg vor; schon verarbeitete Ereignisse der wiederholten Antwort werden übergangen", async () => {
    const batch = json(syncOf("s2", [message("$1"), message("$2")]));
    const t = make({ "GET sync": [json({ next_batch: "s1" }), batch, batch, batch] });
    let fail = true;
    t.chat["handler"] = vi.fn(async (e: InboundEvent) => {
      if (e.id === "$2" && fail) throw new Error("kaputt");
      t.events.push(e);
    });
    await t.chat.pollOnce();
    await expect(t.chat.pollOnce()).rejects.toThrow("kaputt");
    expect(t.chat["since"]).toBe("s1");
    fail = false;
    await t.chat.pollOnce();
    expect(t.chat["since"]).toBe("s2");
    expect(t.events.map((e) => e.id)).toEqual(["$1", "$2"]); // $1 nur einmal
    expect(t.api.calls.filter((c) => c.method === "GET sync").map((c) => c.query.get("since"))).toEqual([null, "s1", "s1"]);
  });

  it("ein scheiterndes Ereignis wird erst nach MAX_ATTEMPTS Versuchen und SKIP_AFTER_MS übersprungen; die übrigen laufen", async () => {
    let clock = 1_000_000;
    const batch = json(syncOf("s2", [message("$bad"), message("$good")]));
    const t = make({ "GET sync": [json({ next_batch: "s1" }), batch] }, {}, () => clock);
    t.chat["handler"] = vi.fn(async (e: InboundEvent) => {
      if (e.id === "$bad") throw new Error("kaputt");
      t.events.push(e);
    });
    await t.chat.pollOnce();
    for (let i = 1; i <= MAX_ATTEMPTS + 5; i++) {
      clock += 1_000;
      await expect(t.chat.pollOnce()).rejects.toThrow("kaputt");
      expect(t.chat["since"]).toBe("s1");
    }
    clock += SKIP_AFTER_MS;
    await t.chat.pollOnce();
    expect(t.events.map((e) => e.id)).toEqual(["$good"]);
    expect(t.chat["since"]).toBe("s2");
    expect(t.log.lines.some((l) => l.startsWith("error") && l.includes("übersprungen"))).toBe(true);
    expect(t.chat["attempts"].size).toBe(0);
  });

  it("ein Ereignis, das lange, aber seltener als MAX_ATTEMPTS scheitert, wird nicht übersprungen", async () => {
    let clock = 0;
    const t = make({ "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$bad")]))] }, {}, () => clock);
    t.chat["handler"] = vi.fn(async () => {
      throw new Error("kaputt");
    });
    await t.chat.pollOnce();
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      clock += SKIP_AFTER_MS;
      await expect(t.chat.pollOnce()).rejects.toThrow("kaputt");
    }
    expect(t.chat["since"]).toBe("s1");
  });

  it("wurde der Empfänger abgemeldet, rückt next_batch nicht mehr vor", async () => {
    const t = make({ "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$1")]))] });
    await ready(t);
    t.chat["handler"] = async () => {
      t.chat["handler"] = undefined; // meldet sich während der Verarbeitung ab
    };
    await t.chat.pollOnce();
    expect(t.chat["since"]).toBe("s1");
  });

  it("botUserId aus der Konfiguration: kein whoami", async () => {
    const t = make({}, { botUserId: "@q:example.org" });
    await ready(t);
    expect(t.api.calls.some((c) => c.method === "GET whoami")).toBe(false);
  });
});

describe("Schleife und Wartezeiten", () => {
  async function runUntil(t: ReturnType<typeof make>, until: () => boolean): Promise<void> {
    t.chat.onMessage(async (e) => void t.events.push(e));
    await vi.waitFor(() => expect(until()).toBe(true));
    await t.chat.stop();
  }

  it("Fehler: Pause verdoppelt sich ab einer Sekunde bis maxBackoffSeconds; Meldungen ohne Token", async () => {
    const t = make({ "GET sync": [new Error(`netz weg ${token()}`), new Error("netz weg"), new Error("netz weg"), new Error("netz weg"), json({ next_batch: "s1" }), json(syncOf("s2", [message("$1")])), json({ next_batch: "s3" })] }, { maxBackoffSeconds: 3 });
    await runUntil(t, () => t.events.length === 1);
    expect(t.sleep.mock.calls.slice(0, 4).map((c) => c[0])).toEqual([1000, 2000, 3000, 3000]);
    expect(t.log.lines.join("\n")).not.toContain(token());
    expect(t.log.lines.some((l) => l.startsWith("warn") && l.includes("nicht erreichbar"))).toBe(true);
  });

  it("M_LIMIT_EXCEEDED: es gilt retry_after_ms (höchstens maxBackoffSeconds)", async () => {
    const t = make({ "GET sync": [json({ errcode: "M_LIMIT_EXCEEDED", error: "x", retry_after_ms: 7000 }, 429), json({ next_batch: "s1" }), json(syncOf("s2", [message("$1")])), json({ next_batch: "s3" })] });
    await runUntil(t, () => t.events.length === 1);
    expect(t.sleep.mock.calls[0]?.[0]).toBe(7000);
    expect(t.chat.backoffMs(new MatrixError("x", { status: 429, retryAfterMs: 600_000 }))).toBe(60_000);
  });

  it("ungültiges Token: eine Fehlermeldung (kein Dauerlärm), lange Pause", async () => {
    const t = make({ "GET whoami": [json({ errcode: "M_UNKNOWN_TOKEN", error: "Unknown" }, 401)] });
    t.chat.onMessage(t.handler);
    await vi.waitFor(() => expect(t.sleep.mock.calls.length).toBeGreaterThanOrEqual(3));
    await t.chat.stop();
    expect(t.sleep.mock.calls[0]?.[0]).toBe(60_000);
    expect(t.log.lines.filter((l) => l.startsWith("error"))).toHaveLength(1);
    expect(t.handler).not.toHaveBeenCalled();
  });

  it("ohne Empfänger wird nichts abgefragt; Abmelden stoppt die Schleife", async () => {
    const t = make();
    await t.chat.start(async () => undefined);
    expect(t.chat.running).toBe(false);
    expect(t.api.calls).toEqual([]);
    t.chat.onMessage(t.handler);
    expect(t.chat.running).toBe(true);
    await vi.waitFor(() => expect(t.api.calls.some((c) => c.method === "GET sync")).toBe(true));
    t.chat.onMessage(undefined);
    await vi.waitFor(() => expect(t.chat.running).toBe(false));
  });

  it("ohne homeserverUrl fragt das Plugin nichts ab und meldet es einmal", () => {
    const client = new MatrixClient({ secrets: async () => token(), homeserverUrl: "", fetch: fakeApi().fetch });
    const log = silentLog();
    const chat = new MatrixChat({ client, log });
    chat.onMessage(async () => undefined);
    expect(chat.running).toBe(false);
    expect(log.lines.filter((l) => l.includes("homeserverUrl"))).toHaveLength(1);
  });

  it("stop (TriggerSource) meldet den Empfänger ab", async () => {
    const t = make();
    t.chat.onMessage(t.handler);
    await t.chat.stop();
    expect(t.chat.running).toBe(false);
    expect(t.chat["handler"]).toBeUndefined();
  });
});

describe("Gesprächs-Erweiterung", () => {
  it("capabilities: Threads, keine Buttons, kein Bearbeiten, keine Dateien", () => {
    expect(make().chat.capabilities()).toEqual({ threads: true, buttons: false, edit: false, files: false });
  });

  it("reply: antwortet auf das Ereignis, liefert den Verweis der gesendeten; Buttons werden nicht gesendet", async () => {
    const t = make({ "PUT send": [json({ event_id: "$neu:example.org" })] });
    const r = await t.chat.reply(`${ROOM}|$ev:example.org`, "Plan wartet", { buttons: [{ id: "approve", label: "Freigeben" }] });
    expect(r).toEqual({ ref: `${ROOM}|$neu:example.org` });
    expect(t.api.calls[0]?.url).toBe(`${HOME}/_matrix/client/v3/rooms/${encodeURIComponent(ROOM)}/send/m.room.message/t1`);
    expect(t.api.calls[0]?.body).toEqual({ msgtype: "m.text", body: "Plan wartet", "m.relates_to": { "m.in_reply_to": { event_id: "$ev:example.org" } } });
    for (const bad of ["kein verweis", `${ROOM}|`, `${ROOM}|$a|$b`, `|$a`, "!r:x:$a"]) await expect(t.chat.reply(bad, "x")).rejects.toThrow("Ungültiger Verweis");
    expect(t.api.calls).toHaveLength(1);
  });

  it("listReplies: nur, was /sync gesehen hat, gefiltert nach Thread und Zeit; begrenzt", async () => {
    const reply = (to: string) => ({ "m.relates_to": { "m.in_reply_to": { event_id: to } } });
    const t = make({ "GET sync": [json({ next_batch: "s1" }), json(syncOf("s2", [message("$11", { origin_server_ts: 1_786_000_000_000 }, reply("$3")), message("$12", { origin_server_ts: 1_786_000_100_000 }, reply("$3")), message("$13", {}, reply("$4"))]))] });
    await ready(t);
    await t.chat.pollOnce();
    expect((await t.chat.listReplies(`${ROOM}|$3`)).map((m) => m.id)).toEqual(["$11", "$12"]);
    expect((await t.chat.listReplies(`${ROOM}|$3`, "2026-08-06T07:06:41.000Z")).map((m) => m.id)).toEqual(["$12"]);
    expect(await t.chat.listReplies(`${ROOM}|$99`)).toEqual([]);
    expect(MAX_RECENT).toBeGreaterThan(0);
  });

  it("listReplies hält höchstens MAX_RECENT Nachrichten", async () => {
    const t = make();
    for (let i = 0; i < MAX_RECENT + 5; i++) t.chat.translate(ROOM, message(`$m${i}`, {}, { "m.relates_to": { "m.in_reply_to": { event_id: "$r" } } }) as never);
    expect(await t.chat.listReplies(`${ROOM}|$r`)).toHaveLength(MAX_RECENT);
  });

  it("notify (Notifier): nur mit notifyRoomId, sonst nichts", async () => {
    const off = make();
    await off.chat.notify({ title: "t", body: "b", level: "info" });
    expect(off.api.calls).toEqual([]);
    const on = make({}, { notifyRoomId: "!n:example.org" });
    await on.chat.notify({ title: "Titel", body: "Text", url: "https://q.example/tasks/1", level: "action" });
    expect(on.api.calls[0]).toMatchObject({ method: "PUT send", body: { msgtype: "m.text", body: "Titel\nText\nhttps://q.example/tasks/1" } });
    expect(on.api.calls[0]?.url).toContain(encodeURIComponent("!n:example.org"));
  });
});

describe("Laden über den Plugin-Host", () => {
  const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = parseManifest(JSON.parse(readFileSync(join(pluginDir, "quine-plugin.json"), "utf8")));
  const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

  it("Konfiguration: Standardwerte, Grenzen, Unbekanntes und unsichere Adressen werden abgelehnt", () => {
    const v = new ConfigValidator();
    expect(v.validate(manifest, {})).toEqual({ homeserverUrl: "", syncTimeoutSeconds: 30, maxBackoffSeconds: 60, botUserId: "", notifyRoomId: "" });
    expect(v.validate(manifest, { homeserverUrl: "https://matrix.example.org", notifyRoomId: "!a:example.org", botUserId: "@q:example.org" })).toMatchObject({ homeserverUrl: "https://matrix.example.org" });
    expect(v.validate(manifest, { homeserverUrl: "http://localhost:8008" })).toMatchObject({ homeserverUrl: "http://localhost:8008" });
    const bad = [{ syncTimeoutSeconds: 0 }, { syncTimeoutSeconds: 61 }, { maxBackoffSeconds: 601 }, { notifyRoomId: "abc" }, { notifyRoomId: "!a|b" }, { botUserId: "bob" }, { homeserverUrl: "http://matrix.example.org" }, { homeserverUrl: "https://u:p@matrix.example.org" }, { homeserverUrl: "ftp://x" }, { token: "x" }];
    for (const b of bad) expect(() => v.validate(manifest, b)).toThrow(ConfigError);
  });

  it("liefert Dienst matrix mit den Methoden der Gesprächs-Erweiterung; ohne Empfänger keine Abfrage (gebautes Plugin nötig: pnpm build)", async () => {
    const host = new PluginHost({ pluginsDir: resolve(pluginDir, ".."), secrets: envSecretSource({}), logger: () => quiet });
    const { plugins } = await host.discover();
    const ours = plugins.find((p) => p.manifest.name === "@quine/plugin-chat-matrix");
    if (!ours) throw new Error("Plugin nicht gefunden");
    const loaded = await host.load(ours, { homeserverUrl: HOME, syncTimeoutSeconds: 10 });
    const instance = loaded.instance as unknown as MatrixChat;
    expect(instance).toMatchObject({ id: "chat-matrix", service: "matrix" });
    for (const name of ["capabilities", "reply", "listReplies", "onMessage", "start", "stop", "notify"] as const) expect(typeof instance[name]).toBe("function");
    expect(instance.running).toBe(false);
    expect(instance.settings.syncTimeoutSeconds).toBe(10);
    const granted = host.permissionsOf("@quine/plugin-chat-matrix");
    if (!granted) throw new Error("keine Rechte");
    expect(granted.network).toEqual([]);
    expect(granted.secrets).toEqual(["MATRIX_ACCESS_TOKEN"]);
  });
});
