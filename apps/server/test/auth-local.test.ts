import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { hashToken } from "../src/auth.js";
import { ROUTE_ACCESS } from "../src/roles.js";
import { asSession, setup, tempDir, type Harness, type Reply } from "./helpers.js";

vi.setConfig({ testTimeout: 120_000 });

const FAST = { ln: 10, r: 8, p: 1 };
const CB = "https://quine.example.test/auth/callback/local";
const NEW_PASSWORD = "ein-sehr-gutes-passwort";
const BASE = { entry: { enabled: true }, params: FAST };

interface Login {
  sessionToken: string;
  mustChange?: boolean;
  user: { id: string; role: string };
}
interface Created {
  user: { id: string; login: string; role: string; displayName: string };
  oneTimePassword: string;
  mustChange: boolean;
}

const login = (h: Harness, name: string, password: string): Promise<Reply<Login>> =>
  asSession(h, undefined)<Login>("POST", "/api/auth/local/complete", { input: { login: name, password }, callbackUrl: CB });

/** Das Einmalpasswort des Bootstrap-Admins aus der Konsolenausgabe (die letzte). */
function consolePassword(h: Harness): string {
  const all = [...h.consoleOutput.join("").matchAll(/Einmalpasswort für \S+: (\S{20})/g)];
  const last = all.at(-1)?.[1];
  if (!last) throw new Error("kein Einmalpasswort auf der Konsole");
  return last;
}

/** Server mit Bootstrap-Admin `root`, der sein Passwort schon geändert hat. */
async function withAdmin(extra: Parameters<typeof setup>[0] = {}): Promise<{ h: Harness; admin: string; api: ReturnType<typeof asSession> }> {
  const h = await setup({ local: BASE, env: { QUINE_BOOTSTRAP_ADMIN: "root" }, ...extra });
  const first = await login(h, "root", consolePassword(h));
  expect(first.status).toBe(200);
  const change = await asSession(h, first.json.sessionToken)("POST", "/api/auth/local/password", { oldPassword: consolePassword(h), newPassword: NEW_PASSWORD });
  expect(change.status).toBe(204);
  return { h, admin: first.json.sessionToken, api: asSession(h, first.json.sessionToken) };
}

async function createUser(api: ReturnType<typeof asSession>, name: string, role = "member"): Promise<Created> {
  const r = await api<Created>("POST", "/api/users", { login: name, displayName: `${name} Test`, role });
  expect(r.status).toBe(201);
  return r.json;
}

