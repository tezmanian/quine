import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RunAgentStore, toRunAgentEntry } from "../src/agent-options.js";
import { silentLogger } from "../src/log.js";
import type { SkillFile } from "../src/skill-validate.js";
import { setup, tempDir } from "./helpers.js";
import { skillMd } from "./skill-fixtures.js";

vi.setConfig({ testTimeout: 60_000 });

const load = async (dir: string): Promise<RunAgentStore> => {
  const s = new RunAgentStore({ dataDir: dir, log: silentLogger });
  await s.load();
  return s;
};

describe("run-agent.json Version 3 (Skills der Sammlung)", () => {
  it("schreibt Version 3 mit name und stand (ohne Hash) und liest sie wieder", async () => {
    const dir = tempDir();
    const entry = toRunAgentEntry({ model: "opus", agentId: "planner", role: "planner", hash: "abc", collection: [{ name: "demo", stand: "a".repeat(16), hash: "h".repeat(64), forced: true }] }, "p1");
    expect(entry.skills).toEqual([{ name: "demo", stand: "a".repeat(16) }]);
    await (await load(dir)).set("r1", entry);
    const file = JSON.parse(readFileSync(join(dir, "run-agent.json"), "utf8"));
    expect(file.version).toBe(3);
    expect(file.runs.r1.skills).toEqual([{ name: "demo", stand: "a".repeat(16) }]);
    expect((await load(dir)).get("r1")).toEqual(entry);
  });
  it("ohne Sammlung kein skills-Feld", () => {
    expect(toRunAgentEntry({ model: "a", collection: [] }).skills).toBeUndefined();
    expect(toRunAgentEntry({ model: "a" }).skills).toBeUndefined();
  });
  it("Version 1 und 2 bleiben lesbar und werden als Version 3 weitergeschrieben", async () => {
    for (const version of [1, 2]) {
      const dir = tempDir();
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "run-agent.json"), JSON.stringify({ version, runs: { r1: { model: "opus", effort: "low" } } }));
      const store = await load(dir);
      expect(store.get("r1")).toEqual({ model: "opus", effort: "low" });
      await store.set("r2", { model: "haiku", skills: [{ name: "x", stand: "b".repeat(16) }] });
      expect(JSON.parse(readFileSync(join(dir, "run-agent.json"), "utf8")).version).toBe(3);
      expect((await load(dir)).get("r1")).toEqual({ model: "opus", effort: "low" });
    }
  });
  it("kaputte Datei und ungültige Skills gelten als leer", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run-agent.json"), "{kaputt");
    expect((await load(dir)).get("r1")).toEqual({});
    writeFileSync(join(dir, "run-agent.json"), JSON.stringify({ version: 3, runs: { r1: { skills: "kein-array" } } }));
    expect((await load(dir)).get("r1")).toEqual({});
  });
});

describe("Claim trägt die Skills der Sammlung (collectionOf)", () => {
  const files = (name: string): SkillFile[] => [{ path: "SKILL.md", data: Buffer.from(skillMd(name)), mode: 0o644, kind: "file" }];
  it("quine:<n> wird erzwungen, Name ohne Präfix nicht; repo:<n> und Unbekanntes tauchen nicht auf", async () => {
    const h = await setup();
    await h.quine.skillStore.add(files("alpha"), { source: "upload", by: "ada" });
    await h.quine.skillStore.add(files("beta"), { source: "upload", by: "ada" });
    const p = await h.project();
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner", role: "planner", skills: "quine:alpha,beta,repo:alpha,fehlt" }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }] });
    await h.task(p.id);
    const claim = await h.claim();
    const alpha = h.quine.skillStore.ref("alpha");
    const beta = h.quine.skillStore.ref("beta");
    expect(claim?.agentOptions.skills).toBe("quine:alpha,beta,repo:alpha,fehlt");
    expect(claim?.agentOptions.collection).toEqual([{ ...alpha, forced: true }, { ...beta }]);
    // Der Lauf merkt sich Name und Stand
    const run = h.quine.runAgents.get(claim?.run.id ?? "");
    expect(run.skills).toEqual([{ name: "alpha", stand: alpha?.stand }, { name: "beta", stand: beta?.stand }]);
  });
  it("all und Agenten ohne Sammlungs-Skills liefern kein collection", async () => {
    const h = await setup();
    await h.quine.skillStore.add(files("alpha"), { source: "upload", by: "ada" });
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    expect(claim?.agentOptions.collection).toBeUndefined();
  });
});
