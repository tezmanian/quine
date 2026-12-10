import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { AuthState, Session, User, UserCredential, UserIdentity } from "@quine/plugin-sdk";
import { openStorage, seedParents, task, tempDbPath } from "./helpers.js";

const T0 = "2026-12-07T10:00:00.000Z";
const T1 = "2026-12-07T10:10:00.000Z";

const user = (over: Partial<User> = {}): User => ({ id: "u1", displayName: "Ada", role: "viewer", disabled: false, createdAt: T0, ...over });
const identity = (over: Partial<UserIdentity> = {}): UserIdentity => ({ id: "i1", provider: "github", subject: "42", userId: "u1", login: "ada", ...over });
const session = (over: Partial<Session> = {}): Session => ({ id: "s1", tokenHash: "a".repeat(64), userId: "u1", createdAt: T0, expiresAt: T1, lastSeenAt: T0, ...over });
const state = (over: Partial<AuthState> = {}): AuthState => ({ id: "st1", state: "zufall", provider: "github", expiresAt: T1, ...over });

describe("Migration", () => {
  it("legt die Anmelde-Tabellen und tasks.created_by an", async () => {
    const path = tempDbPath();
    await openStorage({ path });
    const raw = new Database(path, { readonly: true });
    const names = raw.prepare("select name from sqlite_master where type = 'table'").all().map((r) => (r as { name: string }).name);
    expect(names).toEqual(expect.arrayContaining(["users", "user_identities", "sessions", "auth_states"]));
    const columns = raw.prepare("pragma table_info(tasks)").all().map((r) => (r as { name: string }).name);
    expect(columns).toContain("created_by");
    raw.close();
  });
});

