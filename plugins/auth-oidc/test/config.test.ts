import { describe, expect, it } from "vitest";
import { parseConfig, validateIssuer } from "../src/config.js";

const u = (scheme: string, host: string, rest = "") => `${scheme}://${host}${rest}`;

describe("validateIssuer", () => {
  it("nimmt https und Loopback über http an", () => {
    for (const ok of [u("https", "id.example.org"), u("https", "id.example.org", "/realms/quine/"), u("http", "localhost:8080", "/r"), u("http", "127.0.0.1:1"), u("http", "[::1]:8080")])
      expect(validateIssuer(ok), ok).toBeNull();
  });
  it("lehnt Unzulässiges ab", () => {
    for (const bad of ["", "id.example.org", u("ftp", "x.org"), u("http", "id.example.org"), u("http", "localhost.evil.example"), u("http", "localhost@evil.example"), u("https", "a:b@id.example.org"), u("https", "id.example.org", "/a?x=1"), u("https", "id.example.org", "/a#f"), ` ${u("https", "id.example.org")}`])
      expect(validateIssuer(bad), bad).not.toBeNull();
  });
});

describe("parseConfig", () => {
  it("Standardwerte; leerer Issuer = nicht eingerichtet", () => {
    expect(parseConfig({})).toEqual({ issuer: "", usernameClaim: "preferred_username", groupsClaim: "groups", groupsScope: "", caFile: undefined });
    expect(parseConfig(undefined).issuer).toBe("");
  });
  it("übernimmt gesetzte Werte", () => {
    expect(parseConfig({ issuer: "x", usernameClaim: "upn", groupsClaim: "roles", groupsScope: "g", caFile: "/ca.pem" })).toEqual({ issuer: "x", usernameClaim: "upn", groupsClaim: "roles", groupsScope: "g", caFile: "/ca.pem" });
  });
});
