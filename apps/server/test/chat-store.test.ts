import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatStore } from "../src/chat-store.js";

const dirs: string[] = [];
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "chat-store-"));
  dirs.push(d);
  return d;
};
const store = (dataDir: string): ChatStore => new ChatStore({ dataDir, log: { warn: vi.fn() } });
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ChatStore: Ereignisse", () => {
  it("begin/done: erst nach Erfolg verarbeitet, überlebt einen Neustart", async () => {
    const d = dir();
    const s = store(d);
    expect(await s.begin("t:1")).toBe(true);
    await s.done("t:1");
    expect(await s.begin("t:1")).toBe(false);
    expect(await store(d).begin("t:1")).toBe(false);
  });

  it("parallele Zustellung wird abgewiesen; release gibt das Ereignis wieder frei", async () => {
    const s = store(dir());
    expect(await s.begin("t:2")).toBe(true);
    expect(await s.begin("t:2")).toBe(false);
    s.release("t:2");
    expect(await s.begin("t:2")).toBe(true);
  });

  it("ohne done (Fehler) steht das Ereignis nicht in der Datei; Fortschritt bleibt, bis done ihn löscht", async () => {
    const d = dir();
    const s = store(d);
    await s.begin("t:3");
    await s.setProgress("t:3", { ticket: { externalId: "a/b#1", url: "https://example.test/1" } });
    await s.setProgress("t:3", { taskId: "task1" });
    s.release("t:3");
    expect(await store(d).progressOf("t:3")).toEqual({ ticket: { externalId: "a/b#1", url: "https://example.test/1" }, taskId: "task1" });
    expect(JSON.parse(readFileSync(join(d, "chat.json"), "utf8")).seen).toEqual([]);
    expect(await s.begin("t:3")).toBe(true);
    await s.done("t:3");
    expect(await s.progressOf("t:3")).toEqual({});
  });
});

describe("ChatStore: Plan-Nachrichten", () => {
  it("linkPlan/planOf, getrennt je Dienst", async () => {
    const d = dir();
    const s = store(d);
    await s.linkPlan("telegram", "bot-4", "plan1");
    expect(await s.planOf("telegram", "bot-4")).toBe("plan1");
    expect(await s.planOf("telegram", "bot-5")).toBeUndefined();
    expect(await s.planOf("other", "bot-4")).toBeUndefined();
    expect(await store(d).planOf("telegram", "bot-4")).toBe("plan1");
  });

  it("eine alte chat.json ohne plans und progress wird geladen", async () => {
    const d = dir();
    writeFileSync(join(d, "chat.json"), JSON.stringify({ version: 1, threads: { "telegram|1": "t1" }, tasks: {}, seen: ["telegram:x"] }));
    const s = store(d);
    expect(await s.taskOf("telegram", "1")).toBe("t1");
    expect(await s.planOf("telegram", "1")).toBeUndefined();
    expect(await s.begin("telegram:x")).toBe(false);
    await s.linkPlan("telegram", "2", "p");
    expect(await s.planOf("telegram", "2")).toBe("p");
    await s.setProgress("telegram:y", { taskId: "t" });
    expect(await s.progressOf("telegram:y")).toEqual({ taskId: "t" });
  });
});
