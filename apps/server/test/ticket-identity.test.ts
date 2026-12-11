import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { TicketIdentities } from "../src/ticket-identity.js";
import { Access } from "../src/access.js";
import { ProjectRoleStore } from "../src/project-roles.js";
import type { Role } from "../src/roles.js";
import { setup, tempDir } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const TRACKER = "@quine/plugin-tracker-github-issues";

/** TicketIdentities mit echtem Storage (SQLite im Speicher) und echter Rechte-Tabelle. */
async function build(options: { noStore?: boolean; warn?: Logger["warn"] } = {}) {
  const h = await setup();
  const store = h.quine.storage.auth;
  if (!store) throw new Error("kein Auth-Speicher");
  const roles = new ProjectRoleStore({ dataDir: tempDir(), log: h.quine.log, now: () => new Date() });
  await roles.load();
  const ids = new TicketIdentities({
    ...(options.noStore ? {} : { store }),
    access: new Access(roles),
    ...(options.warn ? { log: { warn: options.warn } } : {}),
  });
  let n = 0;
  const user = async (name: string, role: Role, login: string | undefined, over: { disabled?: boolean; provider?: string } = {}) => {
    n++;
    await store.users.insert({ id: `u-${name}`, displayName: name, role: role as never, disabled: over.disabled ?? false, createdAt: new Date().toISOString() });
    await store.identities.insert({ id: `i-${name}`, provider: over.provider ?? "github", subject: String(n), userId: `u-${name}`, ...(login !== undefined ? { login } : {}) });
    return `u-${name}`;
  };
  return { ids, roles, user };
}

describe("TicketIdentities.resolve", () => {
  it("ordnet den Login ohne Beachtung der Schreibweise dem Benutzer zu", async () => {
    const { ids, user } = await build();
    const id = await user("mia", "maintainer", "Mia-Dev");
    for (const login of ["mia-dev", "MIA-DEV", " Mia-Dev "]) {
      const r = await ids.resolve(TRACKER, login, "p1");
      expect(r).toMatchObject({ kind: "user", userId: id, disabled: false });
    }
  });

  it("Rechte nach globaler Rolle: maintainer darf freigeben, member nur anlegen und antworten, viewer nichts davon", async () => {
    const { ids, user } = await build();
    await user("mia", "maintainer", "mia");
    await user("bob", "member", "bob");
    await user("carol", "viewer", "carol");
    const can = async (login: string) => {
      const r = await ids.resolve(TRACKER, login, "p1");
      if (r.kind !== "user") throw new Error("kein Benutzer");
      return (["plan.approve", "task.create", "task.answer", "task.manage"] as const).map((right) => r.can(right));
    };
    expect(await can("mia")).toEqual([true, true, true, true]);
    expect(await can("bob")).toEqual([false, true, true, true]);
    expect(await can("carol")).toEqual([false, false, false, false]);
  });

  it("globaler admin darf alles, auch mit Projektrolle none", async () => {
    const { ids, roles, user } = await build();
    const id = await user("ada", "admin", "ada");
    await roles.set("p1", id, "none", { id: "x", name: "x" } as never);
    const r = await ids.resolve(TRACKER, "ada", "p1");
    expect(r.kind === "user" && r.can("plan.approve")).toBe(true);
  });

  it("Projektrolle: none verbietet, nach oben (maintainer) erlaubt, nach unten (viewer) verbietet; je Projekt", async () => {
    const { ids, roles, user } = await build();
    const bob = await user("bob", "member", "bob");
    const carol = await user("carol", "viewer", "carol");
    const by = { id: "x", name: "x" } as never;
    await roles.set("p1", bob, "none", by);
    await roles.set("p2", bob, "viewer", by);
    await roles.set("p1", carol, "maintainer", by);
    const right = async (login: string, project: string, r: "task.create" | "plan.approve") => {
      const x = await ids.resolve(TRACKER, login, project);
      return x.kind === "user" && x.can(r);
    };
    expect(await right("bob", "p1", "task.create")).toBe(false);
    expect(await right("bob", "p2", "task.create")).toBe(false);
    expect(await right("bob", "p3", "task.create")).toBe(true);
    expect(await right("carol", "p1", "plan.approve")).toBe(true);
    expect(await right("carol", "p2", "plan.approve")).toBe(false);
  });

  it("gesperrter Benutzer darf nichts, auch nicht als maintainer", async () => {
    const { ids, user } = await build();
    await user("mia", "maintainer", "mia", { disabled: true });
    const r = await ids.resolve(TRACKER, "mia", "p1");
    expect(r).toMatchObject({ kind: "user", disabled: true });
    expect(r.kind === "user" && (r.can("plan.approve") || r.can("task.create") || r.can("task.answer"))).toBe(false);
  });

  it("kein Konto, anderer Anbieter, leerer Login, unbekannter Tracker, kein Auth-Speicher: none", async () => {
    const { ids, user } = await build();
    await user("mia", "maintainer", "mia");
    await user("gus", "maintainer", "gus", { provider: "gitlab" });
    expect(await ids.resolve(TRACKER, "niemand", "p1")).toEqual({ kind: "none" });
    expect(await ids.resolve(TRACKER, "gus", "p1")).toEqual({ kind: "none" });
    expect(await ids.resolve(TRACKER, "", "p1")).toEqual({ kind: "none" });
    expect(await ids.resolve("@quine/plugin-tracker-unbekannt", "mia", "p1")).toEqual({ kind: "none" });
    expect(ids.applies(TRACKER)).toBe(true);
    expect(ids.applies("@quine/plugin-tracker-unbekannt")).toBe(false);

    const none = await build({ noStore: true });
    expect(await none.ids.resolve(TRACKER, "mia", "p1")).toEqual({ kind: "none" });
    expect(none.ids.applies(TRACKER)).toBe(false);
  });

  it("zwei Benutzer mit demselben Login: fail closed (wie gesperrt), einmal im Log gewarnt", async () => {
    const warn = vi.fn();
    const { ids, user } = await build({ warn });
    await user("mia1", "maintainer", "Mia");
    await user("mia2", "admin", "mia");
    for (let i = 0; i < 2; i++) {
      const r = await ids.resolve(TRACKER, "MIA", "p1");
      expect(r).toMatchObject({ kind: "user", disabled: true });
      expect(r.kind === "user" && r.can("plan.approve")).toBe(false);
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
