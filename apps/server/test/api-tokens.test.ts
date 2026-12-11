import { describe, expect, it, vi } from "vitest";
import { asSession, setup } from "./helpers.js";
import { mcpSetup, tokenFile } from "./mcp-helpers.js";
import { MAX_TOKEN_DAYS, MAX_TOKENS_PER_USER } from "../src/api-tokens.js";

vi.setConfig({ testTimeout: 60_000 });

type Created = { token: string; info: { id: string; name: string; role: string; userId: string; expiresAt: string; createdAt: string; lastUsedAt?: string } };
type Listed = { id: string; name: string; role: string; userId: string; ownerName?: string; token?: string; hash?: string }[];

describe("API-Tokens: Anlegen und Speichern", () => {
  it("zeigt das Token einmal, speichert nur den SHA-256-Hash und nennt es nie wieder", async () => {
    const m = await mcpSetup();
    const as = asSession(m.h, m.bob.session);
    const created = await as<Created>("POST", "/api/api-tokens", { name: "Claude", role: "viewer", expiresInDays: 30 });
    expect(created.status).toBe(201);
    expect(created.res.headers.get("cache-control")).toBe("no-store");
    const { token } = created.json;
    expect(token).toMatch(/^qat_[A-Za-z0-9_-]{40,}$/);
    expect(JSON.stringify(created.json.info)).not.toContain(token);
    // Datei: Hash, kein Klartext
    const file = tokenFile(m.h.dataDir);
    expect(file).not.toContain(token);
    const { createHash } = await import("node:crypto");
    expect(file).toContain(createHash("sha256").update(token).digest("hex"));
    // Liste und weitere Abrufe: nie Token oder Hash
    const list = await as<Listed>("GET", "/api/api-tokens");
    expect(list.status).toBe(200);
    expect(list.json).toHaveLength(1);
    expect(JSON.stringify(list.json)).not.toContain(token);
    expect(JSON.stringify(list.json)).not.toMatch(/hash|[0-9a-f]{64}/);
  });

  it("Höchstrolle höchstens die eigene Rolle; Standard viewer", async () => {
    const m = await mcpSetup();
    const viewer = asSession(m.h, m.carol.session);
    const member = asSession(m.h, m.bob.session);
    const admin = asSession(m.h, m.ada.session);
    expect((await viewer<{ error: { code: string } }>("POST", "/api/api-tokens", { name: "x", role: "member" })).status).toBe(403);
    expect((await viewer("POST", "/api/api-tokens", { name: "x", role: "admin" })).status).toBe(403);
    expect((await member("POST", "/api/api-tokens", { name: "x", role: "admin" })).status).toBe(403);
    expect((await member("POST", "/api/api-tokens", { name: "x", role: "member" })).status).toBe(201);
    expect((await admin("POST", "/api/api-tokens", { name: "x", role: "admin" })).status).toBe(201);
    const standard = await viewer<Created>("POST", "/api/api-tokens", { name: "std" });
    expect(standard.json.info.role).toBe("viewer");
  });

  it("Ablauf höchstens 90 Tage, Standard 30; Name ist Pflicht", async () => {
    const m = await mcpSetup();
    const as = asSession(m.h, m.ada.session);
    expect((await as("POST", "/api/api-tokens", { name: "lang", expiresInDays: MAX_TOKEN_DAYS + 1 })).status).toBe(400);
    expect((await as("POST", "/api/api-tokens", { name: "null", expiresInDays: 0 })).status).toBe(400);
    expect((await as("POST", "/api/api-tokens", { name: "  " })).status).toBe(400);
    expect((await as("POST", "/api/api-tokens", {})).status).toBe(400);
    const ok = await as<Created>("POST", "/api/api-tokens", { name: "neunzig", expiresInDays: MAX_TOKEN_DAYS });
    expect(ok.status).toBe(201);
    const days = (Date.parse(ok.json.info.expiresAt) - Date.parse(ok.json.info.createdAt)) / 86_400_000;
    expect(days).toBeCloseTo(90, 3);
    const standard = await as<Created>("POST", "/api/api-tokens", { name: "std" });
    expect((Date.parse(standard.json.info.expiresAt) - Date.parse(standard.json.info.createdAt)) / 86_400_000).toBeCloseTo(30, 3);
  });

  it("höchstens so viele Tokens je Benutzer", async () => {
    const m = await mcpSetup();
    for (let i = 0; i < MAX_TOKENS_PER_USER; i++) await m.token(m.carol, { name: `t${i}` });
    const r = await asSession(m.h, m.carol.session)<{ error: { code: string } }>("POST", "/api/api-tokens", { name: "zu viel" });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("too_many_tokens");
  });

  it("ohne auth-Plugin und mit dem UI-Token allein (system) gibt es keine Tokens", async () => {
    const plain = await setup();
    const a = await plain.api<{ error: { code: string } }>("POST", "/api/api-tokens", { name: "x" });
    expect(a.status).toBe(404);
    expect(a.json.error.code).toBe("auth_disabled");
    expect((await plain.api("GET", "/api/api-tokens")).status).toBe(404);
    const m = await mcpSetup();
    const system = await m.h.api<{ error: { code: string } }>("POST", "/api/api-tokens", { name: "x" });
    expect(system.status).toBe(400);
    expect(system.json.error.code).toBe("tokens_need_user");
  });
});

