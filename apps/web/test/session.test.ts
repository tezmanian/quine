import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SESSION_TTL_MS, accessMode, checkPassword, createSessionToken, isLoopbackHost, safeNext, verifySessionToken } from "@/lib/session";

describe("accessMode (Entscheidung 0014, Punkt 2)", () => {
  it("ohne Passwort offen, aber nur auf lokalen Adressen", () => {
    expect(accessMode({})).toEqual({ mode: "open" });
    for (const host of ["127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]"]) expect(accessMode({ QUINE_WEB_HOST: host })).toEqual({ mode: "open" });
  });

  it("nicht lokale Adresse ohne Passwort wird verweigert; ein leeres Passwort zählt als keins", () => {
    for (const host of ["0.0.0.0", "192.168.0.10", "::", "quine.example.org"]) {
      const mode = accessMode({ QUINE_WEB_HOST: host });
      expect(mode.mode).toBe("refuse");
      expect(JSON.stringify(mode)).toContain("QUINE_WEB_PASSWORD");
    }
    expect(accessMode({ QUINE_WEB_HOST: "0.0.0.0", QUINE_WEB_PASSWORD: "   " }).mode).toBe("refuse");
  });

  it("mit Passwort immer mit Anmeldung, auch lokal", () => {
    expect(accessMode({ QUINE_WEB_PASSWORD: "geheim" })).toEqual({ mode: "password" });
    expect(accessMode({ QUINE_WEB_HOST: "0.0.0.0", QUINE_WEB_PASSWORD: "geheim" })).toEqual({ mode: "password" });
  });

  it("isLoopbackHost", () => {
    expect(isLoopbackHost(" 127.0.0.1 ")).toBe(true);
    expect(isLoopbackHost("127.0.0.2")).toBe(false);
  });
});

describe("Sitzung", () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);

  it("ein frisches Token gilt bis zum Ablauf, dann nicht mehr", () => {
    const token = createSessionToken("geheim", now);
    expect(verifySessionToken(token, "geheim", now + 1000)).toBe(true);
    expect(verifySessionToken(token, "geheim", now + SESSION_TTL_MS - 1)).toBe(true);
    expect(verifySessionToken(token, "geheim", now + SESSION_TTL_MS + 1)).toBe(false);
  });

  it("falsches Passwort, verändertes Token, Müll und fehlendes Token gelten nicht", () => {
    const token = createSessionToken("geheim", now);
    expect(verifySessionToken(token, "anderes", now)).toBe(false); // geändertes Passwort macht alle Sitzungen ungültig
    const [expires, mac] = token.split(".") as [string, string];
    expect(verifySessionToken(`${Number(expires) + 100000}.${mac}`, "geheim", now)).toBe(false); // verlängert
    expect(verifySessionToken(`${expires}.${mac.slice(0, -2)}xx`, "geheim", now)).toBe(false);
    for (const bad of ["", ".", "abc", "123.", ".abc", "99999999999999.zzz", undefined]) expect(verifySessionToken(bad, "geheim", now)).toBe(false);
  });

  it("das Passwort steht nicht im Token", () => {
    expect(createSessionToken("sehr-geheimes-passwort", now)).not.toContain("geheim");
  });

  it("checkPassword vergleicht ohne Längenunterschied-Abkürzung", () => {
    expect(checkPassword("geheim", "geheim")).toBe(true);
    expect(checkPassword("geheim ", "geheim")).toBe(false);
    expect(checkPassword("", "geheim")).toBe(false);
  });
});

describe("safeNext", () => {
  it("nur Pfade in der UI", () => {
    expect(safeNext("/tasks/1?x=2")).toBe("/tasks/1?x=2");
    for (const bad of [undefined, null, "", "tasks", "//evil.test", "/\\evil.test", "https://evil.test", "/x://y"]) expect(safeNext(bad as string | null | undefined)).toBe("/");
  });
});

describe("scripts/run.mjs", () => {
  const run = join(import.meta.dirname, "..", "scripts", "run.mjs");

  it("verweigert den Start außerhalb von 127.0.0.1 ohne Passwort (Exitcode 1, Meldung nennt die Variable)", () => {
    const result = spawnSync(process.execPath, [run], { env: { ...process.env, QUINE_WEB_HOST: "0.0.0.0", QUINE_WEB_PASSWORD: "" }, encoding: "utf8", timeout: 20_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("QUINE_WEB_PASSWORD");
    expect(result.stderr).toContain("0.0.0.0");
  });
});
