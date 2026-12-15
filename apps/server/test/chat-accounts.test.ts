import { describe, expect, it, vi } from "vitest";
import type { Id } from "@quine/plugin-sdk";
import { ATTEMPT_WINDOW_MS, CODE_TTL_MS, ChatAccounts, MAX_ACCOUNTS_PER_USER, MAX_ATTEMPTS, MAX_GLOBAL_ATTEMPTS, UNBOUND_PREFIX, isChatProvider } from "../src/chat-accounts.js";
import { Access } from "../src/access.js";
import { ProjectRoleStore } from "../src/project-roles.js";
import type { Role } from "../src/roles.js";
import { asSession, authFakeState, loginAs, setup, tempDir } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

async function build(options: { noStore?: boolean } = {}) {
  const h = await setup();
  const store = h.quine.storage.auth;
  if (!store) throw new Error("kein Auth-Speicher");
  const roles = new ProjectRoleStore({ dataDir: tempDir(), log: h.quine.log, now: () => new Date() });
  await roles.load();
  const clock = { ms: Date.parse("2026-12-13T10:00:00Z") };
  const warn = vi.fn();
  const accounts = new ChatAccounts({ ...(options.noStore ? {} : { store }), access: new Access(roles), now: () => new Date(clock.ms), log: { warn } });
  const user = async (name: string, role: Role, disabled = false): Promise<Id> => {
    await store.users.insert({ id: `u-${name}`, displayName: name, role: role as never, disabled, createdAt: new Date().toISOString() });
    return `u-${name}`;
  };
  return { accounts, store, roles, clock, user, warn };
}