describe("API-Tokens: Liste, Widerruf, Sperre", () => {
  it("jeder sieht nur eigene Tokens, admin sieht alle (mit Besitzer)", async () => {
    const m = await mcpSetup();
    await m.token(m.bob, { name: "bobs" });
    await m.token(m.carol, { name: "carols" });
    const own = (await asSession(m.h, m.bob.session)<Listed>("GET", "/api/api-tokens")).json;
    expect(own.map((t) => t.name)).toEqual(["bobs"]);
    const all = (await asSession(m.h, m.ada.session)<Listed>("GET", "/api/api-tokens")).json;
    expect(all.map((t) => t.name).sort()).toEqual(["bobs", "carols"]);
    expect(all.find((t) => t.name === "bobs")?.ownerName).toBeDefined();
  });

  it("Widerruf: nur eigene (fremde sind 404), admin alle; wirkt sofort", async () => {
    const m = await mcpSetup();
    const bobs = await m.token(m.bob, { name: "bobs" });
    expect((await m.rpc(bobs.token, "tools/list")).status).toBe(200);
    const carol = asSession(m.h, m.carol.session);
    expect((await carol("DELETE", `/api/api-tokens/${bobs.id}`)).status).toBe(404);
    expect((await m.rpc(bobs.token, "tools/list")).status).toBe(200);
    expect((await asSession(m.h, m.bob.session)("DELETE", `/api/api-tokens/${bobs.id}`)).status).toBe(204);
    expect((await m.rpc(bobs.token, "tools/list")).status).toBe(401);
    // admin widerruft ein fremdes Token
    const carols = await m.token(m.carol, { name: "carols" });
    expect((await asSession(m.h, m.ada.session)("DELETE", `/api/api-tokens/${carols.id}`)).status).toBe(204);
    expect((await m.rpc(carols.token, "tools/list")).status).toBe(401);
    expect((await asSession(m.h, m.ada.session)("DELETE", `/api/api-tokens/${carols.id}`)).status).toBe(404);
  });

  it("Sperren des Benutzers widerruft alle seine Tokens (auch die Datei)", async () => {
    const m = await mcpSetup();
    const a = await m.token(m.carol, { name: "a" });
    const b = await m.token(m.carol, { name: "b" });
    const other = await m.token(m.bob, { name: "bob" });
    const r = await asSession(m.h, m.ada.session)("PATCH", `/api/users/${m.carol.id}`, { disabled: true });
    expect(r.status).toBe(200);
    expect((await m.rpc(a.token, "tools/list")).status).toBe(401);
    expect((await m.rpc(b.token, "tools/list")).status).toBe(401);
    expect((await m.rpc(other.token, "tools/list")).status).toBe(200);
    expect(JSON.parse(tokenFile(m.h.dataDir)).tokens).toHaveLength(1);
    // Entsperren bringt die Tokens nicht zurück
    await asSession(m.h, m.ada.session)("PATCH", `/api/users/${m.carol.id}`, { disabled: false });
    expect((await m.rpc(a.token, "tools/list")).status).toBe(401);
  });

  it("lastUsedAt wird gesetzt und höchstens einmal je Minute in die Datei geschrieben", async () => {
    let now = new Date("2026-12-10T10:00:00Z");
    const m = await mcpSetup({ now: () => now });
    const t = await m.token(m.bob, { name: "x" });
    const read = (): string | undefined => (JSON.parse(tokenFile(m.h.dataDir)).tokens[0] as { lastUsedAt?: string }).lastUsedAt;
    expect(read()).toBeUndefined();
    // Das Schreiben läuft asynchron; unter Last darauf warten statt fest zu schlafen.
    const settle = async (want: string): Promise<void> => {
      for (let i = 0; i < 100 && read() !== want; i++) await new Promise((r) => setTimeout(r, 50));
      expect(read()).toBe(want);
    };
    await m.rpc(t.token, "tools/list");
    await settle("2026-12-10T10:00:00.000Z");
    now = new Date("2026-12-10T10:00:30Z");
    await m.rpc(t.token, "tools/list");
    await new Promise((r) => setTimeout(r, 100));
    expect(read()).toBe("2026-12-10T10:00:00.000Z"); // gedrosselt
    now = new Date("2026-12-10T10:02:00Z");
    await m.rpc(t.token, "tools/list");
    await settle("2026-12-10T10:02:00.000Z");
    const list = (await asSession(m.h, m.bob.session)<Listed & { lastUsedAt?: string }[]>("GET", "/api/api-tokens")).json;
    expect((list[0] as { lastUsedAt?: string }).lastUsedAt).toBe("2026-12-10T10:02:00.000Z");
  });
});