describe("Benutzer anlegen (Admin)", () => {
  it("zeigt das Einmalpasswort einmal; mustChange gilt; nur admin darf", async () => {
    const { h, api } = await withAdmin();
    const created = await createUser(api, "Bob");
    expect(created.oneTimePassword).toHaveLength(20);
    expect(created.mustChange).toBe(true);
    expect(created.user).toMatchObject({ login: "bob", role: "member", displayName: "Bob Test" });
    expect((await h.quine.storage.auth?.credentials.get(created.user.id))?.mustChange).toBe(true);
    // nie wieder zu sehen: Liste, Benutzer, kein Hash
    const list = JSON.stringify((await api("GET", "/api/users")).json);
    expect(list).not.toContain(created.oneTimePassword);
    expect(list).not.toContain("scrypt");
    expect(list).not.toMatch(/hash/i);
    // Rollen
    const bob = (await login(h, "bob", created.oneTimePassword)).json;
    expect((await asSession(h, bob.sessionToken)("POST", "/api/users", { login: "x", role: "viewer" })).status).toBe(403);
  });

  it("Conflikt (auch Groß-/Kleinschreibung) 409, ungültiger Login 400", async () => {
    const { api } = await withAdmin();
    await createUser(api, "Bob");
    expect((await api("POST", "/api/users", { login: "BOB", role: "viewer" })).status).toBe(409);
    expect((await api("POST", "/api/users", { login: "root", role: "viewer" })).status).toBe(409);
    expect((await api("POST", "/api/users", { login: "böse name", role: "viewer" })).status).toBe(400);
    expect((await api("POST", "/api/users", { login: "x", role: "root" })).status).toBe(400);
  });

  it("gleichzeitig angelegter gleicher Login: genau einer gewinnt", async () => {
    const { api } = await withAdmin();
    const results = await Promise.all([api("POST", "/api/users", { login: "Eve", role: "viewer" }), api("POST", "/api/users", { login: "eve", role: "viewer" })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });
});

describe("Anmelden und Pflichtwechsel", () => {
  it("Login mit Einmalpasswort; bis zum Wechsel sperrt der Server alle anderen Routen", async () => {
    const { h, api } = await withAdmin();
    const created = await createUser(api, "bob");
    const ok = await login(h, "bob", created.oneTimePassword);
    expect(ok.status).toBe(200);
    expect(ok.json.mustChange).toBe(true);
    expect(JSON.stringify(ok.json)).not.toContain("scrypt");
    const bob = asSession(h, ok.json.sessionToken);
    expect((await bob<{ mustChange?: boolean }>("GET", "/api/me")).json.mustChange).toBe(true);
    const blocked = await bob<{ error: { code: string } }>("GET", "/api/projects");
    expect(blocked.status).toBe(403);
    expect(blocked.json.error.code).toBe("password_change_required");
    expect((await bob("POST", "/api/events-ticket")).status).toBe(403);
    // Wechsel: danach geht alles
    const change = await bob("POST", "/api/auth/local/password", { oldPassword: created.oneTimePassword, newPassword: NEW_PASSWORD });
    expect(change.status).toBe(204);
    expect((await bob("GET", "/api/projects")).status).toBe(200);
    expect(((await bob<{ mustChange?: boolean }>("GET", "/api/me")).json.mustChange)).toBeUndefined();
    expect((await login(h, "bob", NEW_PASSWORD)).json.mustChange).toBeUndefined();
    expect((await login(h, "bob", created.oneTimePassword)).status).toBe(401);
  });

  it("alle Routen aus ROUTE_ACCESS sind gesperrt, nur Passwort ändern, /api/me und Abmelden bleiben offen", async () => {
    const { h, api } = await withAdmin();
    const created = await createUser(api, "dora", "admin");
    const dora = asSession(h, (await login(h, "dora", created.oneTimePassword)).json.sessionToken);
    const open = new Set(["POST /api/auth/local/password", "GET /api/me", "POST /api/auth/logout"]);
    for (const [key, access] of Object.entries(ROUTE_ACCESS)) {
      if (access === "public" || open.has(key)) continue;
      const [method, path] = key.split(" ") as [string, string];
      const r = await dora<{ error?: { code: string } }>(method, path.replace(/:[A-Za-z]+/g, "x").replace("*", "x/config"), method === "GET" ? undefined : {});
      expect(r.status, key).toBe(403);
      expect(r.json.error?.code, key).toBe("password_change_required");
    }
    expect((await dora("POST", "/api/auth/logout")).status).toBe(204);
  });

  it("/events: auch ein Ticket-Besitzer mit Pflichtwechsel kommt nicht herein", async () => {
    const { h, api } = await withAdmin();
    const created = await createUser(api, "bob");
    const session = (await login(h, "bob", created.oneTimePassword)).json;
    // Ticket, das vor dem Pflichtwechsel ausgestellt wurde (Zustand künstlich hergestellt)
    const ticket = h.quine.tickets.issue({ sessionId: "s", userId: session.user.id }).ticket;
    const r = await h.request("GET", `/events?ticket=${ticket}`, undefined, { authorization: "" });
    expect(r.status).toBe(403);
  });

  it("falsches Passwort und unbekannter Benutzer: dieselbe Meldung", async () => {
    const { h, api } = await withAdmin();
    await createUser(api, "bob");
    const wrong = await login(h, "bob", "falsches-passwort-xyz");
    const unknown = await login(h, "niemand", "falsches-passwort-xyz");
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.json).toEqual(unknown.json);
    expect(JSON.stringify(wrong.json)).toContain("Benutzer oder Passwort falsch");
    expect(JSON.stringify(wrong.json)).not.toContain("falsches-passwort-xyz");
  });

  it("Fehlversuche verzögern (Zähler je Benutzername)", async () => {
    const { h } = await withAdmin({ config: { authFailDelayMs: 60 } });
    const t0 = Date.now();
    await login(h, "root", "falsches-passwort-1");
    await login(h, "root", "falsches-passwort-2");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(60 + 120 - 20);
  });

  it("gesperrte Benutzer werden abgewiesen", async () => {
    const { h, api } = await withAdmin();
    const created = await createUser(api, "bob");
    expect((await api("PATCH", `/api/users/${created.user.id}`, { disabled: true })).status).toBe(200);
    const r = await login(h, "bob", created.oneTimePassword);
    expect(r.status).toBe(403);
  });

  it("allowedUsers und allowedGroups schließen vom Admin angelegte Benutzer nicht aus", async () => {
    const { h, api } = await withAdmin({ local: { ...BASE, entry: { enabled: true, allowedUsers: ["jemand-anderes"], allowedGroups: ["gruppe"] } } });
    const created = await createUser(api, "bob");
    expect((await login(h, "bob", created.oneTimePassword)).status).toBe(200);
    const none = await withAdmin({ local: BASE });
    const c2 = await createUser(none.api, "bob");
    expect((await login(none.h, "bob", c2.oneTimePassword)).status).toBe(200);
  });
});

describe("Passwort ändern und zurücksetzen", () => {
  async function twoSessions(h: Harness, name: string, password: string) {
    const a = (await login(h, name, password)).json;
    const b = (await login(h, name, password)).json;
    const idOf = async (token: string): Promise<string> => (await h.quine.storage.auth?.findSessionByHash(hashToken(token)))?.id ?? "";
    return { a, b, idA: await idOf(a.sessionToken), idB: await idOf(b.sessionToken) };
  }
  const socket = (h: Harness, sessionId: string, userId: string) => {
    const close = vi.fn();
    h.quine.hub.add({ send() {}, close, sessionId, userId });
    return close;
  };

  it("prüft das alte Passwort, löscht alle anderen Sitzungen (die eigene bleibt) und schließt deren WebSockets", async () => {
    const { h, api } = await withAdmin();
    const created = await createUser(api, "bob");
    const { a, b, idA, idB } = await twoSessions(h, "bob", created.oneTimePassword);
    const closeA = socket(h, idA, a.user.id);
    const closeB = socket(h, idB, a.user.id);
    const bobA = asSession(h, a.sessionToken);
    expect((await bobA("POST", "/api/auth/local/password", { oldPassword: "falsch-falsch-falsch", newPassword: NEW_PASSWORD })).status).toBe(400);
    expect((await bobA("POST", "/api/auth/local/password", { oldPassword: created.oneTimePassword, newPassword: "kurz" })).status).toBe(400);
    expect(closeA).not.toHaveBeenCalled();
    expect((await bobA("POST", "/api/auth/local/password", { oldPassword: created.oneTimePassword, newPassword: NEW_PASSWORD })).status).toBe(204);
    expect((await asSession(h, b.sessionToken)("GET", "/api/me")).status).toBe(401);
    expect((await bobA("GET", "/api/me")).status).toBe(200);
    expect(closeB).toHaveBeenCalledWith(4401, expect.any(String));
    expect(closeA).not.toHaveBeenCalled();
  });

  it("Reset: neues Einmalpasswort, mustChange, alle Sitzungen weg, WebSockets zu; nur admin", async () => {
    const { h, api } = await withAdmin();
    const created = await createUser(api, "bob");
    const bobSession = (await login(h, "bob", created.oneTimePassword)).json;
    const bobApi = asSession(h, bobSession.sessionToken);
    await bobApi("POST", "/api/auth/local/password", { oldPassword: created.oneTimePassword, newPassword: NEW_PASSWORD });
    const { a, b, idA, idB } = await twoSessions(h, "bob", NEW_PASSWORD);
    const closeA = socket(h, idA, a.user.id);
    const closeB = socket(h, idB, a.user.id);
    expect((await bobApi("POST", `/api/users/${created.user.id}/password-reset`)).status).toBe(403); // Mitglieder dürfen das nicht
    const reset = await api<{ oneTimePassword: string; mustChange: boolean }>("POST", `/api/users/${created.user.id}/password-reset`);
    expect(reset.status).toBe(200);
    expect(reset.json.oneTimePassword).toHaveLength(20);
    expect(reset.json.mustChange).toBe(true);
    expect((await asSession(h, a.sessionToken)("GET", "/api/me")).status).toBe(401);
    expect((await asSession(h, b.sessionToken)("GET", "/api/me")).status).toBe(401);
    expect(closeA).toHaveBeenCalled();
    expect(closeB).toHaveBeenCalled();
    expect((await login(h, "bob", NEW_PASSWORD)).status).toBe(401);
    const again = await login(h, "bob", reset.json.oneTimePassword);
    expect(again.status).toBe(200);
    expect(again.json.mustChange).toBe(true);
    expect((await api("POST", "/api/users/gibt-es-nicht/password-reset")).status).toBe(404);
  });
});

describe("Bootstrap-Admin", () => {
  it("legt den Admin an, gibt das Einmalpasswort einmal auf der Konsole aus (nicht im Logger, nicht in Ereignissen)", async () => {
    const lines: string[] = [];
    const push = (msg: string, data?: unknown): number => lines.push(`${msg} ${JSON.stringify(data ?? "")}`);
    const logger: Logger = { debug: push, info: push, warn: push, error: push };
    const h = await setup({ local: BASE, env: { QUINE_BOOTSTRAP_ADMIN: "Root" }, logger });
    expect(h.consoleOutput).toHaveLength(1);
    const password = consolePassword(h);
    expect(password).toHaveLength(20);
    expect(lines.join("\n")).not.toContain(password);
    expect(JSON.stringify(h.events)).not.toContain(password);
    const users = (await h.quine.storage.auth?.users.list()) ?? [];
    expect(users).toHaveLength(1);
    expect(users[0]?.role).toBe("admin");
    const r = await login(h, "root", password);
    expect(r.status).toBe(200);
    expect(r.json.mustChange).toBe(true);
    expect(r.json.user.role).toBe("admin");
  });

  it("jeder Start mit mustChange erzeugt ein neues Einmalpasswort, das alte ist ungültig; nach dem Wechsel nichts mehr", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const opts = { local: BASE, env: { QUINE_BOOTSTRAP_ADMIN: "root" }, config };
    const h1 = await setup(opts);
    const first = consolePassword(h1);
    const session = (await login(h1, "root", first)).json;
    await h1.quine.close();

    const h2 = await setup(opts);
    const second = consolePassword(h2);
    expect(h2.consoleOutput).toHaveLength(1);
    expect(second).not.toBe(first);
    expect((await login(h2, "root", first)).status).toBe(401);
    expect((await asSession(h2, session.sessionToken)("GET", "/api/me")).status).toBe(401); // Sitzungen des Bootstrap-Admins beendet
    const again = (await login(h2, "root", second)).json;
    expect((await asSession(h2, again.sessionToken)("POST", "/api/auth/local/password", { oldPassword: second, newPassword: NEW_PASSWORD })).status).toBe(204);
    await h2.quine.close();

    const h3 = await setup(opts);
    expect(h3.consoleOutput).toEqual([]);
    expect((await login(h3, "root", NEW_PASSWORD)).status).toBe(200);
    expect((await h3.quine.storage.auth?.users.list())?.length).toBe(1);
  });
});

