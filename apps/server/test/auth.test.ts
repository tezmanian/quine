import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sourceOf } from "../src/app.js";
import type { Plan } from "@quine/plugin-sdk";
import { silentLogger } from "../src/log.js";
import { startQuine } from "../src/quine.js";
import type { TaskView } from "../src/views.js";
import { asSession, authFakeState, loginAs, pluginsDir, setup, tempDir, type Harness, type SetupOptions } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const SECRET = "geheimes-passwort-4711";
const DAY = 24 * 60 * 60_000;
const START = Date.parse("2026-12-07T10:00:00.000Z");

/** Server mit Fake-Auth-Plugin und einer Uhr, die der Test vorstellt. */
async function auth(options: SetupOptions = {}, accounts: Record<string, Record<string, unknown>> = {}): Promise<Harness & { clock: { ms: number } }> {
  const clock = { ms: START };
  const h = await setup({
    auth: { allowedUsers: ["ada", "bob", "carol"] },
    now: () => new Date(clock.ms),
    ...options,
    env: { QUINE_BOOTSTRAP_ADMIN: "ada", AUTH_FAKE_SECRET: SECRET, ...options.env },
  });
  Object.assign(authFakeState().accounts, {
    ada: { subject: "1", login: "Ada", name: "Ada Lovelace" },
    bob: { subject: "2", login: "bob", name: "Bob" },
    carol: { subject: "3", login: "carol" },
    eve: { subject: "4", login: "eve", name: "Eve" },
    ...accounts,
  });
  return Object.assign(h, { clock });
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

describe("Aktiv nur mit Secrets", () => {
  it("auth-Plugin ohne seine Secrets ist geladen, aber nicht aktiv: keine Anmeldung, die API bleibt wie ohne Plugin", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada", AUTH_FAKE_SECRET: "" } });
    expect(h.quine.host.get("@quine/plugin-auth-fake")).toBeDefined();
    expect(h.quine.auth).toBeUndefined();
    expect((await h.api("GET", "/api/projects")).status).toBe(200);
  });
});

describe("Anbieter und Anmeldung", () => {
  it("GET /api/auth/providers nennt id, Anzeigename und Art; ohne auth-Plugin ist die Liste leer", async () => {
    const h = await auth();
    const r = await asSession(h, undefined)("GET", "/api/auth/providers");
    expect(r.json).toEqual([{ id: "fake", displayName: "Fake-Anmeldung", kind: "redirect" }]);
    const plain = await setup();
    expect((await plain.api("GET", "/api/auth/providers")).json).toEqual([]);
    expect((await plain.api("POST", "/api/auth/fake/start", { callbackUrl: "https://x.test/cb" })).status).toBe(404);
  });

  it("Redirect: start liefert url und state, complete liefert Sitzungstoken, Ablauf und Benutzer", async () => {
    const h = await auth();
    const api = asSession(h, undefined);
    const started = await api<{ kind: string; url: string; state: string }>("POST", "/api/auth/fake/start", { callbackUrl: "https://quine.test/auth/callback/fake" });
    expect(started.json).toMatchObject({ kind: "redirect", url: expect.stringContaining(started.json.state) });
    const done = await api<{ sessionToken: string; expiresAt: string; user: { role: string; displayName: string } }>("POST", "/api/auth/fake/complete", {
      input: { code: "ada", state: started.json.state },
      callbackUrl: "https://quine.test/auth/callback/fake",
    });
    expect(done.status).toBe(200);
    expect(done.json.expiresAt).toBe(new Date(START + 7 * DAY).toISOString());
    expect(done.json.user).toMatchObject({ role: "admin", displayName: "Ada Lovelace" });
    expect(authFakeState().calls.find((c) => c["method"] === "complete")).toMatchObject({ expectedState: started.json.state });
  });

  it("Formular: start liefert Felder, complete prüft Benutzer und Passwort", async () => {
    const h = await auth({ auth: { variant: "form", allowedUsers: ["ada"] } });
    const started = await asSession(h, undefined)<{ kind: string; fields: unknown[] }>("POST", "/api/auth/fake/start", { callbackUrl: "https://quine.test/cb" });
    expect(started.json.kind).toBe("form");
    expect(started.json.fields).toHaveLength(2);
    expect((await asSession(h, undefined)("GET", "/api/auth/providers")).json).toEqual([{ id: "fake", displayName: "Fake-Anmeldung", kind: "form" }]);
    const ok = await loginAs(h, "ada", "form");
    expect(ok.status).toBe(200);
    expect(ok.json.user.role).toBe("admin");
  });

  it("die Anmeldung braucht das UI-Token", async () => {
    const h = await auth();
    expect((await h.request("GET", "/api/auth/providers")).status).toBe(401);
    expect((await h.request("POST", "/api/auth/fake/start", { callbackUrl: "https://x.test" })).status).toBe(401);
  });
});

