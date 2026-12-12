import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { ArtifactStore, validateArtifactPath } from "../src/artifact-store.js";
import { ApiError } from "../src/errors.js";
import { readZip, writeZip } from "../src/skill-zip.js";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const dir = (): string => mkdtempSync(join(tmpdir(), "quine-artifacts-"));
const zipOf = (files: Record<string, string>, extra: { path: string; data?: Buffer; symlink?: boolean }[] = []): Buffer =>
  writeZip([...Object.entries(files).map(([path, data]) => ({ path, data: Buffer.from(data), deflate: true })), ...extra.map((e) => ({ path: e.path, data: e.data ?? Buffer.alloc(0), ...(e.symlink ? { symlink: true } : {}) }))]);
const fails = async (p: Promise<unknown>, status: number, code: string): Promise<void> => {
  const error = await p.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect({ status: (error as ApiError).status, code: (error as ApiError).code }).toEqual({ status, code });
};
const text = async (s: NodeJS.ReadableStream): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
};

describe("validateArtifactPath", () => {
  it.each(["", "/etc/passwd", "../x", "a/../b", "a//b", "a/./b", "a\\b", "C:/x", "a:b", "a\u0000b", "a/\nb", ".git/config", "x/.quine/y", "a/", " a", "a /b", "x".repeat(501)])("lehnt %j ab", (p) => {
    expect(validateArtifactPath(p)).not.toBeNull();
  });
  it.each(["index.html", "a/b/c.png", "test-results/ü ber/trace.zip", ".hidden", "a.b/c"])("erlaubt %j", (p) => {
    expect(validateArtifactPath(p)).toBeNull();
  });
});

