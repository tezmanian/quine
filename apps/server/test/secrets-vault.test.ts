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

describe("Tresor: Bereich agents und Versionszähler (Entscheidung 0048)", () => {
  const wert = (n: number) => ["wert", "nummer", String(n), "x".repeat(10)].join("-");

  it("Version startet bei 1, zählt bei jedem Setzen hoch und steht nie in list oder Metadaten", async () => {
    const v = make(tempDir());
    const meta = await v.set("agents", "TOKEN_A", wert(1), "a");
    expect(JSON.stringify(meta)).not.toContain("version");
    expect((await v.resolveWithVersion("agents", "TOKEN_A"))?.version).toBe(1);
    await v.set("agents", "TOKEN_A", wert(2), "a");
    expect(await v.resolveWithVersion("agents", "TOKEN_A")).toMatchObject({ value: wert(2), version: 2, updatedBy: "a" });
    expect(JSON.stringify(await v.list())).not.toContain("version");
    expect(await v.resolveWithVersion("agents", "FEHLT")).toBeUndefined();
  });

  it("Altdatei ohne Feld version gilt als Version 1 und bleibt lesbar", async () => {
    const dir = tempDir();
    const v = make(dir);
    await v.set("agents", "TOKEN_A", wert(1), "a");
    const path = join(dir, "secrets.json");
    const data = JSON.parse(readFileSync(path, "utf8")) as { secrets: Record<string, unknown>[] };
    for (const e of data.secrets) delete e["version"];
    writeFileSync(path, JSON.stringify(data));
    expect((await v.resolveWithVersion("agents", "TOKEN_A"))?.version).toBe(1);
    expect(await v.compareAndSet("agents", "TOKEN_A", 1, wert(2), "job")).toEqual({ applied: true, version: 2 });
  });

  it("compareAndSet: aktuelle Version übernimmt, veraltete verwirft, gleicher Wert wird nicht geschrieben", async () => {
    const v = make(tempDir());
    await v.set("agents", "TOKEN_A", wert(1), "a");
    expect(await v.compareAndSet("agents", "TOKEN_A", 1, wert(2), "job-1")).toEqual({ applied: true, version: 2 });
    expect(await v.compareAndSet("agents", "TOKEN_A", 1, wert(3), "job-2")).toEqual({ applied: false, reason: "stale" });
    expect((await v.resolveWithVersion("agents", "TOKEN_A"))?.value).toBe(wert(2));
    expect(await v.compareAndSet("agents", "TOKEN_A", 2, wert(2), "job-3")).toEqual({ applied: false, reason: "unchanged" });
    expect((await v.resolveWithVersion("agents", "TOKEN_A"))?.version).toBe(2);
    expect(await v.compareAndSet("agents", "FEHLT", 1, wert(2), "job")).toEqual({ applied: false, reason: "stale" });
    await expect(v.compareAndSet("agents", "TOKEN_A", 2, "zwei\nzeilen", "job")).rejects.toMatchObject({ code: "invalid" });
  });

  it("parallele Rückgaben mit derselben Version: genau eine gewinnt", async () => {
    const v = make(tempDir());
    await v.set("agents", "TOKEN_A", wert(1), "a");
    const results = await Promise.all([2, 3, 4, 5].map((n) => v.compareAndSet("agents", "TOKEN_A", 1, wert(n), `job-${n}`)));
    expect(results.filter((r) => r.applied)).toHaveLength(1);
    expect(results.filter((r) => !r.applied).every((r) => !r.applied && r.reason === "stale")).toBe(true);
    expect((await v.resolveWithVersion("agents", "TOKEN_A"))?.version).toBe(2);
  });

  it("agents und Projekt sind getrennt; reservierte Namen sind für list und resolve (MCP, Benachrichtigungen) unsichtbar", async () => {
    const v = make(tempDir());
    v.reserveNames(() => ["TOKEN_A"]);
    await v.set("agents", "TOKEN_A", wert(1), "a");
    await v.set("p1", "TOKEN_A", wert(2), "a");
    await v.set("p1", "anderes", wert(3), "a");
    expect((await v.resolveWithVersion("agents", "TOKEN_A"))?.value).toBe(wert(1));
    expect((await v.resolveWithVersion("p1", "TOKEN_A"))?.value).toBe(wert(2));
    expect((await v.list()).map((m) => `${m.scope}/${m.name}`)).toEqual(["p1/anderes"]);
    expect((await v.listAgentSecrets()).map((m) => `${m.scope}/${m.name}`)).toEqual(["agents/TOKEN_A", "p1/TOKEN_A"]);
    await expect(v.resolve("agents", ["TOKEN_A"])).rejects.toMatchObject({ code: "not_found" });
    await expect(v.resolve("p1", ["TOKEN_A"])).rejects.toMatchObject({ code: "not_found" });
    expect(await v.resolve("p1", ["anderes"])).toEqual({ anderes: wert(3) });
    expect((await v.valuesOf(["TOKEN_A"])).map((x) => x.value).sort()).toEqual([wert(1), wert(2)]);
  });

  it("Fehler und Metadaten enthalten nie den Wert", async () => {
    const dir = tempDir();
    await make(dir).set("agents", "TOKEN_A", wert(1), "a");
    const err = await make(dir, OTHER).resolveWithVersion("agents", "TOKEN_A").catch((e: unknown) => e);
    expect((err as VaultError).code).toBe("decrypt_failed");
    expect((err as Error).message).not.toContain(wert(1));
    const stale = await make(dir).compareAndSet("agents", "TOKEN_A", 9, wert(2), "job");
    expect(JSON.stringify(stale)).not.toContain(wert(1));
  });
});