describe("Erster Admin und neue Benutzer", () => {
  it("der Admin aus QUINE_BOOTSTRAP_ADMIN (ohne Beachtung der Schreibweise) wird Admin; weitere bekommen viewer", async () => {
    const h = await auth();
    const ada = await loginAs(h, "ada");
    expect(ada.json.user.role).toBe("admin");
    const bob = await loginAs(h, "bob");
    expect(bob.json.user.role).toBe("viewer");
    expect(await h.quine.storage.auth?.users.list()).toHaveLength(2);
  });

  it("QUINE_DEFAULT_ROLE bestimmt die Rolle neuer Benutzer", async () => {
    const h = await auth({ env: { QUINE_DEFAULT_ROLE: "member" } });
    await loginAs(h, "ada");
    expect((await loginAs(h, "bob")).json.user.role).toBe("member");
  });

  it("solange es keinen Benutzer gibt, kommt nur der Bootstrap-Admin herein, auch wenn andere freigegeben sind", async () => {
    const h = await auth();
    const bob = await loginAs(h, "bob");
    expect(bob.status).toBe(403);
    expect(bob.json).toMatchObject({ error: { message: expect.stringContaining("QUINE_BOOTSTRAP_ADMIN") } });
    expect(await h.quine.storage.auth?.users.list()).toHaveLength(0);
    expect((await loginAs(h, "ada")).status).toBe(200);
  });

  it("der Bootstrap-Admin wird nur der erste: wer ihn später neu anlegt, bekommt die Standardrolle", async () => {
    const h = await auth({ auth: { allowedUsers: ["bob"] } }, { ada2: { subject: "9", login: "ada", name: "Ada zwei" } });
    await loginAs(h, "ada"); // erster Benutzer
    const second = await loginAs(h, "ada2");
    expect(second.json.user.role).toBe("viewer");
  });

  it("ohne QUINE_BOOTSTRAP_ADMIN und ohne Admin wird das Plugin nicht wirksam (Aussperr-Schutz); die Passwort-Anmeldung bleibt", async () => {
    const h = await auth({ env: { QUINE_BOOTSTRAP_ADMIN: "" } });
    expect(h.quine.auth).toBeUndefined();
    expect(h.quine.authSetup.pending).toEqual(["@quine/plugin-auth-fake"]);
    expect((await h.api("GET", "/api/projects")).status).toBe(200);
  });

  it("zwei gleichzeitige erste Anmeldungen legen nur einen Admin an", async () => {
    const h = await auth({ auth: { allowedUsers: ["ada", "bob"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    await Promise.all([loginAs(h, "ada"), loginAs(h, "ada")]);
    const users = (await h.quine.storage.auth?.users.list()) ?? [];
    expect(users).toHaveLength(1);
    expect(users[0]?.role).toBe("admin");
  });

  it("dieselbe Identität ist derselbe Benutzer; der Login-Name wird aktualisiert, der Anzeigename bleibt", async () => {
    const h = await auth();
    const first = await loginAs(h, "ada");
    authFakeState().accounts["ada"] = { subject: "1", login: "ADA", name: "Anderer Name" };
    const second = await loginAs(h, "ada");
    expect(second.json.user.id).toBe(first.json.user.id);
    expect(second.json.user.displayName).toBe("Ada Lovelace");
    expect((await h.quine.storage.auth?.identities.list())?.map((i) => i.login)).toEqual(["ADA"]);
  });
});

describe("Freigaberegeln", () => {
  it("allowedUsers: nur freigegebene Login-Namen (Groß-/Kleinschreibung egal)", async () => {
    const h = await auth({ auth: { allowedUsers: ["ADA", "bob"] } });
    await loginAs(h, "ada");
    expect((await loginAs(h, "bob")).status).toBe(200);
    const eve = await loginAs(h, "eve");
    expect(eve.status).toBe(403);
    expect(eve.json).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("nicht zur Anmeldung freigegeben") } });
  });

  it("allowedGroups: ein Treffer in den Gruppen genügt", async () => {
    const h = await auth(
      { auth: { allowedUsers: [], allowedGroups: ["Acme"] } },
      { dora: { subject: "5", login: "dora", groups: ["acme", "andere"] }, eve: { subject: "4", login: "eve", groups: ["fremd"] } },
    );
    await loginAs(h, "ada"); // Bootstrap, auch ohne Regel
    expect((await loginAs(h, "dora")).status).toBe(200);
    expect((await loginAs(h, "eve")).status).toBe(403);
  });

  it("beides leer: niemand außer dem Bootstrap-Admin; der Start sagt, warum", async () => {
    const h = await auth({ auth: { allowedUsers: [], allowedGroups: [] } });
    expect((await loginAs(h, "ada")).status).toBe(200);
    expect((await loginAs(h, "bob")).status).toBe(403);
    // Ohne Bootstrap-Variable: niemand
    const dataDir = tempDir();
    const strictOptions = { auth: { allowedUsers: [], allowedGroups: [] }, env: { QUINE_BOOTSTRAP_ADMIN: "" }, config: { dataDir, dbPath: join(dataDir, "quine.db") } };
    const seed = await auth(strictOptions);
    await seed.quine.storage.auth?.users.insert({ id: "u1", displayName: "x", role: "admin", disabled: false, createdAt: "2026-12-07T00:00:00.000Z" });
    await seed.quine.close();
    const strict = await auth(strictOptions);
    const r = await asSession(strict, undefined)<{ error: { code: string } }>("POST", "/api/auth/fake/start", { callbackUrl: "https://x.test/cb" });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("nobody_allowed");
  });
});

describe("Sitzungen", () => {
  it("speichert nur den SHA-256 des Tokens, nie das Token", async () => {
    const h = await auth();
    const { sessionToken } = (await loginAs(h, "ada")).json;
    const sessions = (await h.quine.storage.auth?.sessions.list()) ?? [];
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.tokenHash).toBe(sha(sessionToken));
    expect(JSON.stringify(sessions)).not.toContain(sessionToken);
    expect(JSON.stringify(await h.quine.storage.auth?.states.list())).not.toContain(sessionToken);
  });

  it("läuft nach 7 Tagen ab", async () => {
    const h = await auth();
    const { sessionToken } = (await loginAs(h, "ada")).json;
    const api = asSession(h, sessionToken);
    h.clock.ms = START + 7 * DAY - 1;
    expect((await api("GET", "/api/me")).status).toBe(200);
    // Das Zugreifen hat die Sitzung erneuert; ohne Zugriff läuft sie ab
    const second = (await loginAs(h, "bob")).json.sessionToken;
    h.clock.ms += 7 * DAY;
    expect((await asSession(h, second)("GET", "/api/me")).status).toBe(401);
  });

  it("wird bei Benutzung gleitend erneuert, aber höchstens 30 Tage nach dem Anlegen", async () => {
    const h = await auth();
    const { sessionToken } = (await loginAs(h, "ada")).json;
    const api = asSession(h, sessionToken);
    const expires = async (): Promise<number> => Date.parse((await h.quine.storage.auth?.sessions.list())?.[0]?.expiresAt ?? "");
    h.clock.ms = START + 3 * DAY;
    expect((await api("GET", "/api/me")).status).toBe(200);
    expect(await expires()).toBe(START + 10 * DAY);
    for (const day of [9, 15, 21, 27]) {
      h.clock.ms = START + day * DAY;
      expect((await api("GET", "/api/me")).status).toBe(200);
    }
    expect(await expires()).toBe(START + 30 * DAY); // gedeckelt (27 + 7 = 34 > 30)
    h.clock.ms = START + 30 * DAY - 1;
    expect((await api("GET", "/api/me")).status).toBe(200);
    h.clock.ms = START + 30 * DAY;
    expect((await api("GET", "/api/me")).status).toBe(401);
  });

  it("Abmelden macht die Sitzung ungültig; andere Sitzungen bleiben", async () => {
    const h = await auth();
    const a = (await loginAs(h, "ada")).json.sessionToken;
    const b = (await loginAs(h, "ada")).json.sessionToken;
    expect((await asSession(h, a)("POST", "/api/auth/logout")).status).toBe(204);
    expect((await asSession(h, a)("GET", "/api/me")).status).toBe(401);
    expect((await asSession(h, b)("GET", "/api/me")).status).toBe(200);
  });

  it("ein gesperrter Benutzer verliert sofort alle Sitzungen und kann sich nicht neu anmelden", async () => {
    const h = await auth();
    const admin = asSession(h, (await loginAs(h, "ada")).json.sessionToken);
    const first = await loginAs(h, "bob");
    const second = await loginAs(h, "bob");
    const bobId = first.json.user.id;
    const patched = await admin("PATCH", `/api/users/${bobId}`, { disabled: true });
    expect(patched.status).toBe(200);
    expect((await asSession(h, first.json.sessionToken)("GET", "/api/me")).status).toBe(401);
    expect((await asSession(h, second.json.sessionToken)("GET", "/api/me")).status).toBe(401);
    expect(await h.quine.storage.auth?.sessions.list({ userId: bobId })).toHaveLength(0);
    const again = await loginAs(h, "bob");
    expect(again.status).toBe(403);
    expect(again.json).toMatchObject({ error: { message: expect.stringContaining("gesperrt") } });
  });

  it("eine Rolle gilt sofort bei der nächsten Anfrage", async () => {
    const h = await auth();
    const admin = asSession(h, (await loginAs(h, "ada")).json.sessionToken);
    const bob = await loginAs(h, "bob");
    const asBob = asSession(h, bob.json.sessionToken);
    expect((await asBob("POST", "/api/tasks", {})).status).toBe(403);
    await admin("PATCH", `/api/users/${bob.json.user.id}`, { role: "member" });
    expect((await asBob("POST", "/api/tasks", {})).status).toBe(400); // Rolle reicht, der Body nicht
  });
});

