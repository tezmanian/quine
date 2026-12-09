import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import {
  CredentialService,
  MAX_CONCURRENT,
  ONE_TIME_LENGTH,
  generateOneTimePassword,
  parseHash,
  validatePassword,
  type ScryptFn,
} from "../src/credentials.js";
import { ApiError } from "../src/errors.js";
import { setup, sleep } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const GOOD = "ein-sehr-gutes-passwort";

interface Stats {
  active: number;
  max: number;
  calls: { N: number; r: number; p: number; maxmem: number; salt: string }[];
  delayMs: number;
}

/** Fake für scrypt: zählt gleichzeitige Läufe und rechnet deterministisch (SHA-256 über Salt und Passwort). */
function fakeScrypt(stats: Stats): ScryptFn {
  return async (password, salt, keylen, options) => {
    stats.active++;
    stats.max = Math.max(stats.max, stats.active);
    stats.calls.push({ N: Number(options.N), r: Number(options.r), p: Number(options.p), maxmem: Number(options.maxmem), salt: salt.toString("hex") });
    await sleep(stats.delayMs);
    stats.active--;
    return createHash("sha256").update(salt).update(password).digest().subarray(0, keylen);
  };
}
const newStats = (delayMs = 10): Stats => ({ active: 0, max: 0, calls: [], delayMs });

function recordingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const push = (msg: string, data?: unknown): number => lines.push(`${msg} ${JSON.stringify(data ?? "")}`);
  return { lines, logger: { debug: push, info: push, warn: push, error: push } };
}

async function service(over: Partial<ConstructorParameters<typeof CredentialService>[0]> = {}, stats = newStats()) {
  const h = await setup();
  const { logger, lines } = recordingLogger();
  const svc = new CredentialService({ storage: h.quine.storage, now: () => new Date("2026-12-08T10:00:00Z"), log: logger, scrypt: fakeScrypt(stats), ...over });
  return { h, svc, stats, lines };
}

describe("Hash", () => {
  it("Format $scrypt$ln=17,r=8,p=1$<salt>$<hash> mit den Parametern aus Entscheidung 0023", async () => {
    const { svc, stats } = await service();
    const hash = await svc.hash(GOOD);
    expect(hash).toMatch(/^\$scrypt\$ln=17,r=8,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    const parsed = parseHash(hash);
    expect(parsed?.salt.length).toBe(16);
    expect(parsed?.key.length).toBe(32);
    const call = stats.calls[0];
    expect(call).toMatchObject({ N: 2 ** 17, r: 8, p: 1 });
    expect(call?.maxmem).toBeGreaterThan(128 * 2 ** 17 * 8);
  });

  it("zwei Hashes desselben Passworts haben verschiedene Salze", async () => {
    const { svc } = await service();
    expect(await svc.hash(GOOD)).not.toBe(await svc.hash(GOOD));
  });

  it("der Quelltext benutzt nur die asynchrone Variante", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "credentials.ts"), "utf8");
    expect(source).not.toMatch(/scryptSync/);
    expect(source).toMatch(/timingSafeEqual/);
  });
});

describe("verify", () => {
  it("richtig, falsch und unbekannt: unbekannt und falsch sind gleich (und rechnen gleich viel)", async () => {
    const { svc, stats } = await service();
    const { user } = await svc.createUser({ login: "Ada", displayName: "Ada L.", role: "member" });
    const { oneTimePassword } = await svc.resetPassword(user.id);
    stats.calls.length = 0;
    expect(await svc.verify("ADA", oneTimePassword)).toEqual({ subject: user.id, login: "ada", name: "Ada L.", mustChange: true });
    expect(stats.calls).toHaveLength(1);
    stats.calls.length = 0;
    expect(await svc.verify("ada", "falsches-passwort-xyz")).toBeUndefined();
    const wrong = stats.calls.splice(0);
    expect(await svc.verify("niemand", "falsches-passwort-xyz")).toBeUndefined();
    const unknown = stats.calls.splice(0);
    expect(wrong).toHaveLength(1);
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({ N: wrong[0]?.N, r: wrong[0]?.r, p: wrong[0]?.p });
  });

  it("leere oder überlange Eingaben werden abgewiesen", async () => {
    const { svc } = await service();
    expect(await svc.verify("", "x")).toBeUndefined();
    expect(await svc.verify("ada", "")).toBeUndefined();
    expect(await svc.verify("ada", "a".repeat(5000))).toBeUndefined();
  });

  it("Neu-Hashen nach erfolgreichem Login, wenn sich die Standard-Parameter geändert haben", async () => {
    const { h, svc } = await service({ params: { ln: 10, r: 8, p: 1 } });
    const { user, oneTimePassword } = await svc.createUser({ login: "ada", role: "viewer" });
    const store = h.quine.storage.auth;
    expect((await store?.credentials.get(user.id))?.hash).toContain("$scrypt$ln=10,r=8,p=1$");
    const newer = new CredentialService({ storage: h.quine.storage, now: () => new Date("2026-12-08T11:00:00Z"), scrypt: fakeScrypt(newStats()) });
    expect(await newer.verify("ada", oneTimePassword)).toMatchObject({ subject: user.id });
    const after = await store?.credentials.get(user.id);
    expect(after?.hash).toContain("$scrypt$ln=17,r=8,p=1$");
    expect(after?.updatedAt).toBe("2026-12-08T11:00:00.000Z");
    expect(await newer.verify("ada", oneTimePassword)).toMatchObject({ subject: user.id }); // mit dem neuen Hash
  });
});

