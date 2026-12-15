import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ConfigValidator, PluginHost, envSecretSource, isHostAllowed, parseManifest } from "@quine/core";
import type { PluginContext } from "@quine/plugin-sdk";
import factory, { MAX_RECENT, TeamsChat, parseSettings, type InboundEvent } from "../src/index.js";
import { TeamsClient } from "../src/client.js";
import { createKeyProvider } from "../src/auth.js";
import { APP_ID, SERVICE_URL, TENANT, accessToken, activity, fakeFetch, json, makePair, password, signToken, silentLog } from "./helpers.js";

const NOW = 1_800_000_000;
const pair = makePair();
const auth = (claims: Record<string, unknown> = {}): string => signToken(pair, claims);

function make(settings = { tenantId: TENANT, notifyConversationRef: "" }) {
  const f = fakeFetch((url) => {
    if (url.includes("login.microsoftonline.com")) return json({ access_token: accessToken(), expires_in: 3600 });
    if (url.includes("openidconfiguration")) return json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (url.includes("well-known/keys")) return json({ keys: [pair.jwk] });
    return json({ id: "9001" });
  });
  const log = silentLog();
  const secrets = async (n: string): Promise<string | undefined> => (n === "TEAMS_APP_ID" ? APP_ID : password());
  const chat = new TeamsChat({
    client: new TeamsClient({ secrets, fetch: f.fetch }),
    log,
    settings,
    appId: () => secrets("TEAMS_APP_ID"),
    keys: createKeyProvider({ fetch: f.fetch }),
    now: () => NOW,
  });
  const events: InboundEvent[] = [];
  const handler = vi.fn(async (e: InboundEvent) => void events.push(e));
  return { f, chat, log, events, handler };
}

describe("Manifest und Fabrik", () => {
  const manifest = JSON.parse(readFileSync(new URL("../quine-plugin.json", import.meta.url), "utf8"));

  it("trigger, nur die drei Hosts, Secrets, Konfiguration ohne Secrets", () => {
    expect(manifest).toMatchObject({ name: "@quine/plugin-chat-teams", extensionPoint: "trigger", permissions: { secrets: ["TEAMS_APP_ID", "TEAMS_APP_PASSWORD"] } });
    expect(Object.keys(manifest.configSchema.properties)).toEqual(["tenantId", "notifyConversationRef"]);
    const granted = { network: manifest.permissions.network, secrets: [], exec: [] } as unknown as Parameters<typeof isHostAllowed>[0];
    for (const h of ["login.microsoftonline.com", "smba.trafficmanager.net", "login.botframework.com"]) expect(isHostAllowed(granted, h)).toBe(true);
    expect(isHostAllowed(granted, "evil.example")).toBe(false);
    expect(typeof parseManifest).toBe("function");
    expect(typeof PluginHost).toBe("function");
    expect(typeof ConfigValidator).toBe("function");
    expect(typeof envSecretSource).toBe("function");
  });

  it("Fabrik liest die Secrets nicht beim Laden und startet nichts", async () => {
    const secrets = vi.fn(async () => "x");
    const ctx = { config: { tenantId: TENANT, notifyConversationRef: "19:a" }, secrets, log: silentLog(), events: { emit: () => undefined } } as unknown as PluginContext;
    const plugin = factory(ctx) as TeamsChat;
    expect(secrets).not.toHaveBeenCalled();
    expect(plugin.service).toBe("teams");
    expect(plugin.settings).toEqual({ tenantId: TENANT, notifyConversationRef: "19:a" });
    await plugin.start(() => undefined as never);
    expect(secrets).not.toHaveBeenCalled();
    expect(parseSettings({ tenantId: 1 })).toEqual({});
  });
});