describe("state (Schutz gegen CSRF)", () => {
  const cb = "https://quine.test/auth/callback/fake";

  it("ist einmalig nutzbar", async () => {
    const h = await auth();
    const api = asSession(h, undefined);
    const { json } = await api<{ state: string }>("POST", "/api/auth/fake/start", { callbackUrl: cb });
    const body = { input: { code: "ada", state: json.state }, callbackUrl: cb };
    expect((await api("POST", "/api/auth/fake/complete", body)).status).toBe(200);
    expect((await api("POST", "/api/auth/fake/complete", body)).status).toBe(401);
  });

  it("gilt 10 Minuten", async () => {
    const h = await auth();
    const api = asSession(h, undefined);
    const { json } = await api<{ state: string }>("POST", "/api/auth/fake/start", { callbackUrl: cb });
    h.clock.ms = START + 10 * 60_000;
    expect((await api("POST", "/api/auth/fake/complete", { input: { code: "ada", state: json.state }, callbackUrl: cb })).status).toBe(401);
    const fresh = await api<{ state: string }>("POST", "/api/auth/fake/start", { callbackUrl: cb });
    h.clock.ms += 10 * 60_000 - 1;
    expect((await api("POST", "/api/auth/fake/complete", { input: { code: "ada", state: fresh.json.state }, callbackUrl: cb })).status).toBe(200);
  });

  it("fremder, fehlender oder zu einem anderen Anbieter gehörender state: 401", async () => {
    const h = await auth();
    const api = asSession(h, undefined);
    await h.quine.storage.auth?.states.insert({ id: "s-x", state: "state-fuer-anderen-anbieter", provider: "anderer", expiresAt: new Date(START + DAY).toISOString() });
    for (const input of [{ code: "ada", state: "ausgedacht" }, { code: "ada" }, { code: "ada", state: "state-fuer-anderen-anbieter" }, { code: "ada", state: "" }]) {
      const r = await api<{ error: { message: string } }>("POST", "/api/auth/fake/complete", { input, callbackUrl: cb });
      expect([input, r.status]).toEqual([input, 401]);
      expect(r.json.error.message).toMatch(/^Anmeldung fehlgeschlagen/);
    }
    expect(await h.quine.storage.auth?.users.list()).toHaveLength(0);
  });

  it("ein state wird nur gespeichert, wenn der Anbieter einen liefert (Formular: keiner)", async () => {
    const h = await auth({ auth: { variant: "form" } });
    await asSession(h, undefined)("POST", "/api/auth/fake/start", { callbackUrl: cb });
    expect(await h.quine.storage.auth?.states.list()).toHaveLength(0);
  });
});

