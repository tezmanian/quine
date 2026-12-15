import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { chatSetup } from "./chat-helpers.js";
import { asSession, chatState, setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type Code = { service: string; code: string; expiresAt: string };
type Account = { id: string; service: string; subject: string; name?: string };

describe("Chat-Konten: API", () => {
  it("Einmalcode für das eigene Profil: Cache-Control no-store, Format, Ablauf; jeder angemeldete Benutzer (auch viewer)", async () => {
    const e = await chatSetup();
    for (const person of [e.carol, e.bob, e.dave, e.ada]) {
      const r = await asSession(e.h, person.session)<Code>("POST", "/api/chat/bind-code", { service: "telegram" });
      expect(r.status).toBe(201);
      expect(r.res.headers.get("cache-control")).toBe("no-store");
      expect(r.json.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      expect(Date.parse(r.json.expiresAt)).toBeGreaterThan(Date.now());
    }
  });

  // API-Tokens gelten nur für MCP, nicht für /api; die Sperre bei `tokenMax` in der Route ist eine zweite Schranke, falls sich das ändert.
  it("Sitzung ohne Token-Begrenzung bekommt einen Code (201); das gebundene Konto behält die Rolle des Benutzers", async () => {
    const e = await chatSetup();
    await e.enable();
    expect((await asSession(e.h, e.dave.session)<Code>("POST", "/api/chat/bind-code", { service: "telegram" })).status).toBe(201);
    await e.bind(e.dave);
    const identity = await e.h.quine.chatAccounts.resolve("telegram", e.dave.chat);
    expect(identity).toMatchObject({ kind: "user", userId: e.dave.id });
    if (identity.kind !== "user") throw new Error("nicht gebunden");
    expect(identity.can("plan.approve", e.project.id)).toBe(true); // maintainer
    await e.bind(e.carol);
    const viewer = await e.h.quine.chatAccounts.resolve("telegram", e.carol.chat);
    expect(viewer.kind === "user" && viewer.can("plan.approve", e.project.id)).toBe(false);
  });

  it("ohne Sitzung 401; unbekannter Dienst und fremde Felder 400; ohne auth-Plugin 404", async () => {
    const e = await chatSetup();
    expect((await e.h.request("POST", "/api/chat/bind-code", { service: "telegram" })).status).toBe(401);
    expect((await e.h.request("GET", "/api/chat/accounts")).status).toBe(401);
    // nur das UI-Token (system) hat kein Profil, an das ein Chat-Konto gebunden werden könnte
    expect((await asSession(e.h, undefined)("POST", "/api/chat/bind-code", { service: "telegram" })).status).toBe(403);
    const bad = asSession(e.h, e.bob.session);
    expect((await bad("POST", "/api/chat/bind-code", { service: "irc" })).status).toBe(400);
    expect((await bad("POST", "/api/chat/bind-code", { service: "telegram", userId: e.ada.id })).status).toBe(400);
    expect((await bad("POST", "/api/chat/bind-code", {})).status).toBe(400);
    expect((await asSession(e.h, e.bob.session)("GET", "/api/chat/accounts")).status).toBe(200);
    const plain = await setup();
    expect((await plain.api("POST", "/api/chat/bind-code", { service: "telegram" })).status).toBe(404);
    expect((await plain.api("GET", "/api/chat/accounts")).status).toBe(404);
  });

  it("Ablauf: Code anfordern, dem Bot als Direktnachricht schicken, Konto erscheint in der Liste; Lösen entfernt es", async () => {
    const e = await chatSetup();
    await e.enable();
    const as = asSession(e.h, e.bob.session);
    const { json } = await as<Code>("POST", "/api/chat/bind-code", { service: "telegram" });
    chatState().sent.length = 0;
    await e.say({ chat: "4711", name: "Bobby" }, json.code, { direct: true, channel: "4711" });
    expect(chatState().sent.at(-1)?.text).toContain("verbunden");
    const list = await as<Account[]>("GET", "/api/chat/accounts");
    expect(list.json).toEqual([{ id: expect.any(String), service: "telegram", subject: "4711", name: "Bobby" }]);
    // andere sehen es nicht
    expect((await asSession(e.h, e.carol.session)<Account[]>("GET", "/api/chat/accounts")).json).toEqual([]);
    // fremde Konten lassen sich nicht lösen (404, nichts ändert sich), eigene schon (204)
    const id = list.json[0]!.id;
    expect((await asSession(e.h, e.carol.session)("DELETE", `/api/chat/accounts/${id}`)).status).toBe(404);
    expect((await as("GET", "/api/chat/accounts")).json).toHaveLength(1);
    expect((await as("DELETE", `/api/chat/accounts/${id}`)).status).toBe(204);
    expect((await as<Account[]>("GET", "/api/chat/accounts")).json).toEqual([]);
    // danach löst das Konto nichts mehr aus
    await e.say({ chat: "4711" }, "@quine Etwas");
    expect(await e.h.quine.storage.tasks.list({})).toEqual([]);
  });

  it("Audit: Code anfordern und Lösen stehen im Log, nie der Code; die Bindung im Chat als chat.bind", async () => {
    const e = await chatSetup();
    await e.enable();
    const as = asSession(e.h, e.bob.session);
    const { json } = await as<Code>("POST", "/api/chat/bind-code", { service: "telegram" });
    await e.say({ chat: "4711", name: "Bobby" }, json.code, { direct: true, channel: "4711" });
    await e.say({ chat: "4712" }, "AAAA-AAAA", { direct: true, channel: "4712" });
    const id = (await as<Account[]>("GET", "/api/chat/accounts")).json[0]!.id;
    await as("DELETE", `/api/chat/accounts/${id}`);
    const entries = (await e.h.quine.audit.list({ action: "chat" }, { limit: 50 })).entries;
    expect(entries.map((a) => `${a.action}:${a.result}`).sort()).toEqual(["chat.bind-code:ok", "chat.bind:denied", "chat.bind:ok", "chat.unbind:ok"].sort());
    expect(entries.find((a) => a.action === "chat.bind-code")).toMatchObject({ actor: { kind: "user", id: e.bob.id }, target: { type: "chat-account", id: "telegram" } });
    expect(entries.find((a) => a.action === "chat.bind" && a.result === "ok")).toMatchObject({ actor: { kind: "chat", id: e.bob.id } });
    expect(entries.find((a) => a.action === "chat.bind" && a.result === "denied")).toMatchObject({ actor: { kind: "chat", id: "telegram:4712" }, code: "invalid_code" });
    expect(entries.find((a) => a.action === "chat.unbind")).toMatchObject({ actor: { id: e.bob.id }, target: { type: "chat-account", id } });
    // der Code steht nirgends im Audit-Log, in den Dateien des Servers oder in der Datei chat.json
    const code = json.code;
    expect(JSON.stringify(entries)).not.toContain(code);
    expect(JSON.stringify(entries)).not.toContain(code.replace("-", ""));
    for (const name of readdirSync(e.h.dataDir, { recursive: true, encoding: "utf8" })) {
      if (!/\.(json|jsonl|log)$/.test(name)) continue;
      expect(readFileSync(join(e.h.dataDir, name), "utf8"), name).not.toContain(code);
    }
  });

  it("Konto-Bindung im Chat: nur in Direktnachrichten; ein Code in der Gruppe bindet nichts", async () => {
    const e = await chatSetup();
    await e.enable();
    const { json } = await asSession(e.h, e.bob.session)<Code>("POST", "/api/chat/bind-code", { service: "telegram" });
    await e.say({ chat: "4711" }, json.code); // in der Gruppe
    expect(await e.h.quine.chatAccounts.resolve("telegram", "4711")).toEqual({ kind: "none" });
    await e.say({ chat: "4711" }, json.code, { direct: true, channel: "4711" });
    expect(await e.h.quine.chatAccounts.resolve("telegram", "4711")).toMatchObject({ kind: "user", userId: e.bob.id });
  });

  it("Falsche Codes: nach fünf Versuchen sperrt der Server das Konto (eine Meldung), auch der richtige Code hilft dann nicht", async () => {
    const e = await chatSetup();
    await e.enable();
    const { json } = await asSession(e.h, e.bob.session)<Code>("POST", "/api/chat/bind-code", { service: "telegram" });
    for (let i = 0; i < 6; i++) await e.say({ chat: "4711" }, "AAAA-AAAA", { direct: true, channel: "4711" });
    await e.say({ chat: "4711" }, json.code, { direct: true, channel: "4711" });
    expect(await e.h.quine.chatAccounts.resolve("telegram", "4711")).toEqual({ kind: "none" });
    expect(chatState().sent.filter((s) => s.text.includes("Zu viele")).length).toBe(1);
  });
});