describe("Einmalcode", () => {
  it("ist zufällig (8 Zeichen, ohne 0/1/I/O), einmal nutzbar und bindet das Konto", async () => {
    const { accounts, store, user } = await build();
    const bob = await user("bob", "member");
    const { code, expiresAt } = await accounts.issueCode(bob, "telegram");
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(Date.parse(expiresAt) - Date.parse("2026-12-13T10:00:00Z")).toBe(CODE_TTL_MS);
    expect(await accounts.redeem("telegram", "555", "Bobby", code)).toMatchObject({ status: "bound", userId: bob });
    expect(await store.findIdentity("telegram", "555")).toMatchObject({ userId: bob, login: "Bobby" });
    // einmal nutzbar
    expect(await accounts.redeem("telegram", "556", "Mallory", code)).toEqual({ status: "invalid" });
    expect(await store.findIdentity("telegram", "556")).toBeUndefined();
  });

  it("Schreibweise und Strich sind egal; zwei Codes sind verschieden; ein neuer Code macht den alten ungültig", async () => {
    const { accounts, user } = await build();
    const bob = await user("bob", "member");
    const first = (await accounts.issueCode(bob, "telegram")).code;
    const second = (await accounts.issueCode(bob, "telegram")).code;
    expect(second).not.toBe(first);
    expect(accounts.pendingCodes).toBe(1);
    expect((await accounts.redeem("telegram", "1", undefined, first)).status).toBe("invalid");
    expect((await accounts.redeem("telegram", "1", undefined, second.toLowerCase().replace("-", ""))).status).toBe("bound");
  });

  it("läuft nach 10 Minuten ab", async () => {
    const { accounts, clock, user } = await build();
    const bob = await user("bob", "member");
    const { code } = await accounts.issueCode(bob, "telegram");
    clock.ms += CODE_TTL_MS;
    expect((await accounts.redeem("telegram", "1", undefined, code)).status).toBe("invalid");
    expect(accounts.pendingCodes).toBe(0);
  });

  it("im Speicher nur der Hash: der Code steht nirgends im Objekt", async () => {
    const { accounts, user } = await build();
    const bob = await user("bob", "member");
    const { code } = await accounts.issueCode(bob, "telegram");
    const dump = JSON.stringify([...(accounts as unknown as { codes: Map<string, unknown> }).codes.entries()]);
    expect(dump).not.toContain(code.replace("-", ""));
    expect(dump).not.toContain(code);
    expect([...(accounts as unknown as { codes: Map<string, unknown> }).codes.keys()][0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Versuchslimit je Konto: nach 5 Fehlversuchen gesperrt, auch mit dem richtigen Code; nach dem Fenster wieder frei", async () => {
    const { accounts, clock, user } = await build();
    const bob = await user("bob", "member");
    const { code } = await accounts.issueCode(bob, "telegram");
    for (let i = 0; i < MAX_ATTEMPTS; i++) expect((await accounts.redeem("telegram", "666", undefined, "AAAA-AAAA")).status).toBe("invalid");
    expect((await accounts.redeem("telegram", "666", undefined, code)).status).toBe("locked");
    clock.ms += ATTEMPT_WINDOW_MS; // der alte Code ist inzwischen abgelaufen, die Sperre auch
    expect((await accounts.redeem("telegram", "666", undefined, (await accounts.issueCode(bob, "telegram")).code)).status).toBe("bound");
  });

  it("Gesamtlimit: viele Konten raten zusammen nur begrenzt; danach ist die Einlösung für alle gesperrt", async () => {
    const { accounts, user } = await build();
    const bob = await user("bob", "member");
    const { code } = await accounts.issueCode(bob, "telegram");
    for (let i = 0; i < MAX_GLOBAL_ATTEMPTS; i++) await accounts.redeem("telegram", `x${i}`, undefined, "AAAA-AAAA");
    expect((await accounts.redeem("telegram", "legit", undefined, code)).status).toBe("locked");
  });

  it("gesperrter Benutzer bekommt keinen Code; wird er danach gesperrt, bindet der Code nicht", async () => {
    const { accounts, store, user } = await build();
    const gus = await user("gus", "member", true);
    await expect(accounts.issueCode(gus, "telegram")).rejects.toMatchObject({ status: 403 });
    const bob = await user("bob", "member");
    const { code } = await accounts.issueCode(bob, "telegram");
    await store.users.update(bob, { disabled: true });
    expect((await accounts.redeem("telegram", "1", undefined, code)).status).toBe("refused");
    expect(await store.findIdentity("telegram", "1")).toBeUndefined();
  });

  it("unbekannter Dienst, ohne Speicher", async () => {
    const { accounts, user } = await build();
    const bob = await user("bob", "member");
    await expect(accounts.issueCode(bob, "irc")).rejects.toMatchObject({ status: 400 });
    const none = (await build({ noStore: true })).accounts;
    expect(none.available).toBe(false);
    await expect(none.issueCode("x", "telegram")).rejects.toMatchObject({ status: 404 });
    expect(await none.resolve("telegram", "1")).toEqual({ kind: "none" });
    expect(await none.redeem("telegram", "1", undefined, "AAAA-AAAA")).toEqual({ status: "invalid" });
  });
});

describe("Bindung", () => {
  it("ein gebundenes Konto wird nie umgebunden (erst lösen); Höchstzahl je Benutzer", async () => {
    const { accounts, user } = await build();
    const bob = await user("bob", "member");
    const eve = await user("eve", "member");
    const a = (await accounts.issueCode(bob, "telegram")).code;
    expect((await accounts.redeem("telegram", "1", undefined, a)).status).toBe("bound");
    const b = (await accounts.issueCode(eve, "telegram")).code;
    expect((await accounts.redeem("telegram", "1", undefined, b)).status).toBe("conflict");
    for (let i = 2; i <= MAX_ACCOUNTS_PER_USER; i++) expect((await accounts.redeem("telegram", String(i), undefined, (await accounts.issueCode(bob, "telegram")).code)).status).toBe("bound");
    expect((await accounts.redeem("telegram", "99", undefined, (await accounts.issueCode(bob, "telegram")).code)).status).toBe("refused");
  });

  it("Anzeigename aus dem Chat wird bereinigt und gekürzt", async () => {
    const { accounts, store, user } = await build();
    const bob = await user("bob", "member");
    await accounts.redeem("telegram", "1", "A\u0000B‮" + "x".repeat(300), (await accounts.issueCode(bob, "telegram")).code);
    const login = (await store.findIdentity("telegram", "1"))?.login ?? "";
    expect(login).toMatch(/^A B x+$/);
    expect(login.length).toBeLessThanOrEqual(100);
  });

  it("list zeigt nur Chat-Konten des Benutzers; unbind löst (Grabstein), nur das eigene, Admin darf alle", async () => {
    const { accounts, store, user } = await build();
    const bob = await user("bob", "member");
    const eve = await user("eve", "member");
    await store.identities.insert({ id: "gh", provider: "github", subject: "9", userId: bob, login: "bob" });
    await accounts.redeem("telegram", "1", "Bob", (await accounts.issueCode(bob, "telegram")).code);
    const listed = await accounts.list(bob);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ service: "telegram", subject: "1", name: "Bob" });
    await expect(accounts.unbind(eve, listed[0]!.id, false)).rejects.toMatchObject({ status: 404 });
    await expect(accounts.unbind(eve, "gh", false)).rejects.toMatchObject({ status: 404 });
    await expect(accounts.unbind(bob, "gh", false)).rejects.toMatchObject({ status: 404 }); // kein Chat-Konto
    await accounts.unbind(bob, listed[0]!.id, false);
    expect(await accounts.list(bob)).toEqual([]);
    expect((await store.identities.get(listed[0]!.id))?.subject).toBe(`${UNBOUND_PREFIX}${listed[0]!.id}`);
    expect(await accounts.resolve("telegram", "1")).toEqual({ kind: "none" });
    // erneut binden (auch an einen anderen) geht
    expect((await accounts.redeem("telegram", "1", undefined, (await accounts.issueCode(eve, "telegram")).code)).status).toBe("bound");
    const again = (await accounts.list(eve))[0]!;
    await accounts.unbind("irgendwer", again.id, true);
    expect(await accounts.list(eve)).toEqual([]);
  });
});

