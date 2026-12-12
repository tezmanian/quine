import { mkdirSync, mkdtempSync, readFileSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { PrunedStore, deleteRunFiles, pickOldestUntilBelow, scanRunFiles, totalBytes, type RunFileKind } from "../src/run-files.js";
import { RunHistory } from "../src/run-history.js";
import { PatchStore } from "../src/patch-store.js";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const dir = (): string => mkdtempSync(join(tmpdir(), "quine-runfiles-"));
const NOW = () => new Date("2026-12-11T10:00:00Z");

describe("scanRunFiles", () => {
  it("zählt Verlauf und Patch je Lauf, ignoriert ungültige Namen und Symlinks, fehlender Ordner = leer", async () => {
    const d = dir();
    expect((await scanRunFiles(d)).size).toBe(0);
    mkdirSync(join(d, "runs", "b"), { recursive: true });
    writeFileSync(join(d, "runs", "a.jsonl"), "x".repeat(100));
    writeFileSync(join(d, "runs", "b.jsonl"), "x".repeat(10));
    writeFileSync(join(d, "runs", "b", "changes.patch"), "y".repeat(40));
    writeFileSync(join(d, "runs", "..bad.jsonl"), "zzz");
    writeFileSync(join(d, "runs", "ba d.jsonl"), "zzz");
    writeFileSync(join(d, "runs", "notes.txt"), "zzz");
    mkdirSync(join(d, "outside"));
    writeFileSync(join(d, "outside", "o.jsonl"), "q".repeat(500));
    symlinkSync(join(d, "outside"), join(d, "runs", "link"));
    const usage = await scanRunFiles(d);
    expect([...usage.keys()].sort()).toEqual(["a", "b"]);
    expect(usage.get("b")?.bytes).toBe(50);
    expect(totalBytes(usage.values())).toBe(150);
  });
});

describe("scanRunFiles: Artefakte", () => {
  it("zählt reguläre Dateien in artifacts/ (auch verschachtelt) mit, Symlinks nicht", async () => {
    const d = dir();
    const base = join(d, "runs", "r1", "artifacts");
    mkdirSync(join(base, "sub"), { recursive: true });
    writeFileSync(join(d, "runs", "r1", "changes.patch"), "p".repeat(10));
    writeFileSync(join(base, "a.txt"), "a".repeat(100));
    writeFileSync(join(base, "sub", "b.txt"), "b".repeat(200));
    mkdirSync(join(d, "outside"));
    writeFileSync(join(d, "outside", "big.txt"), "x".repeat(5000));
    symlinkSync(join(d, "outside", "big.txt"), join(base, "link.txt"));
    symlinkSync(join(d, "outside"), join(base, "dirlink"));
    expect((await scanRunFiles(d)).get("r1")?.bytes).toBe(310);
  });

  it("deleteRunFiles: Marker artifacts nur, wenn es Artefakte gab", async () => {
    const d = dir();
    const pruned = new PrunedStore({ dataDir: d, log });
    const kinds: RunFileKind[] = [{ name: "artifacts", remove: async (id) => id === "r1" }];
    expect(await deleteRunFiles("r1", kinds, pruned, "retention", NOW)).toEqual({ deleted: true, history: false, patch: false, artifacts: true });
    expect(pruned.get("r1")).toMatchObject({ artifacts: true, history: false });
    expect(await deleteRunFiles("r2", kinds, pruned, "retention", NOW)).toMatchObject({ deleted: false });
    expect(pruned.get("r2")).toBeUndefined();
  });
});

describe("deleteRunFiles", () => {
  it("löscht Verlauf und Patch samt Ordner, setzt den Marker; ungültige ID tut nichts", async () => {
    const d = dir();
    const history = new RunHistory(d, NOW, log);
    const patches = new PatchStore(d, log);
    const pruned = new PrunedStore({ dataDir: d, log });
    history.setPrunedLookup((id) => pruned.get(id));
    history.append("r1", { type: "message", text: "hi" } as never);
    await patches.save("r1", new TextEncoder().encode("diff"));
    const kinds: RunFileKind[] = [
      { name: "history", remove: (id) => history.deleteRun(id) },
      { name: "patch", remove: async (id) => { const had = (await patches.info(id)) !== null; await patches.delete(id); return had; } },
    ];
    expect((await history.read("r1")).deleted).toBe(false);
    expect(await deleteRunFiles("r1", kinds, pruned, "size", NOW)).toEqual({ deleted: true, history: true, patch: true, artifacts: false });
    expect(existsSync(join(d, "runs", "r1.jsonl"))).toBe(false);
    expect(existsSync(join(d, "runs", "r1"))).toBe(false);
    expect(pruned.get("r1")).toEqual({ at: "2026-12-11T10:00:00.000Z", reason: "size", history: true, patch: true });
    expect(await history.read("r1")).toMatchObject({ events: [], deleted: true });
    expect(JSON.parse(readFileSync(join(d, "runs-pruned.json"), "utf8")).r1.reason).toBe("size");
    // zweites Mal: nichts mehr zu löschen, Marker bleibt
    expect(await deleteRunFiles("r1", kinds, pruned, "retention", NOW)).toEqual({ deleted: false, history: false, patch: false, artifacts: false });
    expect(pruned.get("r1")?.reason).toBe("size");
    expect(await deleteRunFiles("../x", kinds, pruned, "size", NOW)).toEqual({ deleted: false, history: false, patch: false, artifacts: false });
    expect(pruned.get("../x")).toBeUndefined();
  });

  it("ein Fehler bei einer Dateiart stoppt die anderen nicht, wird danach geworfen", async () => {
    const d = dir();
    const pruned = new PrunedStore({ dataDir: d, log });
    const done: string[] = [];
    const kinds: RunFileKind[] = [
      { name: "history", remove: async () => { throw new Error("kaputt"); } },
      { name: "patch", remove: async () => { done.push("patch"); return true; } },
    ];
    await expect(deleteRunFiles("r2", kinds, pruned, "size", NOW)).rejects.toThrow("kaputt");
    expect(done).toEqual(["patch"]);
    expect(pruned.get("r2")?.patch).toBe(true);
  });

  it("ein nie vorhandener Verlauf ist nicht „gelöscht“", async () => {
    const d = dir();
    const history = new RunHistory(d, NOW, log);
    const pruned = new PrunedStore({ dataDir: d, log });
    history.setPrunedLookup((id) => pruned.get(id));
    await pruned.set("r3", { at: "x", reason: "retention", history: false, patch: true });
    expect((await history.read("r3")).deleted).toBe(false);
  });
});

describe("PrunedStore", () => {
  it("überlebt Neustart; kaputte Datei gilt als leer", async () => {
    const d = dir();
    const a = new PrunedStore({ dataDir: d, log });
    await a.set("r1", { at: "t", reason: "size", history: true, patch: false });
    const b = new PrunedStore({ dataDir: d, log });
    await b.load();
    expect(b.get("r1")?.reason).toBe("size");
    writeFileSync(join(d, "runs-pruned.json"), "{kaputt");
    const c = new PrunedStore({ dataDir: d, log });
    await c.load();
    expect(c.get("r1")).toBeUndefined();
  });
});

describe("pickOldestUntilBelow", () => {
  const u = (runId: string, bytes: number, mtimeMs: number) => ({ runId, bytes, mtimeMs });
  it("wählt die ältesten, bis die Grenze unterschritten ist", () => {
    const c = [u("c", 50, 3), u("a", 50, 1), u("b", 50, 2)];
    expect(pickOldestUntilBelow(c, 150, 100).map((x) => x.runId)).toEqual(["a"]);
    expect(pickOldestUntilBelow(c, 150, 40).map((x) => x.runId)).toEqual(["a", "b", "c"]);
    expect(pickOldestUntilBelow(c, 150, 200)).toEqual([]);
  });
});
