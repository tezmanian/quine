import type { Role } from "../src/roles.js";
import { asSession, authFakeState, loginAs, setup, type Harness, type Reply, type SetupOptions } from "./helpers.js";

export type Call = <T = unknown>(method: string, path: string, body?: unknown) => Promise<Reply<T>>;

export interface RoleHarness {
  h: Harness;
  /** Sitzungstoken je Rolle (globale Rolle des Benutzers) */
  sessions: Record<Role, string>;
  ids: Record<Role, string>;
  as: Record<Role, Call>;
}

const KEYS: Record<Role, string> = { admin: "ada", maintainer: "mia", member: "bob", viewer: "carol" };

/** Server mit auth-Plugin und je einem Benutzer je Rolle (admin ada, maintainer mia, member bob, viewer carol). */
export async function roleSetup(options: SetupOptions = {}): Promise<RoleHarness> {
  const h = await setup({ auth: { allowedUsers: Object.values(KEYS) }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" }, ...options });
  Object.assign(
    authFakeState().accounts,
    Object.fromEntries(Object.values(KEYS).map((k, i) => [k, { subject: String(i + 1), login: k }])),
  );
  const sessions = {} as Record<Role, string>;
  const ids = {} as Record<Role, string>;
  for (const role of ["admin", "maintainer", "member", "viewer"] as const) {
    const login = (await loginAs(h, KEYS[role])).json;
    sessions[role] = login.sessionToken;
    ids[role] = login.user.id;
    // `maintainer` ist nur ein Server-Typ: die Spalte nimmt ihn per Cast auf
    if (role === "maintainer" || role === "member") await h.quine.storage.auth?.users.update(login.user.id, { role: role as never });
  }
  const as = Object.fromEntries((Object.keys(sessions) as Role[]).map((r) => [r, asSession(h, sessions[r])])) as Record<Role, Call>;
  return { h, sessions, ids, as };
}
