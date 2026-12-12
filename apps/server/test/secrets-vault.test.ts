import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SecretsVault, VaultError, parseKey } from "../src/secrets-vault.js";
import { silentLogger } from "../src/log.js";
import { tempDir } from "./helpers.js";

const KEY = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const VALUE = "ghp_geheimer-wert-1234567890";
const make = (dir: string, key: string | undefined | null = KEY) => new SecretsVault({ dataDir: dir, key: key ?? undefined, log: silentLogger, now: () => new Date("2026-12-12T10:00:00Z") });

describe("Tresor", () => {
  it("Round-Trip; Datei enthält keinen Klartext, Metadaten ohne Wert", async () => {
    const dir = tempDir();
    const v = make(dir);
    const meta = await v.set("p1", "github-token", VALUE, "admin-1");
    expect(meta).toEqual({ scope: "p1", name: "github-token", updatedBy: "admin-1", updatedAt: "2026-12-12T10:00:00.000Z" });
    const file = readFileSync(join(dir, "secrets.json"), "utf8");
    expect(file).not.toContain(VALUE);
    expect(file).not.toContain(Buffer.from(VALUE).toString("base64"));
    expect(await v.resolve("p1", ["github-token"])).toEqual({ "github-token": VALUE });
    expect(JSON.stringify(await v.list())).not.toContain(VALUE);
    // zweiter Schreibvorgang: andere IV
    const first = JSON.parse(file).secrets[0].iv;
    await v.set("p1", "github-token", VALUE, "admin-1");
    expect(JSON.parse(readFileSync(join(dir, "secrets.json"), "utf8")).secrets[0].iv).not.toBe(first);
  });

  it("falscher Schlüssel: Entschlüsselung scheitert ohne Wert in der Meldung", async () => {
    const dir = tempDir();
    await make(dir).set("p1", "t", VALUE, "a");
    const err = await make(dir, OTHER).resolve("p1", ["t"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultError);
    expect((err as VaultError).code).toBe("decrypt_failed");
    for (const secret of [VALUE, KEY, OTHER]) expect((err as Error).message).not.toContain(secret);
  });

  it("fehlender oder ungültiger Schlüssel verhindert Anlegen", async () => {
    const dir = tempDir();
    for (const key of [null, "", "zu-kurz", "xyz".repeat(30)]) {
      const v = make(dir, key);
      expect(v.available()).toBe(false);
      await expect(v.set("p1", "t", VALUE, "a")).rejects.toMatchObject({ code: "no_key" });
    }
    expect(() => parseKey("zu-kurz")).toThrow(/ungültig/);
    try {
      parseKey("zu-kurz-geheim");
    } catch (e) {
      expect((e as Error).message).not.toContain("geheim");
    }
  });

  it("Base64-Schlüssel", () => {
    expect(parseKey(Buffer.alloc(32, 7).toString("base64"))?.length).toBe(32);
  });

  it("Manipulation (Auth-Tag, Daten, Name/Scope vertauscht) wird erkannt", async () => {
    const dir = tempDir();
    const v = make(dir);
    await v.set("p1", "a", VALUE, "x");
    await v.set("p1", "b", "anderer-wert-9876543", "x");
    const path = join(dir, "secrets.json");
    const data = JSON.parse(readFileSync(path, "utf8")) as { secrets: { name: string; data: string; tag: string; scope: string }[] };
    const [a, b] = data.secrets as [(typeof data.secrets)[0], (typeof data.secrets)[0]];
    // Daten von a unter dem Namen b
    writeFileSync(path, JSON.stringify({ version: 1, secrets: [{ ...b, data: a.data, tag: a.tag }, a] }));
    await expect(v.resolve("p1", ["b"])).rejects.toMatchObject({ code: "decrypt_failed" });
    // Tag verändert
    writeFileSync(path, JSON.stringify({ version: 1, secrets: [{ ...a, tag: Buffer.alloc(16).toString("base64") }, b] }));
    await expect(v.resolve("p1", ["a"])).rejects.toMatchObject({ code: "decrypt_failed" });
    // anderer Geltungsbereich
    writeFileSync(path, JSON.stringify({ version: 1, secrets: [{ ...a, scope: "p2" }] }));
    await expect(v.resolve("p2", ["a"])).rejects.toMatchObject({ code: "decrypt_failed" });
  });

  it("löschen, ersetzen, ungültige Namen und Werte; beschädigte Datei wird nicht überschrieben", async () => {
    const dir = tempDir();
    const v = make(dir);
    await v.set("global", "x", "wert-eins-1234", "a");
    await v.set("global", "x", "wert-zwei-1234", "b");
    expect(await v.list()).toHaveLength(1);
    expect(await v.resolve("global", ["x"])).toEqual({ x: "wert-zwei-1234" });
    await expect(v.set("p", "bad name", "w", "a")).rejects.toMatchObject({ code: "invalid" });
    await expect(v.set("p", "n", "zwei\nzeilen", "a")).rejects.toMatchObject({ code: "invalid" });
    await v.delete("global", "x");
    await expect(v.delete("global", "x")).rejects.toMatchObject({ code: "not_found" });
    writeFileSync(join(dir, "secrets.json"), "{kaputt");
    await expect(v.set("p", "n", "wert-wert-1234", "a")).rejects.toMatchObject({ code: "corrupt" });
    expect(readFileSync(join(dir, "secrets.json"), "utf8")).toBe("{kaputt");
  });
});