describe("Fehler des Plugins", () => {
  const cb = "https://quine.test/auth/callback/fake";
  const login = async (h: Harness, input: Record<string, string>): Promise<{ status: number; message: string }> => {
    const api = asSession(h, undefined);
    const { json } = await api<{ state: string }>("POST", "/api/auth/fake/start", { callbackUrl: cb });
    const r = await api<{ error: { code: string; message: string } }>("POST", "/api/auth/fake/complete", { input: { ...input, state: json.state }, callbackUrl: cb });
    return { status: r.status, message: r.json.error?.message ?? "" };
  };

  it("mehrzeilig, mit Secret und Code: 401, nur die erste Zeile, geschwärzt", async () => {
    const h = await auth();
    authFakeState().completeError = `Code mein-geheimer-code abgelehnt, Token ${SECRET}\n    at irgendwas (datei.js:1:1)`;
    const r = await login(h, { code: "mein-geheimer-code" });
    expect(r.status).toBe(401);
    expect(r.message).toBe("Anmeldung fehlgeschlagen: Code *** abgelehnt, Token ***");
    expect(r.message).not.toContain("at irgendwas");
  });

  it("lange Meldungen werden auf 300 Zeichen gekürzt", async () => {
    const h = await auth();
    authFakeState().completeError = "x".repeat(2000);
    const r = await login(h, { code: "ada" });
    expect(r.status).toBe(401);
    expect(r.message.replace("Anmeldung fehlgeschlagen: ", "").length).toBeLessThanOrEqual(300);
  });

  it("Formular: falsches Passwort = 401, Meldung ohne Secret und Stacktrace", async () => {
    const h = await auth({ auth: { variant: "form", allowedUsers: ["ada"] } });
    const r = await asSession(h, undefined)<{ error: { message: string } }>("POST", "/api/auth/fake/complete", {
      input: { user: "ada", password: "geraten-1234" },
      callbackUrl: cb,
    });
    expect(r.status).toBe(401);
    expect(r.json.error.message).toBe("Anmeldung fehlgeschlagen: Benutzer oder Passwort falsch (intern: ***)");
  });

  it("ein Fehler in start ist ebenfalls 401", async () => {
    const h = await auth();
    authFakeState().startError = `Anbieter nicht erreichbar ${SECRET}\nzweite Zeile`;
    const r = await asSession(h, undefined)<{ error: { message: string } }>("POST", "/api/auth/fake/start", { callbackUrl: cb });
    expect(r.status).toBe(401);
    expect(r.json.error.message).toBe("Anmeldung fehlgeschlagen: Anbieter nicht erreichbar ***");
  });

  it("eine Identität eines anderen Anbieters wird abgewiesen", async () => {
    const h = await auth({}, { ada: { provider: "anderer", subject: "1", login: "ada" } });
    expect((await login(h, { code: "ada" })).status).toBe(401);
  });

  it("Fehlversuche warten zunehmend länger und werden bei Erfolg zurückgesetzt", async () => {
    const h = await auth({ config: { authFailDelayMs: 40 } });
    const api = asSession(h, undefined);
    const failing = async (): Promise<number> => {
      const t = Date.now();
      await api("POST", "/api/auth/fake/complete", { input: { code: "ada", state: "falsch" }, callbackUrl: cb });
      return Date.now() - t;
    };
    expect(await failing()).toBeGreaterThanOrEqual(35);
    expect(await failing()).toBeGreaterThanOrEqual(75);
  });
});