describe("Aktivierung über plugins.json", () => {
  it.each([
    ["ohne Eintrag", undefined],
    ["enabled: false", { enabled: false }],
    ["leere Konfiguration", {}],
  ])("%s: das Plugin bleibt inaktiv", async (_name, entry) => {
    const info: string[] = [];
    const h = await setup({
      local: { ...(entry === undefined ? {} : { entry }), params: FAST },
      env: { QUINE_BOOTSTRAP_ADMIN: "root" },
      logger: { debug() {}, info: (m) => info.push(m), warn() {}, error() {} },
    });
    expect(h.quine.auth).toBeUndefined();
    expect(h.consoleOutput).toEqual([]);
    expect((await h.api<unknown[]>("GET", "/api/auth/providers")).json).toEqual([]);
    expect((await h.api("GET", "/api/projects")).status).toBe(200); // UI-Token gilt weiter
    expect(info.join("\n")).toContain("nicht aktiv");
  });

  it("mit enabled: true ist es aktiv und meldet kind form", async () => {
    const h = await setup({ local: BASE, env: { QUINE_BOOTSTRAP_ADMIN: "root" } });
    const providers = (await h.api<{ id: string; kind: string }[]>("GET", "/api/auth/providers")).json;
    expect(providers).toEqual([expect.objectContaining({ id: "local", kind: "form" })]);
    const start = await h.api<{ kind: string; fields: { name: string }[] }>("POST", "/api/auth/local/start", { callbackUrl: CB });
    expect(start.json.fields.map((f) => f.name)).toEqual(["login", "password"]);
  });
});

