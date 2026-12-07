import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ patchUser: vi.fn(), logout: vi.fn(), startLogin: vi.fn(), completeLogin: vi.fn() }));
const jar = vi.hoisted(() => ({ values: {} as Record<string, string>, set: vi.fn(), deleted: [] as string[] }));
const hdrs = vi.hoisted(() => ({ values: {} as Record<string, string> }));
const authState = vi.hoisted(() => ({ value: "active" as string }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name in jar.values ? { value: jar.values[name] } : undefined),
    set: jar.set,
    delete: (name: string) => jar.deleted.push(name),
  }),
  headers: async () => ({ get: (name: string) => hdrs.values[name] ?? null }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url}` });
  },
}));
vi.mock("@/lib/api", () => api);
vi.mock("@/lib/auth-mode", () => ({ getAuthState: async () => authState.value }));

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
  for (const m of [api.patchUser, api.logout, api.startLogin, api.completeLogin, jar.set]) m.mockReset();
  jar.values = {};
  jar.deleted = [];
  hdrs.values = { host: "127.0.0.1:3000" };
  authState.value = "active";
  delete process.env["QUINE_WEB_PUBLIC_URL"];
  process.env["QUINE_WEB_PASSWORD"] = "pw";
});

describe("Benutzerverwaltung (updateUserAction)", () => {
  it("Rolle ändern: schickt nur die Rolle", async () => {
    api.patchUser.mockResolvedValue({});
    const r = await actions.updateUserAction(undefined, form({ id: "u1", role: "member" }));
    expect(r).toMatchObject({ ok: true, message: "Rolle geändert." });
    expect(api.patchUser).toHaveBeenCalledWith("u1", { role: "member" });
  });
  it("sperren und entsperren", async () => {
    api.patchUser.mockResolvedValue({});
    expect((await actions.updateUserAction(undefined, form({ id: "u1", disabled: "true" }))).message).toContain("gesperrt");
    expect(api.patchUser).toHaveBeenLastCalledWith("u1", { disabled: true });
    expect((await actions.updateUserAction(undefined, form({ id: "u1", disabled: "false" }))).message).toContain("entsperrt");
    expect(api.patchUser).toHaveBeenLastCalledWith("u1", { disabled: false });
  });
  it("unbekannte Rolle oder leere Eingabe: kein Aufruf", async () => {
    expect((await actions.updateUserAction(undefined, form({ id: "u1", role: "root" }))).ok).toBe(false);
    expect((await actions.updateUserAction(undefined, form({ id: "u1" }))).ok).toBe(false);
    expect(api.patchUser).not.toHaveBeenCalled();
  });
  it("letzter Admin: die Meldung des Servers im Klartext; 403 verständlich", async () => {
    api.patchUser.mockRejectedValueOnce(new ServerError(409, "last_admin", "Das ist der letzte aktive Admin: Er lässt sich weder herabstufen noch sperren."));
    expect(await actions.updateUserAction(undefined, form({ id: "u1", role: "viewer" }))).toEqual({ ok: false, error: "Das ist der letzte aktive Admin: Er lässt sich weder herabstufen noch sperren." });
    api.patchUser.mockRejectedValueOnce(new ServerError(403, "forbidden", "Dafür fehlt die Rolle"));
    expect((await actions.updateUserAction(undefined, form({ id: "u1", role: "viewer" }))).error).toBe("Dafür fehlt die Rolle");
  });
  it("eine Weiterleitung (Sitzung beendet) wird nicht als Fehler verschluckt", async () => {
    api.patchUser.mockImplementation(async () => {
      throw Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/auth/expired" });
    });
    expect(await redirectOf(() => actions.updateUserAction(undefined, form({ id: "u1", role: "member" })))).toBe("/auth/expired");
  });
});

describe("Passwort bei aktivem auth-Plugin abgeschaltet", () => {
  it("loginAction nimmt kein Passwort an, setzt kein Cookie", async () => {
    const r = await actions.loginAction(undefined, form({ password: "pw" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("abgeschaltet");
    expect(jar.set).not.toHaveBeenCalled();
  });
  it("auch wenn unklar ist, ob ein Plugin aktiv ist (fail closed)", async () => {
    authState.value = "unknown";
    expect((await actions.loginAction(undefined, form({ password: "pw" }))).ok).toBe(false);
    expect(jar.set).not.toHaveBeenCalled();
  });
  it("ohne Plugin gilt das Passwort wie bisher", async () => {
    authState.value = "inactive";
    expect(await redirectOf(() => actions.loginAction(undefined, form({ password: "pw", next: "/tasks/1" })))).toBe("/tasks/1");
    expect(jar.set).toHaveBeenCalledTimes(1);
  });
});

describe("Anmeldung über Anbieter", () => {
  // Start per Weiterleitung: Route Handler `/auth/start/[provider]` (echte Navigation statt Server-Aktion)
  const startRoute = async (provider: string, next: string) => {
    const { NextRequest } = await import("next/server");
    const { GET } = await import("@/app/auth/start/[provider]/route");
    return GET(new NextRequest(`http://127.0.0.1:3000/auth/start/${provider}?next=${encodeURIComponent(next)}`), { params: Promise.resolve({ provider }) });
  };
  it("redirect: start mit callbackUrl, Ziel-Cookie (HttpOnly, Lax) und Weiterleitung zum Anbieter", async () => {
    process.env["QUINE_WEB_PUBLIC_URL"] = "https://quine.example.org";
    api.startLogin.mockResolvedValue({ kind: "redirect", url: "https://idp.test/authorize?state=s-12345678", state: "s-12345678" });
    const res = await startRoute("github", "/tasks/9");
    delete process.env["QUINE_WEB_PUBLIC_URL"];
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://idp.test/authorize?state=s-12345678");
    expect(api.startLogin).toHaveBeenCalledWith("github", "https://quine.example.org/auth/callback/github");
    const cookie = res.cookies.get("quine_login_next");
    expect(decodeURIComponent(cookie?.value ?? "")).toContain("/tasks/9");
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "lax", secure: true, maxAge: 600 });
  });
  it("ein externes Ziel wird zu /", async () => {
    api.startLogin.mockResolvedValue({ kind: "redirect", url: "https://idp.test/a", state: "s-12345678" });
    const res = await startRoute("github", "//evil.test");
    expect(decodeURIComponent(String(res.cookies.get("quine_login_next")?.value).split("|")[1] ?? "")).toBe("/");
  });
  it("Fehler des Servers: zurück zu /login mit Meldung", async () => {
    api.startLogin.mockRejectedValue(new ServerError(403, "no_admin_configured", "Es gibt noch keinen Benutzer"));
    const res = await startRoute("github", "/x");
    expect(res.headers.get("location")).toBe(`http://127.0.0.1:3000/login?error=${encodeURIComponent("Es gibt noch keinen Benutzer")}&next=%2Fx`);
    expect(res.cookies.get("quine_login_next")).toBeUndefined();
  });
  it("form: complete, Sitzungs-Cookie (HttpOnly, Lax) und zurück zur ursprünglichen Seite", async () => {
    api.completeLogin.mockResolvedValue({ sessionToken: "tok-123456", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), user: {} });
    const to = await redirectOf(() => actions.formLoginAction(undefined, form({ provider: "local", next: "/settings", user: "ada", password: "x" })));
    expect(to).toBe("/settings");
    expect(api.completeLogin).toHaveBeenCalledWith("local", { user: "ada", password: "x" }, "http://127.0.0.1:3000/auth/callback/local", undefined);
    expect(jar.set).toHaveBeenCalledWith("quine_auth", "tok-123456", expect.objectContaining({ httpOnly: true, sameSite: "lax", secure: false }));
  });
  it("form: Fehler bleiben auf der Seite, ohne Cookie", async () => {
    api.completeLogin.mockRejectedValue(new ServerError(401, "unauthorized", "Anmeldung fehlgeschlagen: Benutzer oder Passwort falsch"));
    const r = await actions.formLoginAction(undefined, form({ provider: "local", user: "ada", password: "x" }));
    expect(r).toEqual({ ok: false, error: "Anmeldung fehlgeschlagen: Benutzer oder Passwort falsch" });
    expect(jar.set).not.toHaveBeenCalled();
  });
});

describe("Abmelden", () => {
  it("beendet die Sitzung beim Server, löscht das Cookie, leitet nach /login", async () => {
    jar.values["quine_auth"] = "tok-123456";
    api.logout.mockResolvedValue(undefined);
    expect(await redirectOf(() => actions.logoutAction())).toBe("/login");
    expect(api.logout).toHaveBeenCalledWith("tok-123456");
    expect(jar.deleted).toContain("quine_auth");
  });
  it("auch wenn der Server nicht antwortet, wird das Cookie gelöscht", async () => {
    jar.values["quine_auth"] = "tok-123456";
    api.logout.mockRejectedValue(new ServerError(0, "unreachable", "nicht erreichbar"));
    expect(await redirectOf(() => actions.logoutAction())).toBe("/login");
    expect(jar.deleted).toContain("quine_auth");
  });
});
