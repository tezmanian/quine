import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateAgents } from "../src/agent-migration.js";
import { AgentStore, type AgentRoleId } from "../src/agents.js";
import { silentLogger } from "../src/log.js";
import { tempDir } from "./helpers.js";

const ROLES: AgentRoleId[] = ["planner", "plan-critic", "implementer", "reviewer"];
type V = Record<string, string | number | boolean>;

/** Bisherige Auflösung (quine.ts agentOptions, Worker prompts/skills): Projekt vor global vor Standard */
const legacy = (key: string, fallback: string, global: V, project: V): string => String(project[key] ?? global[key] ?? fallback);

const global: V = { "agent.model.planner": "opus", "agent.effort.planner": "high", "agent.model.reviewer": "sonnet", "prompts.implementer": "Be terse.", "skills.reviewer": "a, b" };
const projects: Record<string, V> = {
  p1: { "agent.model.implementer": "haiku", "agent.effort.reviewer": "low", "skills.planner": "none", "prompts.plan-critic": "Look at risks", "planning.critics": 3, "agent.model.plan-critic": "sonnet" },
  p2: { "planning.critics": 0 },
  p3: { "agent.model.planner": "x" },
};

describe("Übernahme der alten Einstellungen", () => {
  it("wirksame Werte vorher = nachher für alle Rollen und Projekte", async () => {
    const store = new AgentStore({ dataDir: tempDir(), log: silentLogger });
    await migrateAgents({ store, values: { global, projects }, log: silentLogger });
    for (const [id, own] of [...Object.entries(projects), ["leer", {} as V]] as [string, V][]) {
      const agents = await store.effective(id);
      for (const role of ROLES) {
        const list = agents.filter((a) => a.role === role);
        if (role === "plan-critic" && Number(own["planning.critics"] ?? 0) === 0) {
          expect(list).toHaveLength(0);
          continue;
        }
        expect(list.length).toBeGreaterThan(0);
        for (const a of list) {
          expect(a.model).toBe(legacy(`agent.model.${role}`, "", global, own));
          expect(a.effort).toBe(legacy(`agent.effort.${role}`, "", global, own));
          expect(a.prompt).toBe(legacy(`prompts.${role}`, "", global, own));
          expect(a.skills).toBe(legacy(`skills.${role}`, "all", global, own));
        }
      }
    }
  });

  it("planning.critics = 3 ergibt 3 Prüfer „allgemein 1…3“", async () => {
    const store = new AgentStore({ dataDir: tempDir(), log: silentLogger });
    await migrateAgents({ store, values: { global: {}, projects }, log: silentLogger });
    const critics = (await store.effective("p1")).filter((a) => a.role === "plan-critic");
    expect(critics.map((c) => [c.id, c.focus, c.enabled])).toEqual([["plan-critic-1", "allgemein 1", true], ["plan-critic-2", "allgemein 2", true], ["plan-critic-3", "allgemein 3", true]]);
  });

  it("Projekte ohne eigene Werte bekommen keine Datei; Standards und Pflichtrollen bleiben", async () => {
    const store = new AgentStore({ dataDir: tempDir(), log: silentLogger });
    const r = await migrateAgents({ store, values: { global, projects }, log: silentLogger });
    expect(r.projects.sort()).toEqual(["p1", "p3"]);
    expect(await store.projectAgents("p2")).toBeUndefined();
    expect((await store.effective("p3")).map((a) => a.id)).toEqual(["planner", "implementer", "reviewer"]);
  });

  it("Neustart überschreibt vorhandene agents.json nicht", async () => {
    const dir = tempDir();
    const first = new AgentStore({ dataDir: dir, log: silentLogger });
    await migrateAgents({ store: first, values: { global, projects }, log: silentLogger });
    await first.setDefaults({ planner: { model: "neu" } });
    const second = new AgentStore({ dataDir: dir, log: silentLogger });
    await second.load();
    const r = await migrateAgents({ store: second, values: { global, projects }, log: silentLogger });
    expect(r.migrated).toBe(false);
    expect(second.getDefaults().planner.model).toBe("neu");
  });

  it("Wert, der nicht zum Schema passt, bleibt in den alten Einstellungen (Warnung, keine Übernahme)", async () => {
    const warnings: string[] = [];
    const log = { ...silentLogger, warn: (m: string) => void warnings.push(m) };
    const store = new AgentStore({ dataDir: tempDir(), log });
    await migrateAgents({ store, values: { global: { "prompts.planner": `ghp_${"a".repeat(30)}`, "agent.model.planner": "opus" }, projects: {} }, log });
    expect(store.getDefaults().planner).toMatchObject({ prompt: "", model: "opus" });
    expect(warnings).toHaveLength(1);
  });

  it("kaputte agents.json: Übernahme läuft erneut", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "agents.json"), "{kaputt");
    const store = new AgentStore({ dataDir: dir, log: silentLogger });
    expect((await migrateAgents({ store, values: { global: {}, projects: {} }, log: silentLogger })).migrated).toBe(true);
  });
});
