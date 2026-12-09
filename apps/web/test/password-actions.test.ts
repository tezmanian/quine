import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  completeLogin: vi.fn(),
  changePassword: vi.fn(),
  createLocalUser: vi.fn(),
  resetUserPassword: vi.fn(),
}));
const jar = vi.hoisted(() => ({ set: vi.fn() }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: jar.set, delete: () => undefined }),
  headers: async () => ({ get: (name: string) => (name === "host" ? "127.0.0.1:3000" : null) }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url}` });
  },
}));
vi.mock("@/lib/api", () => api);
vi.mock("@/lib/auth-mode", () => ({ getAuthState: async () => "active" }));

const actions = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const redirectOf = async (run: () => Promise<unknown>): Promise<string> => {
  const error = (await run().catch((e: unknown) => e)) as { digest?: string };
  expect(error.digest).toMatch(/^NEXT_REDIRECT/);
  return String(error.digest).split(";").slice(2).join(";");
};

beforeEach(() => {
  for (const m of [...Object.values(api), jar.set]) m.mockReset();
});

describe("Anmeldeformular (kind form)", () => {
  it("mustChange: nach der Anmeldung zu /password statt zur Zielseite", async () => {
    api.completeLogin.mockResolvedValue({ sessionToken: "tok-123456", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), user: {}, mustChange: true });
    expect(await redirectOf(() => actions.formLoginAction(undefined, form({ provider: "local", next: "/settings", login: "ada", password: "x" })))).toBe("/password");
    expect(api.completeLogin).toHaveBeenCalledWith("local", { login: "ada", password: "x" }, "http://127.0.0.1:3000/auth/callback/local", undefined);
  });
});

describe("Passwort ändern", () => {
  it("prüft die Wiederholung, ohne den Server zu rufen", async () => {
    const r = await actions.changePasswordAction(undefined, form({ oldPassword: "a", newPassword: "b".repeat(12), confirmPassword: "c".repeat(12) }));
    expect(r.ok).toBe(false);
    expect(api.changePassword).not.toHaveBeenCalled();
  });
  it("Erfolg: weiter zur Startseite", async () => {
    api.changePassword.mockResolvedValue(undefined);
    expect(await redirectOf(() => actions.changePasswordAction(undefined, form({ oldPassword: "alt", newPassword: "b".repeat(12), confirmPassword: "b".repeat(12) })))).toBe("/");
    expect(api.changePassword).toHaveBeenCalledWith({ oldPassword: "alt", newPassword: "b".repeat(12) });
  });
  it("Fehler des Servers im Klartext, ohne Passwort", async () => {
    api.changePassword.mockRejectedValue(new ServerError(400, "wrong_password", "Das bisherige Passwort stimmt nicht."));
    const r = await actions.changePasswordAction(undefined, form({ oldPassword: "alt", newPassword: "b".repeat(12), confirmPassword: "b".repeat(12) }));
    expect(r).toEqual({ ok: false, error: "Das bisherige Passwort stimmt nicht." });
  });
});

describe("Einmalpasswort", () => {
  it("Benutzer anlegen: das Einmalpasswort steht nur im Zustand der Aktion", async () => {
    api.createLocalUser.mockResolvedValue({ oneTimePassword: "Abcdefghjkmnpqrstuvw", mustChange: true });
    const r = await actions.createLocalUserAction(undefined, form({ login: "Ada", displayName: "", role: "member" }));
    expect(r).toMatchObject({ ok: true, oneTimePassword: "Abcdefghjkmnpqrstuvw", oneTimeFor: "ada" });
    expect(api.createLocalUser).toHaveBeenCalledWith({ login: "Ada", role: "member" });
    expect(jar.set).not.toHaveBeenCalled();
  });
  it("Benutzer anlegen: Konflikt wird gemeldet, kein Passwort im Zustand", async () => {
    api.createLocalUser.mockRejectedValue(new ServerError(409, "login_taken", "Dieser Login ist schon vergeben."));
    const r = await actions.createLocalUserAction(undefined, form({ login: "ada", role: "viewer" }));
    expect(r).toEqual({ ok: false, error: "Dieser Login ist schon vergeben." });
  });
  it("zurücksetzen: neues Einmalpasswort im Zustand", async () => {
    api.resetUserPassword.mockResolvedValue({ oneTimePassword: "Zyxwvutsrqpnmkjhgfed", mustChange: true });
    const r = await actions.resetPasswordAction(undefined, form({ id: "u1", login: "ada" }));
    expect(r).toMatchObject({ ok: true, oneTimePassword: "Zyxwvutsrqpnmkjhgfed", oneTimeFor: "ada" });
    expect(api.resetUserPassword).toHaveBeenCalledWith("u1");
  });
});