describe("Start ohne Unterstützung im Storage", () => {
  it("ein aktives auth-Plugin ohne StorageProvider.auth ist ein Startfehler mit klarer Meldung", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quine-auth-startup-"));
    try {
      const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "plugins");
      cpSync(join(fixtures, "storage-fake"), join(dir, "storage-fake"), { recursive: true });
      cpSync(join(fixtures, "auth-fake"), join(dir, "auth-fake"), { recursive: true });
      const dataDir = tempDir();
      writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ "@quine/plugin-auth-fake": { allowedUsers: ["ada"] } }));
      await expect(
        startQuine({ env: { QUINE_DATA_DIR: dataDir, QUINE_PLUGINS_DIR: dir, AUTH_FAKE_SECRET: SECRET }, logger: silentLogger, pluginLogger: () => silentLogger }),
      ).rejects.toThrow(/Das auth-Plugin @quine\/plugin-auth-fake braucht ein Storage-Plugin mit auth-Unterstützung \(StorageProvider\.auth\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("UI-Token, Sitzung, /api/me", () => {
  it("nur das UI-Token: Akteur system mit Rolle admin", async () => {
    const h = await auth();
    const me = await asSession(h, undefined)<{ id: string; role: string }>("GET", "/api/me");
    expect(me.json).toMatchObject({ id: "system", role: "admin" });
    expect((await asSession(h, undefined)("GET", "/api/users")).status).toBe(200);
  });

  it("ohne UI-Token (Bearer) und ohne Sitzung: 401", async () => {
    const h = await auth();
    expect((await h.request("GET", "/api/me")).status).toBe(401);
    expect((await h.request("GET", "/api/projects", undefined, { "x-quine-session": "irgendwas" })).status).toBe(401);
  });

  it("ungültige oder abgelaufene Sitzung: 401, kein Rückfall auf system", async () => {
    const h = await auth();
    await loginAs(h, "ada");
    const { sessionToken } = (await loginAs(h, "bob")).json;
    for (const token of ["ungueltig", sessionToken + "x", " "]) {
      const r = await asSession(h, token)("GET", "/api/projects");
      expect([token, r.status]).toEqual([token, 401]); // auch ein leerer Header fällt nicht auf system zurück
    }
    h.clock.ms = START + 8 * DAY;
    expect((await asSession(h, sessionToken)("POST", "/api/tasks", {})).status).toBe(401);
  });

  it("die Sitzung gilt, auch wenn das UI-Token fehlt oder falsch ist, nicht", async () => {
    const h = await auth();
    await loginAs(h, "ada");
    const { sessionToken } = (await loginAs(h, "bob")).json;
    expect((await h.request("GET", "/api/me", undefined, { "x-quine-session": sessionToken })).status).toBe(401);
  });

  it("GET /api/me liefert den Benutzer mit Rolle", async () => {
    const h = await auth();
    const { sessionToken, user } = (await loginAs(h, "ada")).json;
    const me = await asSession(h, sessionToken)<Record<string, unknown>>("GET", "/api/me");
    expect(me.json).toMatchObject({ id: user.id, role: "admin", displayName: "Ada Lovelace", disabled: false });
    expect(JSON.stringify(me.json)).not.toContain(sessionToken);
  });

  it("ohne auth-Plugin: /api/me ist system/admin, /api/users gibt es nicht, X-Quine-Session wird ignoriert", async () => {
    const h = await setup();
    expect((await h.api("GET", "/api/me")).json).toMatchObject({ id: "system", displayName: "system", role: "admin" });
    expect((await h.api("GET", "/api/users")).status).toBe(404);
    expect((await h.request("GET", "/api/projects", undefined, { "x-quine-session": "egal" })).status).toBe(200);
  });
});

describe("Benutzerverwaltung", () => {
  it("GET /api/users: nur admin; mit Identitäten", async () => {
    const h = await auth();
    const admin = asSession(h, (await loginAs(h, "ada")).json.sessionToken);
    await loginAs(h, "bob");
    const list = await admin<{ displayName: string; identities: { login: string }[] }[]>("GET", "/api/users");
    expect(list.status).toBe(200);
    expect(list.json.map((u) => u.displayName).sort()).toEqual(["Ada Lovelace", "Bob"]);
    expect(list.json.find((u) => u.displayName === "Bob")?.identities).toEqual([{ provider: "fake", login: "bob" }]);
    const viewer = asSession(h, (await loginAs(h, "carol")).json.sessionToken);
    expect((await viewer("GET", "/api/users")).status).toBe(403);
  });

  it("GET /api/users/names: für jede Rolle, nur id/displayName/avatarUrl, gesperrte bleiben sichtbar; ohne Sitzung 401", async () => {
    const h = await auth();
    const admin = asSession(h, (await loginAs(h, "ada")).json.sessionToken);
    const bob = (await loginAs(h, "bob")).json.user.id;
    const viewerToken = (await loginAs(h, "carol")).json.sessionToken;
    await admin("PATCH", `/api/users/${bob}`, { disabled: true });
    const names = await asSession(h, viewerToken)<Record<string, unknown>[]>("GET", "/api/users/names");
    expect(names.status).toBe(200);
    expect(names.json.map((u) => u["displayName"]).sort()).toEqual(["Ada Lovelace", "Bob", "carol"].sort());
    for (const u of names.json) {
      expect(Object.keys(u).every((k) => ["id", "displayName", "avatarUrl"].includes(k))).toBe(true);
      expect(u).not.toHaveProperty("role");
      expect(u).not.toHaveProperty("disabled");
    }
    expect((await asSession(h, "ungueltig")("GET", "/api/users/names")).status).toBe(401);
  });

  it("ohne auth-Plugin liefert /api/users/names eine leere Liste", async () => {
    const h = await setup();
    expect((await h.api("GET", "/api/users/names")).json).toEqual([]);
  });

  it("PATCH /api/users/:id: Rolle, Sperre, Anzeigename; ungültige Werte 400; unbekannter Benutzer 404", async () => {
    const h = await auth();
    const admin = asSession(h, (await loginAs(h, "ada")).json.sessionToken);
    const bob = (await loginAs(h, "bob")).json.user.id;
    expect((await admin("PATCH", `/api/users/${bob}`, { role: "member", displayName: "Robert" })).json).toMatchObject({ role: "member", displayName: "Robert" });
    expect((await admin("PATCH", `/api/users/${bob}`, { role: "chef" })).status).toBe(400);
    expect((await admin("PATCH", `/api/users/${bob}`, { passwort: "x" })).status).toBe(400);
    expect((await admin("PATCH", "/api/users/gibt-es-nicht", { role: "admin" })).status).toBe(404);
    const viewerToken = (await loginAs(h, "carol")).json.sessionToken;
    expect((await asSession(h, viewerToken)("PATCH", `/api/users/${bob}`, { role: "admin" })).status).toBe(403);
  });

  it("der letzte aktive Admin lässt sich weder herabstufen noch sperren; mit einem zweiten Admin geht es", async () => {
    const h = await auth();
    const ada = (await loginAs(h, "ada")).json;
    const admin = asSession(h, ada.sessionToken);
    for (const patch of [{ role: "member" }, { disabled: true }]) {
      const r = await admin<{ error: { code: string } }>("PATCH", `/api/users/${ada.user.id}`, patch);
      expect([patch, r.status, r.json.error.code]).toEqual([patch, 409, "last_admin"]);
    }
    const bob = (await loginAs(h, "bob")).json.user.id;
    await admin("PATCH", `/api/users/${bob}`, { role: "admin" });
    expect((await admin("PATCH", `/api/users/${ada.user.id}`, { role: "member" })).status).toBe(200);
    // jetzt ist bob der letzte
    expect((await asSession(h, undefined)("PATCH", `/api/users/${bob}`, { disabled: true })).status).toBe(409);
  });
});

describe("createdBy und Freigabe", () => {
  it("Aufgabe: createdBy ist die Benutzer-ID bzw. system; die Ansicht trägt den Anzeigenamen", async () => {
    const h = await auth();
    const project = await h.project();
    const bobLogin = await loginAs(h, "ada");
    const created = await asSession(h, bobLogin.json.sessionToken)<TaskView>("POST", "/api/tasks", { projectId: project.id, title: "Von Ada" });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ createdBy: bobLogin.json.user.id, createdByName: "Ada Lovelace" });
    const bySystem = await asSession(h, undefined)<TaskView>("POST", "/api/tasks", { projectId: project.id, title: "Vom System" });
    expect(bySystem.json.createdBy).toBe("system");
    expect(bySystem.json.createdByName).toBeUndefined();
    expect((await h.quine.storage.tasks.get(created.json.id))?.createdBy).toBe(bobLogin.json.user.id);
  });

  it("Freigabe und Ablehnung: approval.by ist der Benutzer aus der Sitzung; das Feld by im Body zählt nicht", async () => {
    const h = await auth();
    const project = await h.project();
    const admin = (await loginAs(h, "ada")).json;
    const api = asSession(h, admin.sessionToken);
    const t1 = await h.task(project.id);
    const { plan: p1 } = await h.planned(t1.id);
    const approved = await api<{ plan: Plan }>("POST", `/api/plans/${p1?.id}/approve`, { by: "jemand-anderes" });
    expect(approved.status).toBe(200);
    expect(approved.json.plan.approval).toMatchObject({ by: admin.user.id, decision: "approved" });

    const t3 = await h.task(project.id);
    const { plan: p3 } = await h.planned(t3.id);
    const bySystem = await asSession(h, undefined)<{ plan: Plan }>("POST", `/api/plans/${p3?.id}/approve`, { by: "jemand-anderes" });
    expect(bySystem.json.plan.approval?.by).toBe("system");

    const t2 = await h.task(project.id);
    const { plan: p2 } = await h.planned(t2.id);
    const rejected = await api<{ plan: Plan }>("POST", `/api/plans/${p2?.id}/reject`, { by: "jemand-anderes", comment: "nein" });
    expect(rejected.json.plan.approval).toMatchObject({ by: admin.user.id, decision: "rejected" });
  });

  it("ohne auth-Plugin: by kommt aus dem Body (Standard operator), createdBy ist system", async () => {
    const h = await setup();
    const project = await h.project();
    const t = await h.task(project.id);
    expect(t.createdBy).toBe("system");
    const { plan } = await h.planned(t.id);
    const r = await h.api<{ plan: Plan }>("POST", `/api/plans/${plan?.id}/approve`, { by: "alice" });
    expect(r.json.plan.approval?.by).toBe("alice");
    const t2 = await h.task(project.id);
    const { plan: plan2 } = await h.planned(t2.id);
    expect((await h.api<{ plan: Plan }>("POST", `/api/plans/${plan2?.id}/approve`, {})).json.plan.approval?.by).toBe("operator");
  });
});