describe("Passwortregeln und Einmalpasswort", () => {
  it.each([
    [11, false],
    [12, true],
    [256, true],
    [257, false],
  ])("%i Zeichen: erlaubt = %s", (length, ok) => {
    const run = (): string => validatePassword("a".repeat(length));
    if (ok) expect(run()).toHaveLength(length);
    else expect(run).toThrow(ApiError);
  });

  it("changePassword prüft dieselbe Regel", async () => {
    const { h, svc } = await service();
    const { user, oneTimePassword } = await svc.createUser({ login: "ada", role: "viewer" });
    await expect(svc.changePassword(user.id, oneTimePassword, "a".repeat(11), undefined)).rejects.toMatchObject({ code: "invalid_password" });
    await expect(svc.changePassword(user.id, "falsch-falsch-falsch", GOOD, undefined)).rejects.toMatchObject({ code: "wrong_password" });
    await svc.changePassword(user.id, oneTimePassword, "a".repeat(256), undefined);
    expect((await h.quine.storage.auth?.credentials.get(user.id))?.mustChange).toBe(false);
  });

  it("das Einmalpasswort hat 20 Zeichen und ist zufällig", () => {
    const seen = new Set(Array.from({ length: 50 }, generateOneTimePassword));
    expect(seen.size).toBe(50);
    for (const p of seen) expect(p).toMatch(new RegExp(`^[A-Za-z2-9]{${ONE_TIME_LENGTH}}$`));
    expect(ONE_TIME_LENGTH).toBe(20);
  });
});

describe("Begrenzung der scrypt-Läufe", () => {
  it("höchstens 2 gleichzeitig; weitere warten und laufen danach", async () => {
    const { svc, stats } = await service({}, newStats(30));
    const results = await Promise.all(Array.from({ length: 7 }, (_, i) => svc.hash(`passwort-nummer-${i}`)));
    expect(results).toHaveLength(7);
    expect(stats.calls).toHaveLength(7);
    expect(stats.max).toBe(MAX_CONCURRENT);
    expect(MAX_CONCURRENT).toBe(2);
  });

  it("die Warteschlange hat eine Obergrenze: weitere Prüfungen werden mit 503 abgewiesen", async () => {
    const { svc, stats } = await service({ maxQueue: 1 }, newStats(50));
    const runs = Array.from({ length: 4 }, (_, i) => svc.hash(`passwort-nummer-${i}`).then(() => "ok", (e: unknown) => (e as ApiError).code));
    expect(await Promise.all(runs)).toEqual(["ok", "ok", "ok", "busy"]);
    expect(stats.max).toBe(2);
  });

  it("die Wartezeit ist begrenzt", async () => {
    const { svc } = await service({ maxWaitMs: 20 }, newStats(150));
    const runs = Array.from({ length: 3 }, (_, i) => svc.hash(`passwort-nummer-${i}`).then(() => "ok", (e: unknown) => (e as ApiError).code));
    expect(await Promise.all(runs)).toEqual(["ok", "ok", "busy"]);
  });
});

describe("Hash und Passwort bleiben aus Logs und Fehlern", () => {
  it("weder Log noch Fehlermeldungen noch Ereignisse enthalten Hash oder Passwörter", async () => {
    const { h, svc, lines } = await service({ params: { ln: 10, r: 8, p: 1 } });
    const secrets: string[] = [GOOD, "falsches-passwort-xyz"];
    const messages: string[] = [];
    const { user, oneTimePassword } = await svc.createUser({ login: "ada", role: "viewer" });
    secrets.push(oneTimePassword);
    const hash = (await h.quine.storage.auth?.credentials.get(user.id))?.hash ?? "";
    await svc.verify("ada", "falsches-passwort-xyz");
    for (const run of [
      () => svc.changePassword(user.id, "falsches-passwort-xyz", GOOD, undefined),
      () => svc.changePassword(user.id, oneTimePassword, "kurz", undefined),
      () => svc.createUser({ login: "ADA", role: "viewer" }),
      () => svc.resetPassword("gibt-es-nicht"),
    ]) {
      const error = await run().then(() => undefined, (e: unknown) => e);
      messages.push(error instanceof Error ? error.message : String(error));
    }
    const everything = [...lines, ...messages, ...h.events.map((e) => JSON.stringify(e))].join("\n");
    for (const secret of [...secrets, hash, hash.split("$").pop() ?? "x"]) expect(everything).not.toContain(secret);
  });
});
