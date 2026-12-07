import { describe, expect, it } from "vitest";
import { AUTH_COOKIE, authCookieOptions, callbackUrl, gate, isSecure, packNext, safeNext, unpackNext, type GateInput } from "@/lib/auth";

describe("Cookie-Optionen", () => {
  const now = Date.parse("2026-12-07T10:00:00Z");
  it("HttpOnly, SameSite=Lax, Pfad /, Laufzeit aus expiresAt", () => {
    const o = authCookieOptions("2026-12-14T10:00:00Z", false, now);
    expect(o).toEqual({ httpOnly: true, sameSite: "lax", secure: false, path: "/", maxAge: 7 * 24 * 3600 });
    expect(AUTH_COOKIE).toBe("quine_auth");
  });
  it("Secure nur bei HTTPS", () => {
    expect(authCookieOptions("2026-12-14T10:00:00Z", true, now).secure).toBe(true);
    expect(isSecure("https", undefined)).toBe(true);
    expect(isSecure("https,http", undefined)).toBe(true);
    expect(isSecure("http", "https://quine.example.org")).toBe(false);
    expect(isSecure(null, "https://quine.example.org")).toBe(true);
    expect(isSecure(null, "http://127.0.0.1:3000")).toBe(false);
    expect(isSecure(null, undefined)).toBe(false);
  });
  it("abgelaufen oder ungültig: maxAge 0", () => {
    expect(authCookieOptions("2026-12-01T00:00:00Z", false, now).maxAge).toBe(0);
    expect(authCookieOptions("kaputt", false, now).maxAge).toBe(0);
  });
});

describe("safeNext (Open Redirect)", () => {
  it("relative Pfade bleiben", () => {
    expect(safeNext("/tasks/42?x=1#a")).toBe("/tasks/42?x=1#a");
    expect(safeNext("/admin/users")).toBe("/admin/users");
  });
  it("alles andere wird zu /", () => {
    for (const bad of ["//evil.test", "/\\evil.test", "\\\\evil.test", "https://evil.test", "http://evil.test/x", "evil.test", "/x\r\nSet-Cookie: a=b", "/x\ny", "/a\tb", "javascript:alert(1)", "/redirect?u=https://evil.test", "", null, undefined]) {
      expect(safeNext(bad), String(bad)).toBe("/");
    }
  });
  it("der Rückruf ist kein Ziel", () => {
    for (const bad of ["/auth/callback", "/auth/callback/github", "/auth/callback/github?code=x", "/auth/callback/fake#x"]) expect(safeNext(bad), bad).toBe("/");
    expect(safeNext("/auth/callbacks-info")).toBe("/auth/callbacks-info");
  });
});

describe("callbackUrl", () => {
  it("QUINE_WEB_PUBLIC_URL hat Vorrang vor dem Host-Header", () => {
    expect(callbackUrl("github", { QUINE_WEB_PUBLIC_URL: "https://quine.example.org/" }, "intern:3000", "http")).toBe("https://quine.example.org/auth/callback/github");
  });
  it("sonst aus Protokoll und Host der Anfrage", () => {
    expect(callbackUrl("github", {}, "127.0.0.1:3000", null)).toBe("http://127.0.0.1:3000/auth/callback/github");
    expect(callbackUrl("github", {}, "quine.test", "https")).toBe("https://quine.test/auth/callback/github");
    expect(callbackUrl("a b", { QUINE_WEB_PUBLIC_URL: "  " }, "h", "http")).toBe("http://h/auth/callback/a%20b");
  });
});

describe("Ziel-Cookie (an state gebunden)", () => {
  it("passt nur zum selben state", () => {
    const value = packNext("st-1", "/tasks/7?x=1");
    expect(unpackNext(value, "st-1")).toBe("/tasks/7?x=1");
    expect(unpackNext(value, "st-2")).toBe("/");
    expect(unpackNext(value, null)).toBe("/");
    expect(unpackNext(undefined, "st-1")).toBe("/");
  });
  it("ein manipuliertes Ziel wird abgelehnt", () => {
    expect(unpackNext(`${encodeURIComponent("st-1")}|${encodeURIComponent("//evil.test")}`, "st-1")).toBe("/");
    expect(packNext("s", "https://evil.test")).toBe(`s|${encodeURIComponent("/")}`);
    expect(unpackNext("kaputt%", "x")).toBe("/");
  });
});

describe("gate (Proxy-Entscheidung)", () => {
  const base: GateInput = { pathname: "/", authState: "active", hasSessionCookie: false, legacy: { mode: "open", passwordOk: false } };
  it("mit auth-Plugin: ohne Cookie zur Anmeldung, mit Cookie durch", () => {
    expect(gate(base)).toEqual({ kind: "login" });
    expect(gate({ ...base, hasSessionCookie: true })).toEqual({ kind: "pass" });
  });
  it("/login und /auth/callback/* sind ausgenommen", () => {
    for (const pathname of ["/login", "/auth/callback/github", "/auth/expired"]) expect(gate({ ...base, pathname })).toEqual({ kind: "pass" });
    expect(gate({ ...base, pathname: "/auth/callbackx" })).toEqual({ kind: "login" });
  });
  it("mit auth-Plugin ist das Passwort abgeschaltet: das Passwort-Cookie genügt nicht", () => {
    expect(gate({ ...base, legacy: { mode: "password", passwordOk: true } })).toEqual({ kind: "login" });
  });
  it("ohne auth-Plugin gilt wie bisher", () => {
    expect(gate({ ...base, authState: "inactive" })).toEqual({ kind: "pass" });
    expect(gate({ ...base, authState: "inactive", legacy: { mode: "password", passwordOk: false } })).toEqual({ kind: "login" });
    expect(gate({ ...base, authState: "inactive", legacy: { mode: "password", passwordOk: true } })).toEqual({ kind: "pass" });
    expect(gate({ ...base, authState: "inactive", pathname: "/login", legacy: { mode: "password", passwordOk: false } })).toEqual({ kind: "pass" });
    expect(gate({ ...base, authState: "inactive", legacy: { mode: "refuse", reason: "x", passwordOk: false } })).toEqual({ kind: "refuse", reason: "x" });
  });
  it("unbekannt (Server nicht erreichbar): geschlossen, auch mit Cookie oder Passwort", () => {
    expect(gate({ ...base, authState: "unknown", hasSessionCookie: true })).toEqual({ kind: "login" });
    expect(gate({ ...base, authState: "unknown", legacy: { mode: "open", passwordOk: true } })).toEqual({ kind: "login" });
    expect(gate({ ...base, authState: "unknown", pathname: "/login" })).toEqual({ kind: "pass" });
  });
});