describe("Aussperr-Schutz: auth-local erst mit Admin wirksam", () => {
  const warn = (): { lines: string[]; logger: Logger } => {
    const lines: string[] = [];
    return { lines, logger: { debug() {}, info() {}, warn: (m) => void lines.push(m), error() {} } };
  };
  const diskConfig = (): { dataDir: string; dbPath: string } => {
    const dataDir = tempDir();
    return { dataDir, dbPath: join(dataDir, "quine.db") };
  };
  const PASSWORD = "ein-sehr-langes-passwort";

  it("eingeschaltet ohne Benutzer und ohne Bootstrap: unwirksam, UI-Token gilt, Hinweis in Log und Plugin-Liste", async () => {
    const { lines, logger } = warn();
    const h = await setup({ local: BASE, logger });
    expect(h.quine.auth).toBeUndefined();
    expect(h.quine.authSetup.pending).toEqual(["@quine/plugin-auth-local"]);
    expect(lines.some((l) => l.includes("eingeschaltet, aber noch kein Admin"))).toBe(true);
    expect((await h.api("GET", "/api/projects")).status).toBe(200); // UI-Token (Passwort-Modus) funktioniert weiter
    expect((await h.request("GET", "/api/projects")).status).toBe(401);
    const list = (await h.api<{ name: string; authStatus?: unknown }[]>("GET", "/api/plugins")).json;
    expect(list.find((p) => p.name === "@quine/plugin-auth-local")?.authStatus).toEqual({ enabled: true, effective: false, hasAdmin: false, bootstrapAdmin: false });
  });

  it("mit Bootstrap-Admin: Plugin wirksam, Einmalpasswort auf der Konsole", async () => {
    const { h, api } = await withAdmin();
    expect(h.quine.auth).toBeDefined();
    expect(h.consoleOutput.join("")).toContain("Einmalpasswort für root");
    const list = (await api<{ name: string; authStatus?: { effective: boolean } }[]>("GET", "/api/plugins")).json;
    expect(list.find((p) => p.name === "@quine/plugin-auth-local")?.authStatus?.effective).toBe(true);
  });

  it("erster Admin über die API: nach Neustart wirksam, Anmeldung ohne Passwortwechsel", async () => {
    const config = diskConfig();
    const opts = { local: BASE, config };
    const h1 = await setup(opts);
    const created = await h1.api<{ login: string; restartRequired: boolean }>("POST", "/api/plugins/@quine/plugin-auth-local/first-admin", { login: "Root", password: PASSWORD });
    expect(created.status).toBe(201);
    expect(created.json).toEqual({ login: "root", restartRequired: true });
    expect(JSON.stringify(created.json)).not.toContain(PASSWORD);
    expect(h1.quine.auth).toBeUndefined(); // erst nach dem Neustart
    await h1.quine.close();

    const h2 = await setup(opts);
    expect(h2.quine.auth).toBeDefined();
    const r = await login(h2, "root", PASSWORD);
    expect(r.status).toBe(200);
    expect(r.json.mustChange).not.toBe(true);
    expect(r.json.user.role).toBe("admin");
  });

  it("Passwort und Login werden geprüft (400), zweiter Aufruf 409, ohne Sitzung 401", async () => {
    const h = await setup({ local: BASE });
    const path = "/api/plugins/@quine/plugin-auth-local/first-admin";
    expect((await h.api("POST", path, { login: "root", password: "kurz" })).status).toBe(400);
    expect((await h.api("POST", path, { login: "böse name", password: PASSWORD })).status).toBe(400);
    expect((await h.request("POST", path, { login: "root", password: PASSWORD })).status).toBe(401);
    expect((await h.api("POST", path, { login: "root", password: PASSWORD })).status).toBe(201);
    expect((await h.api("POST", path, { login: "zweiter", password: PASSWORD })).status).toBe(409);
    expect((await h.quine.storage.auth?.users.list())?.length).toBe(1);
  });

  it("gleichzeitige Aufrufe ergeben genau einen Admin", async () => {
    const h = await setup({ local: BASE });
    const path = "/api/plugins/@quine/plugin-auth-local/first-admin";
    const results = await Promise.all(["a", "b", "c"].map((login) => h.api("POST", path, { login, password: PASSWORD })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    expect((await h.quine.storage.auth?.users.list({ role: "admin" }))?.length).toBe(1);
  });

  it("bei wirksamem Plugin lehnt der Endpunkt ab; Nicht-Admins dürfen ihn nicht", async () => {
    const { h, admin, api } = await withAdmin();
    const path = "/api/plugins/@quine/plugin-auth-local/first-admin";
    expect((await api("POST", path, { login: "zweiter", password: PASSWORD })).status).toBe(409);
    const bob = await createUser(api, "bob", "member");
    const session = (await login(h, "bob", bob.oneTimePassword)).json.sessionToken;
    expect(admin).toBeTruthy();
    expect((await asSession(h, session)("POST", path, { login: "x", password: PASSWORD })).status).toBe(403);
  });

  it.each([
    ["nur gesperrter Admin", { role: "admin" as const, disabled: true }],
    ["nur Nicht-Admin", { role: "member" as const, disabled: false }],
  ])("%s: Plugin bleibt unwirksam und der Endpunkt gesperrt", async (_name, user) => {
    const config = diskConfig();
    const opts = { local: BASE, config };
    const h1 = await setup(opts);
    await h1.quine.storage.auth?.users.insert({ id: "u1", displayName: "u", createdAt: new Date().toISOString(), ...user });
    await h1.quine.close();
    const h2 = await setup(opts);
    expect(h2.quine.auth).toBeUndefined();
    expect(h2.quine.authSetup.pending).toHaveLength(1);
    expect((await h2.api("POST", "/api/plugins/@quine/plugin-auth-local/first-admin", { login: "root", password: PASSWORD })).status).toBe(409);
  });
});
