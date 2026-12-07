import { describe, expect, it } from "vitest";
import { challengeFor, deriveVerifier } from "../src/index.js";

describe("PKCE", () => {
  it("S256-Challenge entspricht dem Testvektor aus RFC 7636, Anhang B", () => {
    expect(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("Verifier ist deterministisch, 43 Zeichen lang und base64url", () => {
    const v = deriveVerifier("geheim", "state-1");
    expect(v).toBe(deriveVerifier("geheim", "state-1"));
    expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("anderer state oder anderes Secret ergibt einen anderen Verifier", () => {
    const v = deriveVerifier("geheim", "state-1");
    expect(deriveVerifier("geheim", "state-2")).not.toBe(v);
    expect(deriveVerifier("anders", "state-1")).not.toBe(v);
  });
});
