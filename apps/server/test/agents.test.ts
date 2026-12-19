import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentStore, BUILTIN_DEFAULTS, checkLimits, configHash, defaultAgent, projectAgentSchema, agentSchema, resolveAgent, type Agent } from "../src/agents.js";
import { silentLogger } from "../src/log.js";
import { tempDir } from "./helpers.js";

const make = (over: Partial<Agent> & { id: string }): Agent => ({ ...BUILTIN_DEFAULTS.reviewer, role: "reviewer", ...over });
const store = () => new AgentStore({ dataDir: tempDir(), log: silentLogger });

describe("Schema und Grenzen", () => {
  it.each(["a", "reviewer-2", "x".repeat(40)])("gültige ID %s", (id) => expect(agentSchema.safeParse(make({ id })).success).toBe(true));
  it.each(["", "A", "a b", "x".repeat(41), "ä"])("ungültige ID %j", (id) => expect(agentSchema.safeParse(make({ id })).success).toBe(false));
  it("Fokus ≤ 200, Prompt ≤ 8000", () => {
    expect(agentSchema.safeParse(make({ id: "a", focus: "x".repeat(200) })).success).toBe(true);
    expect(agentSchema.safeParse(make({ id: "a", focus: "x".repeat(201) })).success).toBe(false);
    expect(agentSchema.safeParse(make({ id: "a", prompt: "x".repeat(8000) })).success).toBe(true);
    expect(agentSchema.safeParse(make({ id: "a", prompt: "x".repeat(8001) })).success).toBe(false);
  });
  it("Token-Muster in Name und Prompt werden abgelehnt", () => {
    expect(agentSchema.safeParse(make({ id: "a", prompt: `key ghp_${"a".repeat(30)}` })).success).toBe(false);
    expect(agentSchema.safeParse(make({ id: "a", name: `sk-ant-${"a".repeat(20)}` })).success).toBe(false);
    expect(projectAgentSchema.safeParse({ id: "a", role: "reviewer", prompt: "-----BEGIN RSA PRIVATE KEY-----" }).success).toBe(false);
  });
  it("unbekannte Felder und Rollen scheitern", () => {
    expect(projectAgentSchema.safeParse({ id: "a", role: "reviewer", extra: 1 }).success).toBe(false);
    expect(projectAgentSchema.safeParse({ id: "a", role: "boss" }).success).toBe(false);
  });
  const base = (): Agent[] => [
    { ...BUILTIN_DEFAULTS.planner, id: "planner", role: "planner" },
    { ...BUILTIN_DEFAULTS.implementer, id: "implementer", role: "implementer" },
    { ...BUILTIN_DEFAULTS.reviewer, id: "reviewer", role: "reviewer" },
  ];
  it("Standardliste ist in Ordnung", () => expect(checkLimits(base(), { reviewEnabled: true })).toEqual([]));
  it("höchstens 5 aktive je Rolle", () => {
    const many = Array.from({ length: 6 }, (_, i) => make({ id: `r${i}`, focus: `f${i}`, enabled: true }));
    expect(checkLimits([...base().slice(0, 2), ...many], { reviewEnabled: true }).join()).toContain("höchstens 5");
  });
  it("Fokus Pflicht bei parallelen Agenten, nicht bei einem", () => {
    expect(checkLimits([...base(), make({ id: "r2" })], { reviewEnabled: true }).join()).toContain("Schwerpunkt");
    expect(checkLimits([...base().slice(0, 2), make({ id: "a", focus: "Code" }), make({ id: "b", focus: "Sicherheit" })], { reviewEnabled: true })).toEqual([]);
    expect(checkLimits([...base().slice(0, 2), make({ id: "a", focus: "Code" }), make({ id: "b", focus: "code" })], { reviewEnabled: true }).join()).toContain("unterscheiden");
  });
  it("mehrere aktive Planer (Varianten): Schwerpunkt Pflicht und verschieden; ein Planer ohne Schwerpunkt bleibt gültig", () => {
    const planner = (id: string, over: Partial<Agent> = {}): Agent => ({ ...BUILTIN_DEFAULTS.planner, id, role: "planner", ...over });
    const rest = base().slice(1);
    expect(checkLimits([planner("planner"), ...rest], { reviewEnabled: true })).toEqual([]);
    const missing = checkLimits([planner("planner"), planner("p2", { enabled: true }), ...rest], { reviewEnabled: true }).join();
    expect(missing).toContain("planner");
    expect(missing).toContain("Schwerpunkt");
    expect(checkLimits([planner("planner", { focus: "Sicherheit" }), planner("p2", { focus: "Einfachheit", enabled: true }), ...rest], { reviewEnabled: true })).toEqual([]);
    expect(checkLimits([planner("planner", { focus: "Tempo" }), planner("p2", { focus: "tempo", enabled: true }), ...rest], { reviewEnabled: true }).join()).toContain("unterscheiden");
    // ein abgeschalteter zweiter Planer zählt nicht
    expect(checkLimits([planner("planner"), planner("p2", { enabled: false }), ...rest], { reviewEnabled: true })).toEqual([]);
  });
  it("Pflichtrollen; Reviewer nur bei review.agent ≠ off", () => {
    expect(checkLimits(base().slice(1), { reviewEnabled: true }).join()).toContain("planner");
    expect(checkLimits(base().slice(0, 2), { reviewEnabled: true }).join()).toContain("reviewer");
    expect(checkLimits(base().slice(0, 2), { reviewEnabled: false })).toEqual([]);
  });
  it("doppelte Kennung", () => expect(checkLimits([...base(), make({ id: "reviewer" })], { reviewEnabled: true }).join()).toContain("mehrfach"));
});

