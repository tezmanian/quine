import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProjectRoleStore } from "../src/project-roles.js";
import { migrateMemberRoles } from "../src/role-migration.js";
import { asSession, authFakeState, loginAs, setup, tempDir, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const BEFORE = new Date("2026-06-01T00:00:00.000Z"); // vor MIGRATION_CUTOFF
const AFTER = new Date("2027-06-01T00:00:00.000Z"); // nach MIGRATION_CUTOFF
const LOGINS =["ada", "bob", "carol", "dave"];

/** Startet den Server auf einem festen Datenordner mit Datei-Datenbank (Neustart möglich). */
async function boot(dataDir: string, env: Record<string, string> = {}, now?: () => Date): Promise<Harness> {
  const h = await setup({ auth: { allowedUsers: LOGINS }, env: { QUINE_BOOTSTRAP_ADMIN: "ada", ...env }, config: { dataDir, dbPath: join(dataDir, "quine.db") }, ...(now ? { now } : {}) });
  Object.assign(authFakeState().accounts, Object.fromEntries(LOGINS.map((l, i) => [l, { subject: String(i + 1), login: l }])));
  return h;
}

const roleOf = async (h: Harness, id: string): Promise<string | undefined> => (await h.quine.storage.auth?.users.get(id))?.role;

/** Eine Installation „vor der Übernahme“: Benutzer mit allen Rollen, aber ohne Merker. */
async function legacy(): Promise<{ dataDir: string; ids: Record<string, string> }> {
  const dataDir = tempDir();
  const h = await boot(dataDir, {}, () => BEFORE); // Benutzer entstehen vor dem Stichtag
  const ids: Record<string, string> = {};
  for (const l of ["ada", "bob", "carol"]) ids[l] = (await loginAs(h, l)).json.user.id;
  await h.quine.storage.auth?.users.update(ids["bob"] as string, { role: "member" });
  await h.quine.close();
  rmSync(join(dataDir, "project-roles.json")); // so sah die Installation vor Entscheidung 0038 aus
  return { dataDir, ids };
}

describe("Übernahme member → maintainer", () => {
  it("läuft einmal: member → maintainer, admin und viewer bleiben; Hinweis für Admins bis zur Quittierung", async () => {
    const { dataDir, ids } = await legacy();
    const h = await boot(dataDir);
    expect(await roleOf(h, ids["bob"] as string)).toBe("maintainer");
    expect(await roleOf(h, ids["ada"] as string)).toBe("admin");
    expect(await roleOf(h, ids["carol"] as string)).toBe("viewer");

    const ada = asSession(h, (await loginAs(h, "ada")).json.sessionToken);
    const bob = asSession(h, (await loginAs(h, "bob")).json.sessionToken);
    const carol = asSession(h, (await loginAs(h, "carol")).json.sessionToken);
    const me = (await ada<{ role: string; roleMigrationNotice?: boolean }>("GET", "/api/me")).json;
    expect(me.roleMigrationNotice).toBe(true);
    // nur Admins sehen den Hinweis
    expect(((await bob<{ role: string; roleMigrationNotice?: boolean }>("GET", "/api/me")).json).role).toBe("maintainer");
    expect(((await bob<{ roleMigrationNotice?: boolean }>("GET", "/api/me")).json).roleMigrationNotice).toBeUndefined();
    expect(((await carol<{ roleMigrationNotice?: boolean }>("GET", "/api/me")).json).roleMigrationNotice).toBeUndefined();
    // quittieren: nur Admins
    expect((await bob("POST", "/api/role-migration/ack")).status).toBe(403);
    expect((await ada<{ roleMigrationNotice?: boolean }>("GET", "/api/me")).json.roleMigrationNotice).toBe(true);
    expect((await ada("POST", "/api/role-migration/ack")).status).toBe(204);
    expect(((await ada<{ roleMigrationNotice?: boolean }>("GET", "/api/me")).json).roleMigrationNotice).toBeUndefined();
    expect(h.quine.projectRoles.migration()).toMatchObject({ users: 1, notice: false, userIds: [ids["bob"]] });
  });

  it("ein Mitglied darf nach der Übernahme Pläne freigeben (kein Rechteverlust)", async () => {
    const { dataDir } = await legacy();
    const h = await boot(dataDir);
    const bob = asSession(h, (await loginAs(h, "bob")).json.sessionToken);
    const project = await h.project();
    const task = await h.task(project.id, { title: "x" });
    const { plan } = await h.planned(task.id);
    expect((await bob("POST", `/api/plans/${plan?.id}/approve`, {})).status).toBe(200);
  });

  it("ein zweiter Start ändert nichts; neue und importierte member bleiben member; der Hinweis bleibt quittiert", async () => {
    const { dataDir, ids } = await legacy();
    const first = await boot(dataDir, { QUINE_DEFAULT_ROLE: "member" });
    await asSession(first, (await loginAs(first, "ada")).json.sessionToken)("POST", "/api/role-migration/ack");
    // ein neuer Benutzer nach der Übernahme bekommt die Standardrolle und bleibt member
    const dave = (await loginAs(first, "dave")).json.user.id;
    expect(await roleOf(first, dave)).toBe("member");
    // ein Import bringt member zurück: sie bleiben member
    const auth = first.quine.auth;
    await first.quine.storage.transaction(async (tx) => {
      await auth?.importUsers(tx, [{ id: "import-1", displayName: "Importiert", role: "member", disabled: false, createdAt: "2026-01-01T00:00:00.000Z", identities: [{ provider: "fake", subject: "99" }] }], { "import-1": { create: true, role: true } }, { id: ids["ada"] as string });
    });
    expect(await roleOf(first, "import-1")).toBe("member");
    await first.quine.close();

    const second = await boot(dataDir, { QUINE_DEFAULT_ROLE: "member" });
    expect(await roleOf(second, dave)).toBe("member");
    expect(await roleOf(second, "import-1")).toBe("member");
    expect(await roleOf(second, ids["bob"] as string)).toBe("maintainer");
    const ada = asSession(second, (await loginAs(second, "ada")).json.sessionToken);
    expect(((await ada<{ roleMigrationNotice?: boolean }>("GET", "/api/me")).json).roleMigrationNotice).toBeUndefined();
  });

  it("migrateMemberRoles direkt: ohne member kein Hinweis; mit Merker keine Wirkung", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    const store = h.quine.storage.auth;
    if (!store) throw new Error("kein auth-Speicher");
    const roles = new ProjectRoleStore({ dataDir: tempDir(), log: h.quine.log, now: () => new Date() });
    await roles.load();
    const dave = await store.users.insert({ id: "u-dave", displayName: "dave", role: "member", disabled: false, createdAt: "2026-01-01T00:00:00.000Z" });
    const cutoff = "2026-12-12T00:00:00.000Z";
    const run = (): ReturnType<typeof migrateMemberRoles> => migrateMemberRoles({ store, roles, now: () => new Date(), log: h.quine.log, cutoff });
    expect(await run()).toMatchObject({ users: 1, notice: true });
    expect((await store.users.get(dave.id))?.role).toBe("maintainer");
    await store.users.update(dave.id, { role: "member" });
    expect(await run()).toBeUndefined();
    expect((await store.users.get(dave.id))?.role).toBe("member");
    // ohne member: Merker gesetzt, kein Hinweis
    const empty = new ProjectRoleStore({ dataDir: tempDir(), log: h.quine.log, now: () => new Date() });
    await empty.load();
    await store.users.update(dave.id, { role: "viewer" });
    expect(await migrateMemberRoles({ store, roles: empty, now: () => new Date(), log: h.quine.log, cutoff })).toMatchObject({ users: 0, notice: false });
  });

  it("verlorener Merker: nur member vor dem Stichtag werden erfasst; zurückgestufter Altbenutzer wird erneut hochgestuft (bekannte Grenze)", async () => {
    const { dataDir, ids } = await legacy();
    const first = await boot(dataDir, { QUINE_DEFAULT_ROLE: "member" }, () => AFTER);
    expect(await roleOf(first, ids["bob"] as string)).toBe("maintainer");
    const dave = (await loginAs(first, "dave")).json.user.id; // nach dem Stichtag angelegt
    expect(await roleOf(first, dave)).toBe("member");
    await first.quine.storage.auth?.users.update(ids["bob"] as string, { role: "member" }); // von Hand zurückgestuft
    await first.quine.close();
    rmSync(join(dataDir, "project-roles.json")); // Merker verloren

    const second = await boot(dataDir, { QUINE_DEFAULT_ROLE: "member" }, () => AFTER);
    expect(await roleOf(second, dave)).toBe("member"); // Neuer bleibt member
    expect(await roleOf(second, ids["bob"] as string)).toBe("maintainer"); // bekannte Grenze
    expect(second.quine.projectRoles.migration()).toMatchObject({ users: 1, userIds: [ids["bob"]] });
  });

  it("migrateMemberRoles direkt: Stichtag wird als Zeitpunkt verglichen, userIds protokolliert", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    const store = h.quine.storage.auth;
    if (!store) throw new Error("kein auth-Speicher");
    const roles = new ProjectRoleStore({ dataDir: tempDir(), log: h.quine.log, now: () => new Date() });
    await roles.load();
    await store.users.insert({ id: "u-alt", displayName: "alt", role: "member", disabled: false, createdAt: "2026-12-11T23:59:59.000+00:00" });
    await store.users.insert({ id: "u-neu", displayName: "neu", role: "member", disabled: false, createdAt: "2026-12-12T00:00:00.000Z" });
    const result = await migrateMemberRoles({ store, roles, now: () => new Date(), log: h.quine.log, cutoff: "2026-12-12T00:00:00.000Z" });
    expect(result).toMatchObject({ users: 1, userIds: ["u-alt"] });
    expect((await store.users.get("u-neu"))?.role).toBe("member");
  });
});
