import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { TaskPauseStore } from "../src/task-pause.js";
import { tempDir } from "./helpers.js";

const logger = (warnings: string[] = []): Logger => ({ debug() {}, info() {}, error() {}, warn: (m: string) => void warnings.push(m) }) as unknown as Logger;
const make = (dir: string, warnings: string[] = []) => new TaskPauseStore({ dataDir: dir, log: logger(warnings), now: () => new Date("2026-12-10T10:00:00.000Z") });

describe("TaskPauseStore", () => {
  it("setzt, liest und setzt fort (idempotent); der erste Eintrag bleibt", async () => {
    const s = make(tempDir());
    await s.load();
    expect(s.isPaused("t1")).toBe(false);
    expect(await s.pause("t1", "ada")).toEqual({ at: "2026-12-10T10:00:00.000Z", by: "ada", via: "web" });
    expect((await s.pause("t1", "bob", "label")).by).toBe("ada");
    expect(s.isPaused("t1")).toBe(true);
    expect(s.get("t1")?.via).toBe("web");
    expect(await s.resume("t1")).toBe(true);
    expect(await s.resume("t1")).toBe(false);
    expect(s.get("t1")).toBeUndefined();
  });

  it("ein Neustart lädt den Stand", async () => {
    const dir = tempDir();
    const a = make(dir);
    await a.load();
    await a.pause("t1", "github:ada", "label");
    const b = make(dir);
    await b.load();
    expect(b.get("t1")).toMatchObject({ by: "github:ada", via: "label" });
    expect(JSON.parse(readFileSync(join(dir, "task-pause.json"), "utf8")).version).toBe(1);
  });

  it("eine kaputte Datei gilt als leer, mit Warnung", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "task-pause.json"), "{kaputt");
    const warnings: string[] = [];
    const s = make(dir, warnings);
    await s.load();
    expect(s.isPaused("t1")).toBe(false);
    expect(warnings).toHaveLength(1);
    await s.pause("t1", "ada");
    expect(s.isPaused("t1")).toBe(true);
  });

  it("parallele Schreibzugriffe gehen nicht verloren; prune räumt Waisen auf", async () => {
    const dir = tempDir();
    const s = make(dir);
    await s.load();
    await Promise.all(["a", "b", "c", "d"].map((id) => s.pause(id, "ada")));
    const again = make(dir);
    await again.load();
    for (const id of ["a", "b", "c", "d"]) expect(again.isPaused(id)).toBe(true);
    await again.prune(async (id) => id === "a");
    const third = make(dir);
    await third.load();
    expect(["a", "b", "c", "d"].map((id) => third.isPaused(id))).toEqual([true, false, false, false]);
  });
});
