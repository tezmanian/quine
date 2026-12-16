import { describe, expect, it } from "vitest";
import { DiscordError } from "../src/client.js";
import { FATAL_PAUSE_MS, Gateway, INTENTS, allowedGatewayUrl } from "../src/gateway.js";
import { dispatch, fakeSockets, manualClock, ready, settle, silentLog, token } from "./helpers.js";

function make(over: { maxBackoffSeconds?: number; gatewayUrl?: () => Promise<string> } = {}) {
  const { factory, sockets } = fakeSockets();
  const log = silentLog();
  const sleep = manualClock();
  const timer = manualClock();
  const dispatched: [string, unknown][] = [];
  let urls = 0;
  const gateway = new Gateway({
    token: async () => token(),
    gatewayUrl: over.gatewayUrl ?? (async () => (urls++, "wss://gateway.discord.gg")),
    onDispatch: (type, data) => void dispatched.push([type, data]),
    log,
    maxBackoffSeconds: over.maxBackoffSeconds ?? 60,
    createSocket: factory,
    sleep: sleep.fn,
    timer: timer.fn,
    random: () => 0.5,
  });
  return { gateway, sockets, log, sleep, timer, dispatched, urlCalls: () => urls };
}

const start = async (t: ReturnType<typeof make>) => {
  t.gateway.start();
  await settle();
  return t.sockets[0]!;
};

describe("Verbindung", () => {
  it("Hello → erster Heartbeat mit Jitter → Identify mit Intents; Token nur im Identify", async () => {
    const t = make();
    const s = await start(t);
    expect(s.url).toBe("wss://gateway.discord.gg/?v=10&encoding=json");
    s.hello(1000);
    await settle();
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ op: 2, d: { token: token(), intents: INTENTS } });
    expect(INTENTS).toBe((1 << 0) | (1 << 9) | (1 << 12) | (1 << 15));
    expect(t.timer.waited[0]).toBe(500); // Jitter: Intervall × Zufallszahl
    await t.timer.release();
    expect(s.sent[1]).toEqual({ op: 1, d: null });
    s.serverSend({ op: 11 });
    s.serverSend(ready());
    await t.timer.release();
    expect(s.sent[2]).toEqual({ op: 1, d: 1 }); // letzte Sequenznummer
    expect(t.timer.waited[1]).toBe(1000);
    await t.gateway.stop();
  });

  it("reicht Dispatch-Ereignisse weiter, nicht READY; ignoriert Unlesbares", async () => {
    const t = make();
    const s = await start(t);
    s.serverSend(ready());
    s.serverSend(dispatch("MESSAGE_CREATE", { id: "1" }, 2));
    for (const l of [{ data: "kein json" }, { data: JSON.stringify([1]) }, { data: 5 }]) (s as unknown as { listeners: Record<string, ((e: unknown) => void)[]> })["listeners"]["message"]!.forEach((f) => f(l));
    expect(t.dispatched).toEqual([["MESSAGE_CREATE", { id: "1" }]]);
    await t.gateway.stop();
  });

  it("Resume nach Abbruch: Backoff, Adresse aus READY, Opcode 6 mit Sitzung und Sequenz; /gateway/bot nur einmal", async () => {
    const t = make();
    const s = await start(t);
    s.hello();
    s.serverSend(ready());
    s.serverSend(dispatch("MESSAGE_CREATE", { id: "1" }, 7));
    s.serverClose(1006);
    await settle();
    expect(t.sleep.waited).toEqual([1000]);
    expect(t.sockets).toHaveLength(1);
    await t.sleep.release();
    const r = t.sockets[1]!;
    expect(r.url).toBe("wss://gateway-test.discord.gg/?v=10&encoding=json");
    r.hello();
    await settle();
    expect(r.sent[0]).toEqual({ op: 6, d: { token: token(), session_id: "sess-1", seq: 7 } });
    expect(t.urlCalls()).toBe(1);
    await t.gateway.stop();
  });

  it("Opcode 7: Reconnect mit Resume; Opcode 9 (nicht fortsetzbar): neue Sitzung mit Identify; Opcode 9 (fortsetzbar): Resume", async () => {
    const t = make();
    const s = await start(t);
    s.hello();
    s.serverSend(ready());
    s.serverSend({ op: 7 });
    await settle();
    expect(s.closedWith).toBe(4000);
    await t.sleep.release();
    const r = t.sockets[1]!;
    r.hello();
    await settle();
    expect(r.sent[0]).toMatchObject({ op: 6 });
    r.serverSend({ op: 9, d: false });
    await settle();
    await t.sleep.release();
    const n = t.sockets[2]!;
    n.hello();
    await settle();
    expect(n.sent[0]).toMatchObject({ op: 2 });
    expect(t.urlCalls()).toBe(2);
    n.serverSend(ready());
    n.serverSend({ op: 9, d: true });
    await settle();
    await t.sleep.release();
    t.sockets[3]!.hello();
    await settle();
    expect(t.sockets[3]!.sent[0]).toMatchObject({ op: 6 });
    await t.gateway.stop();
  });

  it("Heartbeat ohne ACK: Verbindung gilt als tot, wird geschlossen und fortgesetzt", async () => {
    const t = make();
    const s = await start(t);
    s.hello();
    s.serverSend(ready());
    await t.timer.release(); // erster Heartbeat
    await t.timer.release(); // zweiter fällig, ACK fehlt
    expect(s.sent.filter((m) => m["op"] === 1)).toHaveLength(1);
    expect(s.closedWith).toBe(4000);
    expect(t.log.lines.some((l) => l.includes("kein Heartbeat-ACK"))).toBe(true);
    await t.sleep.release();
    t.sockets[1]!.hello();
    await settle();
    expect(t.sockets[1]!.sent[0]).toMatchObject({ op: 6 });
    await t.gateway.stop();
  });

  it("Server fordert einen Heartbeat an (Opcode 1)", async () => {
    const t = make();
    const s = await start(t);
    s.hello();
    s.serverSend({ op: 1 });
    expect(s.sent.at(-1)).toEqual({ op: 1, d: null });
    await t.gateway.stop();
  });

  it("Resume-Adresse außerhalb von discord.gg wird nicht angesteuert", async () => {
    const t = make();
    const s = await start(t);
    s.hello();
    s.serverSend(ready({ resume_gateway_url: "wss://evil.example" }));
    s.serverClose(1006);
    await settle();
    await t.sleep.release();
    expect(t.sockets[1]!.url).toBe("wss://gateway.discord.gg/?v=10&encoding=json");
    expect(allowedGatewayUrl("ws://gateway.discord.gg")).toBeUndefined();
    expect(allowedGatewayUrl("wss://discord.gg.evil.example")).toBeUndefined();
    expect(allowedGatewayUrl("wss://gateway-us.discord.gg")?.hostname).toBe("gateway-us.discord.gg");
    await t.gateway.stop();
  });
});