describe("Zuordnung und Rechte", () => {
  it("nicht gebundenes Konto: none", async () => {
    const { accounts } = await build();
    expect(await accounts.resolve("telegram", "1")).toEqual({ kind: "none" });
    expect(await accounts.resolve("telegram", "")).toEqual({ kind: "none" });
    expect(await accounts.resolve("github", "1")).toEqual({ kind: "none" });
  });

  it("Rechte wie in der Web-UI: viewer nichts, member anlegen und antworten, maintainer freigeben; Projektrolle none verbietet", async () => {
    const { accounts, roles, user } = await build();
    const cases: [string, Role][] = [["ada", "admin"], ["dave", "maintainer"], ["bob", "member"], ["carol", "viewer"]];
    for (const [i, [name, role]] of cases.entries()) {
      const id = await user(name, role);
      await accounts.redeem("telegram", String(i + 10), name, (await accounts.issueCode(id, "telegram")).code);
    }
    const can = async (subject: string) => {
      const r = await accounts.resolve("telegram", subject);
      if (r.kind !== "user") throw new Error("nicht gebunden");
      return (["task.create", "task.answer", "plan.approve"] as const).map((right) => r.can(right, "p1"));
    };
    expect(await can("10")).toEqual([true, true, true]);
    expect(await can("11")).toEqual([true, true, true]);
    expect(await can("12")).toEqual([true, true, false]);
    expect(await can("13")).toEqual([false, false, false]);
    await roles.set("p1", "u-bob", "none", { id: "x", name: "x" } as never);
    expect(await can("12")).toEqual([false, false, false]);
    await roles.set("p1", "u-carol", "maintainer", { id: "x", name: "x" } as never);
    expect(await can("13")).toEqual([true, true, true]);
  });

  it("gesperrter Benutzer darf nichts (disabled, can immer false)", async () => {
    const { accounts, store, user } = await build();
    const bob = await user("bob", "member");
    await accounts.redeem("telegram", "1", undefined, (await accounts.issueCode(bob, "telegram")).code);
    await store.users.update(bob, { disabled: true });
    const r = await accounts.resolve("telegram", "1");
    expect(r).toMatchObject({ kind: "user", disabled: true });
    expect(r.kind === "user" && r.can("task.create", "p1")).toBe(false);
  });

  it("mehrdeutige Bindung (zwei Benutzer, ein Konto): fail closed mit Warnung", async () => {
    const { accounts, store, user, warn } = await build();
    const a = await user("a", "admin");
    const b = await user("b", "admin");
    await store.identities.insert({ id: "i1", provider: "telegram", subject: "7", userId: a });
    await store.identities.insert({ id: "i2", provider: "telegram", subject: "8", userId: b });
    // die Datenbank erlaubt dasselbe Konto nur einmal (eindeutig je Anbieter und Subject): zwei Zeilen simuliert ein Speicher, der sie liefert
    await expect(store.identities.insert({ id: "i3", provider: "telegram", subject: "7", userId: b })).rejects.toBeDefined();
    const double = new ChatAccounts({
      store: { users: store.users, identities: { ...store.identities, list: async () => [{ id: "x1", provider: "telegram", subject: "7", userId: a }, { id: "x2", provider: "telegram", subject: "7", userId: b }] } } as never,
      access: { can: () => true },
      now: () => new Date(),
      log: { warn },
    });
    const m = await double.resolve("telegram", "7");
    expect(m).toMatchObject({ kind: "user", disabled: true });
    expect(m.kind === "user" && m.can("task.create", "p1")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    await double.resolve("telegram", "7");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("Chat-Identitäten taugen nie zum Anmelden", () => {
  it("Anbieter telegram ist als Chat-Anbieter bekannt und lässt sich weder starten noch abschließen", async () => {
    expect(isChatProvider("telegram")).toBe(true);
    expect(isChatProvider("github")).toBe(false);
    const h = await setup({ auth: { allowedUsers: ["ada"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    const callbackUrl = "https://quine.example.test/auth/callback/telegram";
    const api = asSession(h, undefined);
    expect((await api("POST", "/api/auth/telegram/start", { callbackUrl })).status).toBe(404);
    expect((await api("POST", "/api/auth/telegram/complete", { input: { code: "x", state: "y" }, callbackUrl })).status).toBe(404);
    expect((await api<{ id: string }[]>("GET", "/api/auth/providers")).json.map((p) => p.id)).not.toContain("telegram");
  });

  it("selbst eine gebundene Identität (telegram, Kennung = Login eines Kontos) öffnet keine Sitzung", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    authFakeState().accounts["ada"] = { subject: "1", login: "ada" };
    const ada = (await loginAs(h, "ada")).json;
    await h.quine.storage.auth?.identities.insert({ id: "chat1", provider: "telegram", subject: "ada", userId: ada.user.id, login: "ada" });
    const callbackUrl = "https://quine.example.test/auth/callback/telegram";
    const r = await asSession(h, undefined)("POST", "/api/auth/telegram/complete", { input: { code: "ada", state: "x" }, callbackUrl });
    expect(r.status).toBe(404);
    expect(r.json).not.toHaveProperty("sessionToken");
  });
});