describe("AuthStore", () => {
  it("Benutzer: Boolean und optionale Felder werden gespeichert und gelesen", async () => {
    const auth = (await openStorage()).auth;
    expect(await auth.users.insert(user())).toEqual(user());
    const updated = await auth.users.update("u1", { disabled: true, role: "admin", lastLoginAt: T1 });
    expect(updated).toEqual(user({ disabled: true, role: "admin", lastLoginAt: T1 }));
    expect(await auth.users.list({ disabled: true })).toHaveLength(1);
    expect(await auth.users.list({ disabled: false })).toHaveLength(0);
  });

  it("Identität: findIdentity; provider+subject sind eindeutig", async () => {
    const auth = (await openStorage()).auth;
    await auth.users.insert(user());
    await auth.identities.insert(identity());
    expect(await auth.findIdentity("github", "42")).toEqual(identity());
    expect(await auth.findIdentity("github", "43")).toBeUndefined();
    expect(await auth.findIdentity("oidc", "42")).toBeUndefined();
    await expect(auth.identities.insert(identity({ id: "i2" }))).rejects.toThrow(/UNIQUE/);
    expect(await auth.identities.insert(identity({ id: "i3", provider: "oidc" }))).toBeDefined();
  });

  it("Sitzung: findSessionByHash, Hash eindeutig, deleteSessionsOf trifft nur den Benutzer", async () => {
    const auth = (await openStorage()).auth;
    await auth.users.insert(user());
    await auth.users.insert(user({ id: "u2", displayName: "Bob" }));
    await auth.sessions.insert(session());
    await auth.sessions.insert(session({ id: "s2", tokenHash: "b".repeat(64) }));
    await auth.sessions.insert(session({ id: "s3", tokenHash: "c".repeat(64), userId: "u2" }));
    expect((await auth.findSessionByHash("a".repeat(64)))?.id).toBe("s1");
    expect(await auth.findSessionByHash("d".repeat(64))).toBeUndefined();
    await expect(auth.sessions.insert(session({ id: "s4" }))).rejects.toThrow(/UNIQUE/);
    await auth.deleteSessionsOf("u1");
    expect(await auth.findSessionByHash("a".repeat(64))).toBeUndefined();
    expect(await auth.findSessionByHash("b".repeat(64))).toBeUndefined();
    expect((await auth.findSessionByHash("c".repeat(64)))?.id).toBe("s3");
  });

  it("deleteSession löscht genau eine Sitzung; unbekannte ID ist kein Fehler", async () => {
    const auth = (await openStorage()).auth;
    await auth.users.insert(user());
    await auth.sessions.insert(session());
    await auth.sessions.insert(session({ id: "s2", tokenHash: "b".repeat(64) }));
    await auth.deleteSession("s1");
    expect(await auth.findSessionByHash("a".repeat(64))).toBeUndefined();
    expect((await auth.findSessionByHash("b".repeat(64)))?.id).toBe("s2");
    await expect(auth.deleteSession("gibt-es-nicht")).resolves.toBeUndefined();
    expect(await auth.sessions.list()).toHaveLength(1);
  });

  it("deleteExpired löscht abgelaufene Sitzungen und States (auch genau zum Ablauf), gültige bleiben", async () => {
    const auth = (await openStorage()).auth;
    await auth.users.insert(user());
    const LATER = "2026-12-07T11:00:00.000Z";
    await auth.sessions.insert(session({ id: "alt", tokenHash: "a".repeat(64), expiresAt: T0 }));
    await auth.sessions.insert(session({ id: "grenze", tokenHash: "b".repeat(64), expiresAt: T1 }));
    await auth.sessions.insert(session({ id: "gueltig", tokenHash: "c".repeat(64), expiresAt: LATER }));
    await auth.states.insert(state({ id: "st-alt", state: "alt", expiresAt: T0 }));
    await auth.states.insert(state({ id: "st-grenze", state: "grenze", expiresAt: T1 }));
    await auth.states.insert(state({ id: "st-gueltig", state: "gueltig", expiresAt: LATER }));
    await auth.deleteExpired(T1);
    expect((await auth.sessions.list()).map((s) => s.id)).toEqual(["gueltig"]);
    expect((await auth.states.list()).map((s) => s.id)).toEqual(["st-gueltig"]);
  });

  it("consumeState: einmalig, nicht nach Ablauf, nur für den richtigen Anbieter", async () => {
    const auth = (await openStorage()).auth;
    await auth.states.insert(state());
    expect(await auth.consumeState("zufall", "oidc", T0)).toBeUndefined(); // falscher Anbieter: bleibt erhalten
    expect(await auth.consumeState("unbekannt", "github", T0)).toBeUndefined();
    expect(await auth.consumeState("zufall", "github", T0)).toEqual(state());
    expect(await auth.consumeState("zufall", "github", T0)).toBeUndefined();

    await auth.states.insert(state({ id: "st2", state: "alt" }));
    expect(await auth.consumeState("alt", "github", T1)).toBeUndefined(); // genau zum Ablauf: abgelaufen
    expect(await auth.states.list()).toHaveLength(1);
  });

  it("consumeState: zwei gleichzeitige Aufrufe, genau einer bekommt den State", async () => {
    const auth = (await openStorage()).auth;
    await auth.states.insert(state());
    const results = await Promise.all(Array.from({ length: 5 }, () => auth.consumeState("zufall", "github", T0)));
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);
  });

  it("zwei Verbindungen auf dieselbe Datei: der State ist nur einmal einlösbar", async () => {
    const path = tempDbPath();
    const a = await openStorage({ path });
    const b = await openStorage({ path });
    await a.auth.states.insert(state());
    const results = await Promise.all([a.auth.consumeState("zufall", "github", T0), b.auth.consumeState("zufall", "github", T0)]);
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);
  });

  it("Task.createdBy wird gespeichert; ältere Aufgaben haben keins", async () => {
    const storage = await openStorage();
    await seedParents(storage);
    const withBy = await storage.tasks.insert(task({ id: "t-by", createdBy: "u1" }));
    expect(withBy.createdBy).toBe("u1");
    const without = await storage.tasks.insert(task({ id: "t-no" }));
    expect("createdBy" in without).toBe(false);
  });

  it("funktioniert in einer Transaktion; Rollback nimmt alles zurück", async () => {
    const storage = await openStorage();
    await storage.transaction(async (tx) => {
      await tx.auth!.users.insert(user());
      await tx.auth!.states.insert(state());
      expect(await tx.auth!.consumeState("zufall", "github", T0)).toBeDefined();
    });
    expect(await storage.auth.users.get("u1")).toBeDefined();
    await expect(
      storage.transaction(async (tx) => {
        await tx.auth!.users.insert(user({ id: "u9" }));
        throw new Error("Abbruch");
      }),
    ).rejects.toThrow("Abbruch");
    expect(await storage.auth.users.get("u9")).toBeUndefined();
  });
});