describe("API-Tokens und Rollen je Projekt (Entscheidung 0038)", () => {
  const SYSTEM_REF = { id: "test", displayName: "test" };

  it("maintainer ist wählbar; die Obergrenze ist die höchste eigene Rolle (global oder in einem Projekt)", async () => {
    const m = await mcpSetup();
    const viewer = asSession(m.h, m.carol.session);
    const member = asSession(m.h, m.bob.session);
    const admin = asSession(m.h, m.ada.session);
    expect((await member("POST", "/api/api-tokens", { name: "x", role: "maintainer" })).status).toBe(403);
    expect((await viewer("POST", "/api/api-tokens", { name: "x", role: "maintainer" })).status).toBe(403);
    expect((await admin("POST", "/api/api-tokens", { name: "x", role: "maintainer" })).status).toBe(201);
    // ein viewer mit Projektrolle maintainer darf ein Token bis maintainer anlegen, aber nicht admin
    const project = await m.h.project();
    await m.h.quine.projectRoles.set(project.id, m.carol.id, "maintainer", SYSTEM_REF);
    expect((await viewer("POST", "/api/api-tokens", { name: "x", role: "maintainer" })).status).toBe(201);
    expect((await viewer("POST", "/api/api-tokens", { name: "x", role: "admin" })).status).toBe(403);
    // ein globaler maintainer
    await m.h.quine.storage.auth?.users.update(m.bob.id, { role: "maintainer" as never });
    expect((await member("POST", "/api/api-tokens", { name: "y", role: "maintainer" })).status).toBe(201);
    expect((await member("POST", "/api/api-tokens", { name: "y", role: "admin" })).status).toBe(403);
  });

  it("wirksame Rolle je Projekt: kleinere von Token-Höchstrolle und Rolle des Benutzers im Projekt", async () => {
    const m = await mcpSetup();
    await m.h.quine.storage.auth?.users.update(m.bob.id, { role: "maintainer" as never });
    const a = await m.h.project({ name: "A" });
    const b = await m.h.project({ name: "B" });
    await m.h.quine.projectRoles.set(b.id, m.bob.id, "viewer", SYSTEM_REF);
    const full = await m.token(m.bob, { name: "voll", role: "maintainer" });
    const low = await m.token(m.bob, { name: "klein", role: "member" });
    const store = m.h.quine.apiTokens;
    const full1 = await store?.authenticate(full.token);
    const low1 = await store?.authenticate(low.token);
    if (!full1 || !low1) throw new Error("Token ungültig");
    const access = m.h.quine.access;
    expect(access.roleIn(full1.actor, a.id)).toBe("maintainer");
    expect(access.roleIn(full1.actor, b.id)).toBe("viewer"); // Projektrolle begrenzt nach unten
    expect(access.roleIn(low1.actor, a.id)).toBe("member"); // Token begrenzt nach unten
    expect(access.roleIn(low1.actor, b.id)).toBe("viewer");
    expect(access.can(full1.actor, "plan.approve", a.id)).toBe(true);
    expect(access.can(low1.actor, "plan.approve", a.id)).toBe(false);
    expect(access.can(low1.actor, "task.create", a.id)).toBe(true);
    expect(access.can(full1.actor, "task.create", b.id)).toBe(false);
    // ein Admin-Token mit Höchstrolle member wirkt nur als member
    const adminToken = await store?.authenticate((await m.token(m.ada, { name: "a", role: "member" })).token);
    expect(adminToken && access.roleIn(adminToken.actor, a.id)).toBe("member");
    expect(adminToken && access.can(adminToken.actor, "users.manage")).toBe(false);
  });

  it("MCP prüft dieselben Rechte und Projektrollen wie die REST-API (none, auch mit Token-Höchstrolle maintainer)", async () => {
    const m = await mcpSetup();
    await m.h.quine.storage.auth?.users.update(m.bob.id, { role: "maintainer" as never });
    const p = await m.h.project({ name: "Nur-Admin" });
    const q = await m.h.project({ name: "Offen" });
    await m.h.quine.projectRoles.set(p.id, m.bob.id, "none", SYSTEM_REF);
    const t = (await m.token(m.bob, { name: "voll", role: "maintainer" })).token;
    const ids = ((await m.call(t, "list_projects")).body.data as { id: string }[]).map((x) => x.id);
    expect(ids).toEqual([q.id]);
    expect((await m.call(t, "get_project", { projectId: p.id })).isError).toBe(true);
    expect((await m.call(t, "get_project", { projectId: q.id })).isError).toBe(false);
  });
});
