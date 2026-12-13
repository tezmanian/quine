import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { orderMembers, PrGroupStore, type GroupMember } from "../src/pr-groups.js";
import { tempDir } from "./helpers.js";

const log = { debug() {}, info() {}, warn() {}, error() {} };
const TASK = { id: "t1", projectId: "p1" };
const member = (repoId: string, number: number, over: Partial<GroupMember> = {}): GroupMember => ({
  repoId,
  repoUrl: `https://example.test/acme/${repoId}.git`,
  scmPlugin: "@quine/plugin-scm-fake",
  base: "main",
  number,
  url: `https://example.test/acme/${repoId}/pull/${number}`,
  branch: "quine/t1",
  mergeOrder: 0,
  main: false,
  ...over,
});

describe("PrGroupStore", () => {
  it("speichert und liest Mitglieder; Upsert ersetzt dasselbe Repo", async () => {
    const dir = tempDir();
    const store = new PrGroupStore({ dataDir: dir, log });
    expect(await store.get(TASK)).toBeUndefined();
    await store.upsertMember(TASK, member("web", 1, { main: true }));
    await store.upsertMember(TASK, member("api", 7));
    await store.upsertMember(TASK, member("api", 8));
    const entry = await new PrGroupStore({ dataDir: dir, log }).get(TASK);
    expect(entry?.status).toBe("open");
    expect(entry?.members.map((m) => `${m.repoId}#${m.number}`).sort()).toEqual(["api#8", "web#1"]);
  });

  it("sortiert nach mergeOrder, bei Gleichstand das Haupt-Repo zuerst, dann nach Repo-ID", async () => {
    const store = new PrGroupStore({ dataDir: tempDir(), log });
    await store.upsertMember(TASK, member("zeta", 3, { mergeOrder: 0 }));
    await store.upsertMember(TASK, member("beta", 2, { mergeOrder: 0 }));
    await store.upsertMember(TASK, member("web", 1, { mergeOrder: 0, main: true }));
    await store.upsertMember(TASK, member("lib", 4, { mergeOrder: -0 + 1 }));
    expect((await store.ordered(TASK)).map((m) => m.repoId)).toEqual(["web", "beta", "zeta", "lib"]);
    expect(orderMembers([{ repoId: "b", mergeOrder: 1 }, { repoId: "a", mergeOrder: 2 }]).map((m) => m.repoId)).toEqual(["b", "a"]);
    expect((await store.refs(TASK))?.map((r) => r.repoId)).toEqual(["web", "beta", "zeta", "lib"]);
  });

  it("markMerged: Reste bleiben offen; alle gemergt = Status merged; markStopped behält gemergte", async () => {
    const store = new PrGroupStore({ dataDir: tempDir(), log });
    await store.upsertMember(TASK, member("web", 1, { main: true }));
    await store.upsertMember(TASK, member("api", 2, { mergeOrder: 1 }));
    expect(await store.isMerged(TASK)).toBe(false);
    expect((await store.markMerged(TASK, "web", "abc"))?.status).toBe("merging");
    expect((await store.remaining(TASK)).map((m) => m.repoId)).toEqual(["api"]);
    const stopped = await store.markStopped(TASK, "api #2: CI\nrot");
    expect(stopped).toMatchObject({ status: "stopped", reason: "api #2: CI rot" });
    expect(stopped?.merged.map((m) => m.repoId)).toEqual(["web"]);
    expect((await store.setStatus(TASK, "open"))?.reason).toBeUndefined();
    expect((await store.markMerged(TASK, "api", "def"))?.status).toBe("merged");
    expect(await store.isMerged(TASK)).toBe(true);
  });

  it("findet unterbrochene Merges (Status merging) nach einem Neustart", async () => {
    const store = new PrGroupStore({ dataDir: tempDir(), log });
    await store.upsertMember(TASK, member("web", 1));
    await store.upsertMember(TASK, member("api", 2));
    await store.markMerged(TASK, "web", "abc");
    expect(await store.interrupted(["p1", "andere"])).toEqual([{ taskId: "t1", projectId: "p1" }]);
  });

  it("schreibt atomar (keine .tmp-Reste), serialisiert parallele Schreibzugriffe und enthält keine Zugangsdaten", async () => {
    const dir = tempDir();
    const store = new PrGroupStore({ dataDir: dir, log });
    await Promise.all(["a", "b", "c", "d"].map((id, i) => store.upsertMember(TASK, member(id, i + 1))));
    expect((await store.get(TASK))?.members).toHaveLength(4);
    const folder = join(dir, "projects", "p1");
    expect(readdirSync(folder)).toEqual(["pr-groups.json"]);
    const text = readFileSync(join(folder, "pr-groups.json"), "utf8");
    expect(text).not.toMatch(/token|password|authorization|secret/i);
    expect(JSON.parse(text).version).toBe(1);
  });

  it("kaputte Datei: gilt als leer, wird beim nächsten Schreiben ersetzt; ungültige Projekt-ID wirft", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "projects", "p1"), { recursive: true });
    writeFileSync(join(dir, "projects", "p1", "pr-groups.json"), "{ kaputt");
    const warnings: string[] = [];
    const store = new PrGroupStore({ dataDir: dir, log: { ...log, warn: (m: string) => void warnings.push(m) } });
    expect(await store.get(TASK)).toBeUndefined();
    expect(warnings.join()).toContain("beschädigt");
    await store.upsertMember(TASK, member("web", 1));
    expect((await store.get(TASK))?.members).toHaveLength(1);
    await expect(store.get({ id: "t", projectId: "../x" })).rejects.toThrow();
    expect(existsSync(join(dir, "projects", "p1", "pr-groups.json.tmp"))).toBe(false);
  });
});