describe("TeamsChat", () => {
  it("capabilities: Threads und Buttons, kein Bearbeiten, keine Dateien", () => {
    expect(make().chat.capabilities()).toEqual({ threads: true, buttons: true, edit: false, files: false });
  });

  it("ingest ruft den Empfänger genau einmal und merkt die Nachricht", async () => {
    const { chat, handler, events, f } = make();
    chat.onMessage(handler);
    expect(await chat.ingest(activity(), auth())).toEqual({ status: "ok" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(events[0]?.text).toBe("@quine Baue X");
    expect(f.calls.every((c) => !c.url.includes("smba"))).toBe(true);
  });

  it("ingest ohne gültiges Token oder Mandanten ruft den Empfänger nie", async () => {
    const { chat, handler } = make();
    chat.onMessage(handler);
    expect((await chat.ingest(activity(), undefined)).status).toBe("unauthorized");
    expect((await chat.ingest(activity(), auth({ aud: "x" }))).status).toBe("unauthorized");
    expect((await chat.ingest(activity({ serviceUrl: "https://evil.example/" }), auth())).status).toBe("unauthorized");
    expect((await chat.ingest(activity({ conversation: { id: "19:a", tenantId: "00000000-0000-0000-0000-000000000000" } }), auth())).status).toBe("ignored");
    const noTenant = make({ tenantId: "", notifyConversationRef: "" });
    noTenant.chat.onMessage(noTenant.handler);
    expect((await noTenant.chat.ingest(activity(), auth())).status).toBe("ignored");
    expect(handler).not.toHaveBeenCalled();
    expect(noTenant.handler).not.toHaveBeenCalled();
  });

  it("ingest nimmt nur Kanal msteams mit erlaubter serviceUrl und bestätigtem Schlüssel an", async () => {
    const { chat, handler, f } = make();
    chat.onMessage(handler);
    for (const channelId of ["webchat", "directline", undefined]) {
      const a = activity({ channelId });
      expect((await chat.ingest(a, auth())).status).toBe("unauthorized");
    }
    expect(f.calls).toHaveLength(0); // keine Schlüsselabfrage im Netz
    // gültig signierter serviceurl-Claim, aber Host nicht erlaubt
    const evil = "https://evil.example/";
    expect((await chat.ingest(activity({ serviceUrl: evil }), auth({ serviceurl: evil }))).status).toBe("unauthorized");
    expect(handler).not.toHaveBeenCalled();
    await expect(chat.reply("19:abc@thread.tacv2|1", "x")).rejects.toThrow(/unbekannt/);
    // Schlüssel ohne Endorsement für msteams
    for (const endorsements of [null, ["webchat"]]) {
      const bad = makePair("k1", endorsements);
      const g = make();
      g.chat.onMessage(g.handler);
      const keyed = new TeamsChat({ client: new TeamsClient({ secrets: async () => password(), fetch: g.f.fetch }), log: silentLog(), settings: { tenantId: TENANT, notifyConversationRef: "" }, appId: async () => APP_ID, keys: async () => new Map([[bad.kid, bad.jwk]]), now: () => NOW });
      keyed.onMessage(g.handler);
      expect((await keyed.ingest(activity(), signToken(bad))).status).toBe("unauthorized");
      expect(g.handler).not.toHaveBeenCalled();
    }
  });

  it("ohne Empfänger: no-handler; Fehler des Empfängers werden weitergereicht", async () => {
    const { chat } = make();
    expect((await chat.ingest(activity(), auth())).status).toBe("no-handler");
    chat.onMessage(async () => {
      throw new Error("kaputt");
    });
    await expect(chat.ingest(activity(), auth())).rejects.toThrow("kaputt");
  });

  it("onMessage und start starten keinen Listener und keine Abfrage", async () => {
    const { chat, handler, f } = make();
    chat.onMessage(handler);
    await chat.start(() => undefined as never);
    await chat.stop();
    expect(f.calls).toHaveLength(0);
  });

  it("reply: antwortet über die gemerkte serviceUrl, Buttons als Karte; unbekannte Konversation und ungültiger Verweis scheitern", async () => {
    const { chat, handler, f } = make();
    chat.onMessage(handler);
    await expect(chat.reply("19:abc@thread.tacv2|1", "x")).rejects.toThrow(/unbekannt/);
    await expect(chat.reply("kaputt", "x")).rejects.toThrow(/Verweis/);
    await chat.ingest(activity(), auth());
    const ref = handler.mock.calls[0]?.[0].ref as string;
    const sent = await chat.reply(ref, "Plan?", { buttons: [{ id: "approve", label: "Ja" }, { id: "merge", label: "Merge" }] });
    expect(sent.ref).toBe("19:abc@thread.tacv2;messageid=1700000000000|9001");
    const call = f.calls.at(-1);
    expect(call?.url.startsWith(SERVICE_URL.replace(/\/$/, ""))).toBe(true);
    const body = JSON.parse(String(call?.init?.body)) as { attachments: { content: { actions: { data: unknown }[] } }[] };
    expect(body.attachments[0]?.content.actions).toHaveLength(1); // unbekannter Button gefiltert
  });

  it("listReplies: nur gesehene Antworten, ab since, höchstens MAX_RECENT", async () => {
    const { chat, handler } = make();
    chat.onMessage(handler);
    const conv = "19:abc@thread.tacv2";
    await chat.ingest(activity({ id: "2", replyToId: "1", timestamp: "2026-12-15T10:00:00Z" }), auth());
    await chat.ingest(activity({ id: "3", replyToId: "1", timestamp: "2026-12-15T11:00:00Z" }), auth());
    await chat.ingest(activity({ id: "4", replyToId: "9" }), auth());
    const thread = `${"19:abc@thread.tacv2;messageid=1700000000000"}|1`;
    expect((await chat.listReplies(thread)).map((m) => m.id)).toEqual(["2", "3"]);
    expect((await chat.listReplies(thread, "2026-12-15T10:30:00Z")).map((m) => m.id)).toEqual(["3"]);
    for (let i = 0; i < MAX_RECENT + 5; i++) await chat.ingest(activity({ id: `m${i}`, replyToId: "1" }), auth());
    expect((await chat.listReplies(thread)).length).toBeLessThanOrEqual(MAX_RECENT);
    expect(conv).toBeTruthy();
  });

  it("Button-Aktivität erzeugt Ereignis mit button, aber keine gemerkte Nachricht", async () => {
    const { chat, handler, events } = make();
    chat.onMessage(handler);
    await chat.ingest(activity({ text: undefined, entities: [], replyToId: "5", value: { quineButton: "reject" } }), auth());
    expect(events[0]).toMatchObject({ button: "reject", text: "" });
    expect(await chat.listReplies(events[0]?.ref ?? "")).toEqual([]);
  });

  it("notify ohne Ziel oder ohne bekannte Konversation tut nichts", async () => {
    const a = make();
    await a.chat.notify({ title: "t", body: "b", level: "info" });
    expect(a.f.calls).toHaveLength(0);
    const b = make({ tenantId: TENANT, notifyConversationRef: "19:abc@thread.tacv2" });
    await b.chat.notify({ title: "t", body: "b", level: "info" });
    expect(b.f.calls).toHaveLength(0);
  });

  it("notify sendet in die Ziel-Konversation, sobald sie bekannt ist", async () => {
    const b = make({ tenantId: TENANT, notifyConversationRef: "19:abc@thread.tacv2;messageid=1700000000000" });
    b.chat.onMessage(b.handler);
    await b.chat.ingest(activity(), auth());
    await b.chat.notify({ title: "Titel", body: "Text", url: "https://x.example", level: "action" });
    const call = b.f.calls.at(-1);
    expect(call?.url).toContain("/v3/conversations/");
    expect(JSON.parse(String(call?.init?.body)).text).toBe("Titel\nText\nhttps://x.example");
  });

  it("notify mit Kanal-ID ohne Thread-Anhang sendet, wenn die Aktivität einen Anhang trug", async () => {
    const b = make({ tenantId: TENANT, notifyConversationRef: "19:abc@thread.tacv2" });
    b.chat.onMessage(b.handler);
    await b.chat.ingest(activity(), auth());
    await b.chat.notify({ title: "Titel", body: "Text", level: "info" });
    expect(b.f.calls.at(-1)?.url).toContain("/v3/conversations/");
  });
});