describe("ArtifactStore", () => {
  it("speichert, listet, liest und packt als ZIP; Byte-genau, ohne .tmp-Reste", async () => {
    const d = dir();
    const s = new ArtifactStore(d, log);
    expect(await s.list("r1")).toBeNull();
    const bin = Buffer.from([0, 1, 2, 255, 254]);
    const zip = writeZip([{ path: "report/index.html", data: Buffer.from("<h1>Hi</h1>"), deflate: true }, { path: "report/", data: Buffer.alloc(0) }, { path: "img/a.png", data: bin }]);
    expect(await s.save("r1", zip)).toEqual({ files: 2, bytes: 11 + 5 });
    const listing = await s.list("r1");
    expect(listing?.files).toEqual([{ path: "img/a.png", bytes: 5 }, { path: "report/index.html", bytes: 11 }]);
    expect(listing?.totalBytes).toBe(16);
    expect(Number.isNaN(Date.parse(listing?.createdAt ?? ""))).toBe(false);
    expect(await s.usage("r1")).toEqual({ files: 2, bytes: 16 });
    const one = await s.read("r1", "img/a.png");
    expect(one?.bytes).toBe(5);
    expect((await text(one!.stream)).equals(bin)).toBe(true);
    expect(await s.read("r1", "nope.txt")).toBeNull();
    expect(await s.read("r1", "img")).toBeNull(); // Ordner
    expect(readdirSync(join(d, "runs", "r1"))).toEqual(["artifacts"]);
    const z = await s.zip("r1");
    expect(z?.entries).toBe(2);
    const entries = readZip(await text(z!.stream), { maxEntries: 10, maxTotalBytes: 1000 });
    expect(entries.map((e) => [e.path, e.data.toString("latin1")])).toEqual([["img/a.png", bin.toString("latin1")], ["report/index.html", "<h1>Hi</h1>"]]);
    expect(await s.zip("r2")).toBeNull();
  });

  it("lehnt unzulässige Pfade im Upload ab (400) und schreibt nichts", async () => {
    const d = dir();
    const s = new ArtifactStore(d, log);
    for (const bad of ["../x", "/abs", "a\\b", "a:b", "a/../b", ".git/config", "a//b", ""]) {
      if (bad === "") continue;
      await fails(s.save("r1", zipOf({ [bad]: "x" })), 400, "invalid_artifact_path");
    }
    await fails(s.save("r1", zipOf({ ok: "x" }, [{ path: "link", data: Buffer.from("/etc/passwd"), symlink: true }])), 400, "invalid_artifact_path");
    await fails(s.save("r1", zipOf({ a: "x" }, [{ path: "a", data: Buffer.from("y") }])), 400, "invalid_artifact_path"); // doppelt
    await fails(s.save("r1", zipOf({ a: "x", "a/b": "y" })), 400, "invalid_artifact_path"); // Datei und Ordner
    await fails(s.save("r1", Buffer.from("kein zip, nur Text, aber lang genug fuer den Kopf")), 400, "invalid_request");
    await fails(s.save("r1", Buffer.alloc(0)), 400, "invalid_request");
    expect(existsSync(join(d, "runs", "r1", "artifacts"))).toBe(false);
    expect(existsSync(join(d, "runs", "r1")) ? readdirSync(join(d, "runs", "r1")) : []).toEqual([]);
  });

  it("Lauf-ID: ungültig → 400 beim Speichern, null beim Lesen", async () => {
    const s = new ArtifactStore(dir(), log);
    await fails(s.save("../evil", zipOf({ a: "x" })), 400, "invalid_request");
    expect(await s.list("../evil")).toBeNull();
    expect(await s.read("../evil", "a")).toBeNull();
    expect(await s.delete("../evil")).toBe(false);
  });

  it("Grenzen: Summe über der Grenze und zu viele Dateien → 413; genau die Grenze geht", async () => {
    const s = new ArtifactStore(dir(), log, 100, 3);
    await fails(s.save("r1", zipOf({ a: "x".repeat(60), b: "y".repeat(41) })), 413, "artifacts_too_large");
    expect((await s.save("r1", zipOf({ a: "x".repeat(60), b: "y".repeat(40) }))).bytes).toBe(100);
    await fails(s.save("r2", zipOf({ a: "1", b: "2", c: "3", d: "4" })), 413, "artifacts_too_large");
    expect((await s.save("r2", zipOf({ a: "1", b: "2", c: "3" }))).files).toBe(3);
  });

  it("Zip-Bombe: angegebene Größe über der Grenze wird vor dem Entpacken abgelehnt (413)", async () => {
    const s = new ArtifactStore(dir(), log, 1000, 10);
    const bomb = writeZip([{ path: "big.txt", data: Buffer.alloc(100_000, 0), deflate: true }]);
    expect(bomb.length).toBeLessThan(1000);
    await fails(s.save("r1", bomb), 413, "artifacts_too_large");
  });

  it("ein erneuter Upload ersetzt den ganzen Satz; ein leerer Satz löscht ihn", async () => {
    const d = dir();
    const s = new ArtifactStore(d, log);
    await s.save("r1", zipOf({ "a.txt": "alt", "b.txt": "alt" }));
    await s.save("r1", zipOf({ "c.txt": "neu" }));
    expect((await s.list("r1"))?.files.map((f) => f.path)).toEqual(["c.txt"]);
    expect(readdirSync(join(d, "runs", "r1"))).toEqual(["artifacts"]); // keine .tmp/.old
    await s.save("r1", writeZip([]));
    expect(await s.list("r1")).toBeNull();
  });

  it("löschen ist idempotent und meldet, ob es etwas gab; der leere Lauf-Ordner verschwindet", async () => {
    const d = dir();
    const s = new ArtifactStore(d, log);
    await s.save("r1", zipOf({ "a.txt": "x" }));
    expect(await s.delete("r1")).toBe(true);
    expect(existsSync(join(d, "runs", "r1"))).toBe(false);
    expect(await s.delete("r1")).toBe(false);
  });

  it("Symlinks im Speicher werden weder gelistet noch gelesen (Datei, Ordner, Elternordner)", async () => {
    const d = dir();
    const s = new ArtifactStore(d, log);
    await s.save("r1", zipOf({ "ok.txt": "ok", "sub/in.txt": "in" }));
    const base = join(d, "runs", "r1", "artifacts");
    const outside = join(d, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "geheim");
    symlinkSync(join(outside, "secret.txt"), join(base, "link.txt"));
    symlinkSync(outside, join(base, "dirlink"));
    expect((await s.list("r1"))?.files.map((f) => f.path)).toEqual(["ok.txt", "sub/in.txt"]);
    expect(await s.read("r1", "link.txt")).toBeNull();
    expect(await s.read("r1", "dirlink/secret.txt")).toBeNull();
    await fails(s.read("r1", "../../../outside/secret.txt"), 400, "invalid_artifact_path");
    expect((await s.zip("r1"))?.entries).toBe(2);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("geheim");
  });
});