describe("Fehler und Backoff", () => {
  it("fatale Close-Codes: genau eine Fehlermeldung (mit Hinweis auf den Intent), lange Pause statt Schleife", async () => {
    const t = make();
    const s = await start(t);
    s.hello();
    s.serverClose(4014);
    await settle();
    expect(t.sleep.waited).toEqual([FATAL_PAUSE_MS]);
    expect(t.sockets).toHaveLength(1);
    await t.sleep.release();
    t.sockets[1]!.serverClose(4014);
    await settle();
    expect(t.sleep.waited).toEqual([FATAL_PAUSE_MS, FATAL_PAUSE_MS]);
    const errors = t.log.lines.filter((l) => l.startsWith("error"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Message Content Intent");
    expect(errors.join()).not.toContain(token());
    await t.gateway.stop();
  });

  it("ungültiges Token (Close-Code 4004) und fehlendes Secret (401): eine Meldung, lange Pause", async () => {
    const a = make();
    const s = await start(a);
    s.serverClose(4004);
    await settle();
    expect(a.log.lines.filter((l) => l.startsWith("error"))).toHaveLength(1);
    expect(a.sleep.waited).toEqual([FATAL_PAUSE_MS]);
    await a.gateway.stop();

    const b = make({ gatewayUrl: async () => Promise.reject(new DiscordError("Das Secret DISCORD_BOT_TOKEN ist nicht gesetzt", { status: 401 })) });
    b.gateway.start();
    await settle();
    await b.sleep.release();
    expect(b.sleep.waited).toEqual([FATAL_PAUSE_MS, FATAL_PAUSE_MS]);
    expect(b.log.lines.filter((l) => l.startsWith("error"))).toHaveLength(1);
    expect(b.sockets).toHaveLength(0);
    await b.gateway.stop();
  });

  it("Backoff verdoppelt sich bis maxBackoffSeconds und beginnt nach READY neu", async () => {
    const t = make({ maxBackoffSeconds: 4 });
    t.gateway.start();
    await settle();
    for (let i = 0; i < 5; i++) {
      t.sockets.at(-1)!.serverClose(1006);
      await settle();
      await t.sleep.release();
    }
    expect(t.sleep.waited).toEqual([1000, 2000, 4000, 4000, 4000]);
    t.sockets.at(-1)!.serverSend(ready());
    t.sockets.at(-1)!.serverClose(1006);
    await settle();
    expect(t.sleep.waited.at(-1)).toBe(1000);
    await t.gateway.stop();
  });

  it("Fehler beim Verbindungsaufbau (Netz): Warnung und Backoff, kein Abbruch", async () => {
    let n = 0;
    const t = make({ gatewayUrl: async () => (++n < 2 ? Promise.reject(new Error(`ECONNREFUSED ${token()}`)) : "wss://gateway.discord.gg") });
    t.gateway.start();
    await settle();
    expect(t.log.lines.join("\n")).not.toContain(token());
    expect(t.log.lines.some((l) => l.startsWith("warn"))).toBe(true);
    await t.sleep.release();
    expect(t.sockets).toHaveLength(1);
    await t.gateway.stop();
  });
});

describe("Beenden", () => {
  it("stop() schließt die Verbindung sauber, stoppt Heartbeat und Pausen und baut nichts neu auf", async () => {
    const t = make();
    const s = await start(t);
    s.hello();
    s.serverSend(ready());
    expect(t.gateway.running).toBe(true);
    await t.gateway.stop();
    expect(s.closedWith).toBe(1000);
    expect(t.gateway.running).toBe(false);
    expect(t.timer.pending).toHaveLength(0);
    await settle();
    expect(t.sockets).toHaveLength(1);
  });

  it("stop() während der Pause vor dem Reconnect", async () => {
    const t = make();
    const s = await start(t);
    s.serverClose(1006);
    await settle();
    await t.gateway.stop();
    expect(t.sockets).toHaveLength(1);
    expect(t.sleep.pending).toHaveLength(0);
  });
});
