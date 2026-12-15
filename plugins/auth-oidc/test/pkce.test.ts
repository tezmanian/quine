import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { challengeFor, deriveNonce, deriveVerifier } from "../src/pkce.js";

describe("PKCE und nonce ohne Speicher", () => {
  it("sind deterministisch, 43 Zeichen base64url und voneinander verschieden", () => {
    const v = deriveVerifier("s1", "state-a");
    expect(v).toBe(deriveVerifier("s1", "state-a"));
    expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const n = deriveNonce("s1", "state-a");
    expect(n).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(n).not.toBe(v);
  });

  it("hängen von Secret und state ab", () => {
    expect(deriveVerifier("s1", "a")).not.toBe(deriveVerifier("s2", "a"));
    expect(deriveVerifier("s1", "a")).not.toBe(deriveVerifier("s1", "b"));
    expect(deriveNonce("s1", "a")).not.toBe(deriveNonce("s2", "a"));
    expect(deriveNonce("s1", "a")).not.toBe(deriveNonce("s1", "b"));
  });

  it("challengeFor ist S256 des Verifiers", () => {
    const v = deriveVerifier("s1", "a");
    expect(challengeFor(v)).toBe(createHash("sha256").update(v).digest("base64url"));
  });
});