describe("Vererbung und Hash", () => {
  it("Standard ändern kommt im Projekt an, wo nichts überschrieben ist", async () => {
    const s = store();
    await s.setProjectAgents("p1", [{ id: "implementer", role: "implementer", effort: "high" }]);
    await s.setDefaults({ implementer: { model: "opus", effort: "low" } });
    const [agent] = await s.effective("p1");
    expect(agent).toMatchObject({ model: "opus", effort: "high", overridden: ["effort"] });
  });
  it("zurück auf Standard: Feld entfernen", async () => {
    const s = store();
    await s.setDefaults({ implementer: { model: "opus" } });
    await s.setProjectAgents("p1", [{ id: "implementer", role: "implementer", model: "haiku" }]);
    expect((await s.effective("p1"))[0]?.model).toBe("haiku");
    await s.setProjectAgents("p1", [{ id: "implementer", role: "implementer" }]);
    expect((await s.effective("p1"))[0]?.model).toBe("opus");
  });
  it("Kopie aus anderem Projekt ist unabhängig", async () => {
    const s = store();
    const a = (await s.projectAgents("p1")) ?? [];
    await s.setProjectAgents("p1", [...a, { id: "reviewer", role: "reviewer", focus: "Code" }]);
    const copy = structuredClone((await s.projectAgents("p1")) ?? []);
    await s.setProjectAgents("p2", copy);
    await s.setProjectAgents("p1", [{ id: "reviewer", role: "reviewer", focus: "Sicherheit" }]);
    expect((await s.projectAgents("p2"))?.[0]?.focus).toBe("Code");
  });
  it("Projekt ohne Datei: aktive Standards", async () => {
    expect((await store().effective("neu")).map((a) => a.id)).toEqual(["planner", "implementer", "reviewer"]);
  });
  it("Hash ist stabil, schlüsselreihenfolge-unabhängig und ändert sich mit jedem Feld", () => {
    const a = defaultAgent(structuredClone(BUILTIN_DEFAULTS), "reviewer");
    const { hash: _h, overridden: _o, ...plain } = a;
    const reordered = Object.fromEntries(Object.entries(plain).reverse()) as unknown as Agent;
    expect(configHash(reordered)).toBe(a.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(resolveAgent(structuredClone(BUILTIN_DEFAULTS), { id: "reviewer", role: "reviewer", model: "x" }).hash).not.toBe(a.hash);
  });
});

describe("Speicher", () => {
  it("schreibt atomar (keine tmp-Datei) und liest nach Neustart", async () => {
    const dir = tempDir();
    const s = new AgentStore({ dataDir: dir, log: silentLogger });
    await Promise.all([s.setDefaults({ planner: { model: "a" } }), s.setProjectAgents("p", [{ id: "planner", role: "planner" }])]);
    expect(existsSync(join(dir, "agents.json.tmp"))).toBe(false);
    const again = new AgentStore({ dataDir: dir, log: silentLogger });
    await again.load();
    expect(again.getDefaults().planner.model).toBe("a");
    expect(await again.projectAgents("p")).toEqual([{ id: "planner", role: "planner" }]);
  });
  it("gespeicherter Altwert 5–8 wird geklemmt, subagents on bleibt", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "agents.json"), JSON.stringify({ version: 1, defaults: { planner: { subagents: "on", maxSubagents: 5 } } }));
    const s = new AgentStore({ dataDir: dir, log: silentLogger });
    await s.load();
    expect(s.getDefaults().planner).toMatchObject({ subagents: "on", maxSubagents: 4 });
  });
  it("beschädigte Datei gilt als leer, mit Warnung", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "agents.json"), "{kaputt");
    mkdirSync(join(dir, "projects", "p"), { recursive: true });
    writeFileSync(join(dir, "projects", "p", "agents.json"), "[]");
    const warnings: string[] = [];
    const s = new AgentStore({ dataDir: dir, log: { ...silentLogger, warn: (m: string) => void warnings.push(m) } });
    await s.load();
    expect(s.getDefaults()).toEqual(BUILTIN_DEFAULTS);
    expect(await s.projectAgents("p")).toBeUndefined();
    expect(await s.hasDefaultsFile()).toBe(false);
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(readFileSync(join(dir, "agents.json"), "utf8")).toBe("{kaputt");
  });
  it("lehnt unsichere Projektkennung ab", async () => {
    await expect(store().projectAgents("../x")).rejects.toThrow();
  });
});

describe("Subagents: Rollen und Obergrenze (Entscheidung 0049, Baustein E)", () => {
  it("SUBAGENT_ROLES sind Planer, Plan-Kritiker, Reviewer; Obergrenze 4; Klemmen", async () => {
    const { MAX_SUBAGENTS, SUBAGENT_ROLES, clampMaxSubagents, isSubagentRole, defaultEntrySchema, BUILTIN_DEFAULTS } = await import("../src/agents.js");
    expect([...SUBAGENT_ROLES]).toEqual(["plan-critic", "planner", "reviewer"]);
    for (const r of ["implementer", "ci-fixer", "conflict-resolver", "answerer", "learner", "x", undefined]) expect(isSubagentRole(r)).toBe(false);
    expect(MAX_SUBAGENTS).toBe(4);
    expect([0, 1, 4, 5, 8, 99, Number.NaN, "2"].map(clampMaxSubagents)).toEqual([1, 1, 4, 4, 4, 4, 3, 3]);
    expect(defaultEntrySchema.shape.maxSubagents.safeParse(4).success).toBe(true);
    expect(defaultEntrySchema.shape.maxSubagents.safeParse(5).success).toBe(false);
    for (const role of Object.keys(BUILTIN_DEFAULTS)) expect((BUILTIN_DEFAULTS as Record<string, { subagents: string }>)[role]!.subagents).toBe("off");
  });
});
