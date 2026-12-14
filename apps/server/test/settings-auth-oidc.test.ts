import { describe, expect, it } from "vitest";
import { FORMAT_VALIDATORS, REGISTRY, SECTIONS, validateHttpsUrl } from "../src/settings.js";

const oidc = REGISTRY.filter((e) => e.section === "auth-oidc");
const def = (key: string) => oidc.find((e) => e.key === key)!;
/** URL erst zur Laufzeit zusammengesetzt */
const url = (scheme: string, host: string, rest = "") => `${scheme}://${host}${rest}`;

describe("Einstellungen auth-oidc (Entscheidung 0044, Baustein B)", () => {
  it("Abschnitt und Schlüssel sind vorhanden, alle global und ohne Hinweis „wirkt noch nicht“ (das Plugin wertet sie aus)", () => {
    expect(SECTIONS.map((s) => s.id)).toContain("auth-oidc");
    expect(oidc.map((e) => e.key).sort()).toEqual(["auth.oidc.groupsClaim", "auth.oidc.groupsScope", "auth.oidc.issuer", "auth.oidc.usernameClaim"]);
    for (const e of oidc) {
      expect(e.scope).toBe("global");
      expect(e.notYetEffective).toBeUndefined();
    }
  });

  it("Standard aus: Issuer leer, Claim-Standards", () => {
    expect(def("auth.oidc.issuer")).toMatchObject({ default: "", format: "https-url" });
    expect(def("auth.oidc.usernameClaim")).toMatchObject({ default: "preferred_username" });
    expect(def("auth.oidc.groupsClaim")).toMatchObject({ default: "groups" });
    expect(def("auth.oidc.groupsScope")).toMatchObject({ default: "" });
    for (const e of oidc) expect(e.schema.safeParse(e.default).success).toBe(true);
  });

  it("Format ist registriert", () => {
    expect(FORMAT_VALIDATORS["https-url"]).toBe(validateHttpsUrl);
  });

  it("nimmt https, Pfad, abschließenden / und Loopback über http an; leer = aus", () => {
    for (const ok of [
      "",
      url("https", "id.example.org"),
      url("https", "id.example.org", "/realms/quine"),
      url("https", "id.example.org", "/realms/quine/"),
      url("https", "ID.Example.org:8443", "/Realms/Quine"),
      url("http", "localhost:8080", "/realms/quine"),
      url("http", "127.0.0.1:8080"),
      url("http", "[::1]:8080"),
    ])
      expect(validateHttpsUrl(ok), ok).toBeNull();
    expect(def("auth.oidc.issuer").schema.safeParse(url("https", "id.example.org", "/")).success).toBe(true);
  });

  it("lehnt andere Schemata, fremde http-Hosts, Zugangsdaten, Query und Fragment ab", () => {
    for (const bad of [
      url("ftp", "id.example.org"),
      "id.example.org",
      "/realms/quine",
      url("http", "id.example.org"),
      url("http", "localhost.evil.example"),
      url("http", "127.0.0.1.evil.example"),
      url("http", "localhost@evil.example"),
      url("https", "user:pw@id.example.org"),
      url("https", "user@id.example.org"),
      url("https", "id.example.org", "/a?x=1"),
      url("https", "id.example.org", "?"),
      url("https", "id.example.org", "/a#frag"),
      url("https", "id.example.org", "#"),
      ` ${url("https", "id.example.org")}`,
      url("https", "id example.org"),
    ])
      expect(validateHttpsUrl(bad), bad).not.toBeNull();
    expect(def("auth.oidc.issuer").schema.safeParse(url("http", "evil.example")).success).toBe(false);
  });

  it("prüft Claim-Namen und Scope", () => {
    for (const key of ["auth.oidc.usernameClaim", "auth.oidc.groupsClaim"]) {
      expect(def(key).schema.safeParse("upn").success).toBe(true);
      expect(def(key).schema.safeParse("").success).toBe(false);
      expect(def(key).schema.safeParse("a b").success).toBe(false);
      expect(def(key).schema.safeParse("x".repeat(101)).success).toBe(false);
    }
    const scope = def("auth.oidc.groupsScope");
    expect(scope.schema.safeParse("").success).toBe(true);
    expect(scope.schema.safeParse("groups").success).toBe(true);
    expect(scope.schema.safeParse("two words").success).toBe(false);
    expect(scope.schema.safeParse("tab\t").success).toBe(false);
  });


  it("kein Secret oder Client-Zugang als Einstellung", () => {
    for (const e of oidc) expect(e.key).not.toMatch(/secret|client|token|password/i);
    for (const e of REGISTRY) expect(e.key).not.toMatch(/oidc.*(client|secret)/i);
  });
});
