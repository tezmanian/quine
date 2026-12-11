import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { TaskArchiveStore } from "../src/task-archive.js";
import { tempDir } from "./helpers.js";

const logger = (warnings: string[] = []): Logger => ({ debug() {}, info() {}, error() {}, warn: (m: string) => void warnings.push(m) }) as unknown as Logger;
const make = (dir: string, warnings: string[] = []) => new TaskArchiveStore({ dataDir: dir, log: logger(warnings), now: () => new Date("2026-12-10T10:00:00.000Z") });

describe("TaskArchiveStore", () => {
  it("archiviert und holt zurück (idempotent, der erste Eintrag bleibt)", async () => {
    const s = make(tempDir());
    await s.load();
    expect(s.get("t1")).toBeUndefined();
    expect(await s.archive("t1", "ada")).toEqual({ state: "archived", at: "2026-12-10T10:00:00.000Z", by: "ada" });
    expect((await s.archive("t1", "bob")).by).toBe("ada");
    expect((await s.restore("t1", "bob")).state).toBe("restored");
    expect(s.get("t1")).toMatchObject({ state: "restored", by: "bob" });
  });

  it("merkt den Status; gleicher bleibt, abweichender ersetzt; alte Datei ohne Status lesbar", async () => {
    const dir = tempDir();
    const s = make(dir);
    await s.load();
    expect(await s.archive("t1", "ada", "failed")).toMatchObject({ status: "failed", by: "ada" });
    expect((await s.archive("t1", "bob", "failed")).by).toBe("ada");
    expect(await s.archive("t1", "bob", "done")).toMatchObject({ status: "done", by: "bob" });
    const b = make(dir);
    await b.load();
    expect(b.get("t1")?.status).toBe("done");
    const old = tempDir();
    writeFileSync(join(old, "task-archive.json"), JSON.stringify({ version: 1, tasks: { t2: { state: "archived", at: "2026-12-01T00:00:00.000Z", by: "x" } } }));
    const c = make(old);
    await c.load();
    expect(c.get("t2")).toEqual({ state: "archived", at: "2026-12-01T00:00:00.000Z", by: "x" });
  });

  it("ein Neustart lädt den Stand", async () => {
    const dir = tempDir();
    const a = make(dir);
    await a.load();
    await a.archive("t1", "ada");
    const b = make(dir);
    await b.load();
    expect(b.get("t1")).toMatchObject({ state: "archived", by: "ada" });
    expect(JSON.parse(readFileSync(join(dir, "task-archive.json"), "utf8")).version).toBe(1);
  });

  it("eine kaputte Datei gilt als leer, mit Warnung", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "task-archive.json"), "{kaputt");
    const warnings: string[] = [];
    const s = make(dir, warnings);
    await s.load();
    expect(s.get("t1")).toBeUndefined();
    expect(warnings).toHaveLength(1);
    await s.archive("t1", "ada");
    expect(s.get("t1")).toBeDefined();
  });

  it("parallele Schreibzugriffe gehen nicht verloren; prune räumt Waisen auf", async () => {
    const dir = tempDir();
    const s = make(dir);
    await s.load();
    await Promise.all(["a", "b", "c", "d"].map((id) => s.archive(id, "ada")));
    const again = make(dir);
    await again.load();
    await again.prune(async (id) => id === "a");
    const third = make(dir);
    await third.load();
    expect(["a", "b", "c", "d"].map((id) => third.get(id) !== undefined)).toEqual([true, false, false, false]);
  });
});