// ---------------------------------------------------------------------------
// Teil 2: kind als Feld, Abmelden löscht, Aufräumen, Fehlversuche, X-Forwarded-For
// ---------------------------------------------------------------------------

describe("kind als Feld des Anbieters", () => {
  it("GET /api/auth/providers liefert kind, ohne start aufzurufen (redirect und form)", async () => {
    for (const variant of ["redirect", "form"] as const) {
      const h = await auth({ auth: { variant, allowedUsers: ["ada"] } });
      authFakeState().calls.length = 0;
      const r = await asSession(h, undefined)("GET", "/api/auth/providers");
      expect(r.json).toEqual([{ id: "fake", displayName: "Fake-Anmeldung", kind: variant }]);
      expect(authFakeState().calls).toEqual([]);
    }
  });

  it("start wird nur für den echten Anmeldevorgang gerufen (auch beim Anmelden selbst genau einmal)", async () => {
    const h = await auth();
    authFakeState().calls.length = 0;
    await loginAs(h, "ada");
    expect(authFakeState().calls.map((c) => (c as { method: string }).method)).toEqual(["start", "complete"]);
  });

  it("ein auth-Plugin ohne gültiges kind ist ein Startfehler mit klarer Meldung", async () => {
    const dir = pluginsDir(true);
    const file = join(dir, "auth-fake", "index.js");
    const { readFileSync } = await import("node:fs");
    writeFileSync(file, readFileSync(file, "utf8").replace(/kind: variant === "form" \? "form" : "redirect",/, ""));
    await expect(
      startQuine({
        env: { QUINE_DATA_DIR: tempDir(), QUINE_PLUGINS_DIR: dir, AUTH_FAKE_SECRET: SECRET, QUINE_UI_TOKEN: "t" },
        config: { dbPath: ":memory:" },
        logger: silentLogger,
        pluginLogger: () => silentLogger,
      }),
    ).rejects.toThrow(/kein gültiges kind/);
  });
});