describe("Passwort-Hashes (Entscheidung 0023)", () => {
  const credential = (over: Partial<UserCredential> = {}): UserCredential => ({
    id: "u1",
    login: "ada",
    hash: "$scrypt$ln=17,r=8,p=1$c2FsdA$aGFzaA",
    mustChange: true,
    updatedAt: T0,
    ...over,
  });

  it("die Migration legt user_credentials an", async () => {
    const path = tempDbPath();
    await openStorage({ path });
    const raw = new Database(path, { readonly: true });
    const columns = raw.prepare("pragma table_info(user_credentials)").all().map((r) => (r as { name: string }).name);
    expect(columns).toEqual(["id", "login", "hash", "must_change", "updated_at"]);
    raw.close();
  });

  it("Repo: anlegen, ändern, mustChange als Boolean", async () => {
    const auth = (await openStorage()).auth;
    await auth.users.insert(user());
    expect(await auth.credentials.insert(credential())).toEqual(credential());
    expect(await auth.credentials.update("u1", { mustChange: false, updatedAt: T1 })).toEqual(credential({ mustChange: false, updatedAt: T1 }));
    expect(await auth.credentials.get("u2")).toBeUndefined();
  });

  it("findCredentialByLogin: Groß-/Kleinschreibung egal, unbekannt = undefined", async () => {
    const auth = (await openStorage()).auth;
    await auth.users.insert(user());
    await auth.credentials.insert(credential());
    expect(await auth.findCredentialByLogin("ADA")).toEqual(credential());
    expect(await auth.findCredentialByLogin("ada")).toEqual(credential());
    expect(await auth.findCredentialByLogin("bob")).toBeUndefined();
  });

  it("der Login ist eindeutig; der Fremdschlüssel verlangt einen Benutzer", async () => {
    const auth = (await openStorage()).auth;
    await auth.users.insert(user());
    await auth.users.insert(user({ id: "u2", displayName: "Bob" }));
    await auth.credentials.insert(credential());
    await expect(auth.credentials.insert(credential({ id: "u2" }))).rejects.toThrow(/UNIQUE/);
    await expect(auth.credentials.insert(credential({ id: "nobody", login: "x" }))).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe("Task.ignoredDependencies", () => {
  it("Round-Trip; ältere Aufgaben haben keins; Spalte ist angelegt", async () => {
    const path = tempDbPath();
    const storage = await openStorage({ path });
    await seedParents(storage);
    const without = await storage.tasks.insert(task({ id: "t-old" }));
    expect("ignoredDependencies" in without).toBe(false);
    const withIgnored = await storage.tasks.insert(task({ id: "t-ign", ignoredDependencies: ["d1", "d2"] }));
    expect(withIgnored.ignoredDependencies).toEqual(["d1", "d2"]);
    const updated = await storage.tasks.update("t-old", { ignoredDependencies: ["d3"] });
    expect(updated.ignoredDependencies).toEqual(["d3"]);
    expect((await storage.tasks.get("t-old"))?.ignoredDependencies).toEqual(["d3"]);
    const raw = new Database(path, { readonly: true });
    const cols = raw.prepare("pragma table_info(tasks)").all().map((r) => (r as { name: string }).name);
    expect(cols).toContain("ignored_dependencies");
  });
});