describe("Abmelden und Aufräumen", () => {
  it("Abmelden löscht die Sitzung (Zeile weg), das Token danach 401; auch eine abgelaufene Sitzung wird gelöscht", async () => {
    const h = await auth();
    const a = (await loginAs(h, "ada")).json.sessionToken;
    const b = (await loginAs(h, "bob")).json.sessionToken;
    expect(await h.quine.storage.auth?.sessions.list()).toHaveLength(2);
    expect((await asSession(h, a)("POST", "/api/auth/logout")).status).toBe(204);
    expect(await h.quine.storage.auth?.findSessionByHash(sha(a))).toBeUndefined();
    expect(await h.quine.storage.auth?.sessions.list()).toHaveLength(1);
    expect((await asSession(h, a)("GET", "/api/me")).status).toBe(401);
    h.clock.ms += 8 * DAY; // b ist abgelaufen
    await h.quine.auth?.logout(b);
    expect(await h.quine.storage.auth?.sessions.list()).toHaveLength(0);
  });

  it("cleanup entfernt abgelaufene Sitzungen und States, gültige bleiben (feste Uhr)", async () => {
    const h = await auth();
    await loginAs(h, "ada"); // läuft nach 7 Tagen ab
    await asSession(h, undefined)("POST", "/api/auth/fake/start", { callbackUrl: "https://quine.test/auth/callback/fake" }); // State: 10 Minuten
    expect(await h.quine.storage.auth?.states.list()).toHaveLength(1);
    await h.quine.authMaintenance?.cleanup();
    expect(await h.quine.storage.auth?.sessions.list()).toHaveLength(1);
    expect(await h.quine.storage.auth?.states.list()).toHaveLength(1);
    h.clock.ms = START + 11 * 60_000;
    await h.quine.authMaintenance?.cleanup();
    expect(await h.quine.storage.auth?.states.list()).toHaveLength(0);
    expect(await h.quine.storage.auth?.sessions.list()).toHaveLength(1);
    h.clock.ms = START + 7 * DAY;
    await h.quine.authMaintenance?.cleanup();
    expect(await h.quine.storage.auth?.sessions.list()).toHaveLength(0);
  });

  it("ein Fehler beim Aufräumen wirft nicht, sondern wird als server.error gemeldet", async () => {
    const h = await auth();
    vi.spyOn(h.quine.auth as NonNullable<typeof h.quine.auth>, "cleanup").mockRejectedValue(new Error("Platte voll"));
    await expect(h.quine.authMaintenance?.cleanup()).resolves.toBeUndefined();
    expect(h.events.some((e) => e.type === "server.error" && e.source === "auth-cleanup")).toBe(true);
  });
});

describe("Fehlversuche: Zähler je Quelle, Benutzername und Identität", () => {
  const cb = "https://quine.test/auth/callback/fake";
  const BASE = 1000;
  const real = globalThis.setTimeout;
  let delays: number[] = [];

  /** Fängt die Wartezeiten ab (Vielfache von 1000 ms) und läuft sofort weiter: schnell und ohne Zeitmessung. */
  const captureDelays = (): void => {
    delays = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === "number" && ms >= BASE && ms % BASE === 0) {
        delays.push(ms);
        return real(fn, 0, ...args);
      }
      return real(fn, ms, ...args);
    }) as typeof setTimeout);
  };
  afterEach(() => vi.restoreAllMocks());

  const complete = (h: Harness, input: Record<string, string>, xff?: string, provider = "fake") =>
    h.request<{ error?: { message: string } }>("POST", `/api/auth/${provider}/complete`, { input, callbackUrl: cb }, {
      authorization: `Bearer ${h.quine.config.uiToken}`,
      ...(xff === undefined ? {} : { "x-forwarded-for": xff }),
    });
  const redirectFail = async (h: Harness, xff?: string, code = "nope"): Promise<number> => {
    const { json } = await asSession(h, undefined)<{ state: string }>("POST", "/api/auth/fake/start", { callbackUrl: cb });
    return (await complete(h, { code, state: json.state }, xff)).status;
  };

  it("je Benutzername (Formular): wächst auch bei wechselnder Quelle, höchstens 5 s, kein Sperre: richtiger Login klappt", async () => {
    const h = await auth({ auth: { variant: "form", allowedUsers: ["ada", "bob"] }, config: { authFailDelayMs: BASE, trustProxy: true } });
    await loginAs(h, "ada", "form"); // der Bootstrap-Admin zuerst; sonst kommt niemand sonst herein
    captureDelays();
    for (let i = 1; i <= 7; i += 1) expect((await complete(h, { user: "Bob", password: "falsch" }, `203.0.113.${i}`)).status).toBe(401);
    expect(delays).toEqual([1000, 2000, 3000, 4000, 5000, 5000, 5000]); // Maximum 5 s
    // Anderer Name, andere Quelle: fängt bei 1 an
    delays.length = 0;
    await complete(h, { user: "carol", password: "falsch" }, "198.51.100.1");
    expect(delays).toEqual([1000]);
    // Richtiger Login geht trotz der Fehlversuche durch, ohne Wartezeit
    delays.length = 0;
    const ok = await complete(h, { user: "bob", password: "pw-bob" }, "192.0.2.9");
    expect(ok.status).toBe(200);
    expect(delays).toEqual([]);
    // Erfolg löscht den Zähler des Namens
    await complete(h, { user: "bob", password: "falsch" }, "192.0.2.10");
    expect(delays).toEqual([1000]);
  });

  it("Name wird kleingeschrieben und auf 100 Zeichen gekürzt: dieselbe Zählung", async () => {
    const h = await auth({ auth: { variant: "form", allowedUsers: ["ada"] }, config: { authFailDelayMs: BASE, trustProxy: true } });
    captureDelays();
    const long = "x".repeat(150);
    await complete(h, { user: long, password: "falsch" }, "203.0.113.1");
    await complete(h, { username: `${long.toUpperCase()}y`, password: "falsch" }, "203.0.113.2");
    expect(delays).toEqual([1000, 2000]);
  });

  it("je Identität: ein Konto, das angemeldet ist, aber nicht freigegeben wird (403), zählt auch bei wechselnder Quelle", async () => {
    const h = await auth({ auth: { allowedUsers: ["ada"] }, config: { authFailDelayMs: BASE, trustProxy: true } });
    captureDelays();
    for (let i = 1; i <= 3; i += 1) expect(await redirectFail(h, `203.0.113.${i}`, "eve")).toBe(403);
    expect(delays).toEqual([1000, 2000, 3000]);
  });

  it("je Quelle: mit QUINE_TRUST_PROXY=1 zählt der erste Wert von X-Forwarded-For, wechselnde Quellen zählen getrennt", async () => {
    const h = await auth({ config: { authFailDelayMs: BASE, trustProxy: true } });
    captureDelays();
    await redirectFail(h, "203.0.113.1, 10.0.0.1");
    await redirectFail(h, "203.0.113.1, 10.9.9.9"); // gleiche Quelle
    await redirectFail(h, "203.0.113.2");
    expect(delays).toEqual([1000, 2000, 1000]);
  });

  it("ohne QUINE_TRUST_PROXY wird ein gefälschtes X-Forwarded-For ignoriert: alle teilen sich die Socket-Quelle", async () => {
    const h = await auth({ config: { authFailDelayMs: BASE } });
    expect(h.quine.config.trustProxy).toBe(false);
    captureDelays();
    await redirectFail(h, "203.0.113.1");
    await redirectFail(h, "203.0.113.2");
    await redirectFail(h);
    expect(delays).toEqual([1000, 2000, 3000]);
  });

  it("sourceOf: Header nur mit trustProxy, leer oder keine IP: Socket-Adresse", () => {
    expect(sourceOf("203.0.113.1, 10.0.0.1", "127.0.0.1", true)).toBe("203.0.113.1");
    expect(sourceOf("2001:db8::1", "127.0.0.1", true)).toBe("2001:db8::1");
    expect(sourceOf("203.0.113.1", "127.0.0.1", false)).toBe("127.0.0.1");
    expect(sourceOf(undefined, "127.0.0.1", true)).toBe("127.0.0.1");
    expect(sourceOf("", "127.0.0.1", true)).toBe("127.0.0.1");
    expect(sourceOf("kein-ip, 1.2.3.4", "127.0.0.1", true)).toBe("127.0.0.1");
    expect(sourceOf(undefined, undefined, false)).toBe("-");
  });

  it("Speicher ist begrenzt: höchstens 1000 Einträge, Einträge älter als 1 h entfallen", async () => {
    const h = await auth({ auth: { variant: "form", allowedUsers: ["ada"] }, config: { authFailDelayMs: 0 } });
    const service = h.quine.auth as NonNullable<typeof h.quine.auth>;
    for (let i = 0; i < 1100; i += 1) await complete(h, { user: `name-${i}`, password: "x" });
    expect(service.failureEntries).toBeLessThanOrEqual(1000);
    expect(service.failureEntries).toBeGreaterThan(900);
    h.clock.ms += 3_600_001;
    await complete(h, { user: "neu", password: "x" });
    expect(service.failureEntries).toBe(2); // der neue Name und die Quelle
  });
});
