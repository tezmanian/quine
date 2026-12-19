import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Run } from "@quine/plugin-sdk";
import { AGENT_ROLES, RunAgentStore, roleForPhase, toAgentOptions } from "../src/agent-options.js";
import { AGENT_MODEL_PATTERN, REGISTRY, SECTIONS, type SettingsView } from "../src/settings.js";
import { silentLogger } from "../src/log.js";
import { setup, tempDir } from "./helpers.js";

type ErrorReply = { error: { code: string; message: string } };
const entry = (key: string) => {
  const def = REGISTRY.find((e) => e.key === key);
  if (!def) throw new Error(`fehlt im Register: ${key}`);
  return def;
};
const parses = (key: string, value: unknown): boolean => entry(key).schema.safeParse(value).success;

describe("Register: Modell und Aufwand je Rolle", () => {
  it("je Rolle ein Modell und ein Aufwand, global und je Projekt, Standard leer, Abschnitt models", () => {
    expect(SECTIONS.map((s) => s.id)).toContain("models");
    expect(AGENT_ROLES).toEqual(["planner", "plan-critic", "implementer", "reviewer"]);
    for (const role of AGENT_ROLES) {
      expect(entry(`agent.model.${role}`)).toMatchObject({ type: "string", scope: "both", default: "", section: "models" });
      expect(entry(`agent.effort.${role}`)).toMatchObject({ type: "choice", scope: "both", default: "", section: "models", options: ["low", "medium", "high"] });
    }
    expect(entry("agent.model.planner").description).toContain("Kosten und Limits");
    expect(SECTIONS.find((s) => s.id === "models")?.description).toMatch(/Empfehlung.*starkes Modell.*Planer.*schnelleres/);
  });

  it("gleiche Regel wie MODEL in plugins/agent-claude-code/src/args.ts", () => {
    const args = readFileSync(join(__dirname, "../../../plugins/agent-claude-code/src/args.ts"), "utf8");
    const source = /const MODEL = (\/.*\/);/.exec(args)?.[1];
    expect(source).toBe(String(AGENT_MODEL_PATTERN));
  });

  it.each(["", "opus", "claude-sonnet-4-5", "model.v1:latest", "a[1m]", "a".repeat(128)])("gültiger Modellname: %j", (name) => {
    expect(parses("agent.model.planner", name)).toBe(true);
  });

  it.each(["has space", "a;b", "$(x)", ".opus", "-opus", "ö", "a\nb", "a".repeat(129), " opus"])("ungültiger Modellname: %j", (name) => {
    expect(parses("agent.model.reviewer", name)).toBe(false);
  });

  it("Aufwand: low, medium, high gültig, sonst Fehler", () => {
    for (const v of ["low", "medium", "high"]) expect(parses("agent.effort.implementer", v)).toBe(true);
    for (const v of ["", "max", "HIGH", 3]) expect(parses("agent.effort.implementer", v)).toBe(false);
  });

  it("Rolle je Phase wie im Worker", () => {
    const roles: Record<Run["phase"], string> = { analyze: "implementer", plan: "planner", "plan-review": "plan-critic", build: "implementer", check: "implementer", review: "reviewer" };
    for (const [phase, role] of Object.entries(roles)) expect([phase, roleForPhase(phase as Run["phase"])]).toEqual([phase, role]);
  });

  it("toAgentOptions: leer und ungültig entfallen", () => {
    expect(toAgentOptions("", "")).toEqual({});
    expect(toAgentOptions(undefined, undefined)).toEqual({});
    expect(toAgentOptions("opus", "high")).toEqual({ model: "opus", effort: "high" });
    expect(toAgentOptions("a b", "max")).toEqual({});
  });
});

describe("API: Prüfung und Vorrang", () => {
  it("PATCH global und je Projekt: ungültige Namen und Aufwände werden mit 400 abgelehnt", async () => {
    const h = await setup();
    const p = await h.project();
    for (const path of ["/api/settings", `/api/projects/${p.id}/settings`]) {
      const bad = await h.api<ErrorReply>("PATCH", path, { "agent.model.planner": "ungültig mit Leerzeichen" });
      expect([path, bad.status]).toEqual([path, 400]);
      expect(bad.json.error.message).toContain("agent.model.planner");
      expect((await h.api<ErrorReply>("PATCH", path, { "agent.effort.reviewer": "max" })).status).toBe(400);
      expect((await h.api("PATCH", path, { "agent.model.planner": "opus", "agent.effort.reviewer": "low" })).status).toBe(200);
      expect((await h.api("PATCH", path, { "agent.model.planner": null, "agent.effort.reviewer": null })).status).toBe(200);
    }
  });

  it("Vorrang Projekt > global > leer, je Rolle getrennt", async () => {
    const h = await setup();
    const p = await h.project();
    const q = await h.project({ name: "Zweites" });
    await h.api("PATCH", "/api/settings", { "agent.model.planner": "global-planer", "agent.model.reviewer": "global-reviewer" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "agent.model.planner": "projekt-planer" });
    const get = async (id: string, key: string) => {
      const r = await h.api<{ settings: { key: string; value: unknown; source?: string }[] }>("GET", `/api/projects/${id}/settings`);
      return r.json.settings.find((s) => s.key === key)?.value;
    };
    expect(await get(p.id, "agent.model.planner")).toBe("projekt-planer");
    expect(await get(p.id, "agent.model.reviewer")).toBe("global-reviewer");
    expect(await get(q.id, "agent.model.planner")).toBe("global-planer");
    expect(await get(q.id, "agent.model.implementer")).toBe("");
    const view = await h.api<SettingsView>("GET", "/api/settings");
    expect(view.json.global["agent.model.planner"]).toEqual({ ui: "global-planer", default: "" });
  });
});

const ALL = {
  "agent.model.planner": "m-planner",
  "agent.effort.planner": "high",
  "agent.model.plan-critic": "m-critic",
  "agent.effort.plan-critic": "medium",
  "agent.model.implementer": "m-impl",
  "agent.effort.implementer": "low",
  "agent.model.reviewer": "m-review",
  "agent.effort.reviewer": "low",
};

describe("claim: Modell und Aufwand der Rolle", () => {
  it("ohne Einstellung: agentOptions ist leer", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.agentOptions).toMatchObject({ agentId: "planner", role: "planner" });
    expect(claim?.agentOptions).not.toHaveProperty("model");
    expect(h.worker).toBeDefined();
  });

  it("plan → planner; Antwort der Worker-API enthält agentOptions; Lauf zeigt die Werte", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, ALL);
    const t = await h.task(p.id);
    const r = await h.worker<{ run: Run; agentOptions: unknown }>("/claim", { kinds: ["plan"] });
    expect(r.status).toBe(200);
    expect(r.json.agentOptions).toMatchObject({ model: "m-planner", effort: "high" });
    const run = await h.api<Run & { model?: string; effort?: string }>("GET", `/api/runs/${r.json.run.id}`);
    expect(run.json).toMatchObject({ id: r.json.run.id, model: "m-planner", effort: "high" });
    const list = await h.api<(Run & { model?: string })[]>("GET", `/api/tasks/${t.id}/runs`);
    expect(list.json[0]).toMatchObject({ model: "m-planner", effort: "high" });
    const all = await h.api<(Run & { model?: string })[]>("GET", "/api/runs");
    expect(all.json[0]).toMatchObject({ model: "m-planner" });
    // gemerkt in der Datei im Datenordner, auch nach Neuladen
    const store = new RunAgentStore({ dataDir: h.dataDir, log: silentLogger });
    await store.load();
    expect(store.get(r.json.run.id)).toMatchObject({ model: "m-planner", effort: "high", agentId: "planner", role: "planner" });
  });

  it("build → implementer (auch Nachbesserung und CI-Reparatur laufen als build)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, ALL);
    const t = await h.task(p.id);
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.run.phase).toBe("build");
    expect(claim?.agentOptions).toMatchObject({ model: "m-impl", effort: "low" });
  });

  it("plan-review → plan-critic", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { ...ALL, "planning.critics": 1, "planning.maxRounds": 1 });
    const t = await h.task(p.id);
    const plan = await h.claim({ kinds: ["plan"] });
    expect(plan?.agentOptions).toMatchObject({ model: "m-planner", effort: "high" });
    await h.worker(`/jobs/${plan?.job.id}/complete`, { lockToken: plan?.job.lockToken, result: { plan: { summary: "Plan", steps: ["a"], files: ["src/a.ts"], tests: ["t"], risks: ["x"] } } });
    const critic = await h.claim({ kinds: ["plan-review"] });
    expect(critic?.task.id).toBe(t.id);
    expect(critic?.agentOptions).toMatchObject({ model: "m-critic", effort: "medium" });
  });

  it("Projektwert schlägt globalen Wert; leerer Wert fehlt; nur ein Feld gesetzt", async () => {
    const h = await setup();
    await h.api("PATCH", "/api/settings", { "agent.model.planner": "global", "agent.effort.planner": "low" });
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "agent.model.planner": "projekt" });
    await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.agentOptions).toMatchObject({ model: "projekt", effort: "low" });
    const raw = await h.worker<Record<string, unknown>>("/claim", {});
    expect(raw.status).toBe(204);
  });

  it("globaler Wert gilt für Projekte ohne eigenen Wert; ohne Wert keine Datei-Einträge", async () => {
    const h = await setup();
    await h.api("PATCH", "/api/settings", { "agent.model.planner": "global" });
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.agentOptions).toMatchObject({ model: "global" });
    const none = await setup();
    const p2 = await none.project();
    await none.task(p2.id);
    const c2 = await none.claim({ kinds: ["plan"] });
    expect(c2?.agentOptions).not.toHaveProperty("model");
    const run = await none.api<Run & { model?: string }>("GET", `/api/runs/${c2?.run.id}`);
    expect(run.json).not.toHaveProperty("model");
    expect(run.json).not.toHaveProperty("effort");
    expect(t.id).toBeDefined();
  });
});

describe("RunAgentStore", () => {
  it("merkt, überschreibt, entfernt bei leer; kaputte Datei gilt als leer", async () => {
    const dir = tempDir();
    const store = new RunAgentStore({ dataDir: dir, log: silentLogger });
    await store.load();
    await store.set("r1", { model: "a", effort: "low" });
    await store.set("r1", { model: "b" });
    await store.set("r2", {});
    const again = new RunAgentStore({ dataDir: dir, log: silentLogger });
    await again.load();
    expect(again.get("r1")).toEqual({ model: "b" });
    expect(again.get("r2")).toEqual({});
    await again.set("r1", {});
    expect(JSON.parse(readFileSync(join(dir, "run-agent.json"), "utf8")).runs).toEqual({});
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "run-agent.json"), "{kaputt");
    const broken = new RunAgentStore({ dataDir: dir, log: silentLogger });
    await broken.load();
    expect(broken.get("r1")).toEqual({});
  });
});

describe("Agentenmodell (0036 A): Rollen und run-agent.json Version 2", () => {
  it("roleForPhase kennt alle acht Rollen", async () => {
    const { roleForPhase: r } = await import("../src/agent-options.js");
    expect(r("build", "ci")).toBe("ci-fixer");
    expect(r("build", "conflict")).toBe("conflict-resolver");
    expect(r("learner")).toBe("learner");
    expect(r("plan", "answerer")).toBe("answerer");
    expect(r("build")).toBe("implementer");
    expect(r("plan-review")).toBe("plan-critic");
  });

  it("legacyRoleOf: CI-Reparatur und Konfliktlöser nutzen die alten Werte des Developers", async () => {
    const { legacyRoleOf } = await import("../src/agent-options.js");
    expect(legacyRoleOf("ci-fixer")).toBe("implementer");
    expect(legacyRoleOf("learner")).toBeUndefined();
    expect(legacyRoleOf("reviewer")).toBe("reviewer");
  });

  it("toRunAgentEntry lässt Prompttexte weg; run-agent.json Version 1 bleibt lesbar, Version 3 wird geschrieben", async () => {
    const { toRunAgentEntry, RunAgentStore: Store } = await import("../src/agent-options.js");
    const { mkdtemp, readFile, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    expect(toRunAgentEntry({ model: "m", agentId: "reviewer", role: "reviewer", hash: "h", prompt: "GEHEIM" }, "p1")).toEqual({ model: "m", projectId: "p1", agentId: "reviewer", role: "reviewer", hash: "h" });
    const dir = await mkdtemp(join(tmpdir(), "run-agent-"));
    await writeFile(join(dir, "run-agent.json"), JSON.stringify({ version: 1, runs: { old: { model: "opus", effort: "high" } } }));
    const log = { debug() {}, info() {}, warn() {}, error() {} } as never;
    const store = new Store({ dataDir: dir, log });
    await store.load();
    expect(store.get("old")).toEqual({ model: "opus", effort: "high" });
    await store.set("new", { agentId: "implementer", role: "implementer", hash: "abc", projectId: "p1" });
    const file = JSON.parse(await readFile(join(dir, "run-agent.json"), "utf8"));
    expect(file.version).toBe(3);
    expect(file.runs.old.model).toBe("opus");
    expect(store.get("new")).toEqual({ agentId: "implementer", role: "implementer", hash: "abc", projectId: "p1" });
  });
});

describe("Rolle answerer (Entscheidung 0034, Baustein B)", () => {
  it("nutzt das Agentenmodell: keine neuen agent.*/prompts.*/skills.*-Schlüssel", () => {
    expect(REGISTRY.filter((e) => /^(agent\.(model|effort)|prompts|skills)\.answerer$/.test(e.key))).toEqual([]);
    expect(roleForPhase("review", "answerer")).toBe("answerer");
  });

  it("planning.qa.mode kennt auto, planning.qa.autoThreshold ist 0–100 mit Standard 70 (Projekt)", () => {
    expect(entry("planning.qa.mode")).toMatchObject({ options: ["off", "ask", "always", "auto"], default: "ask" });
    expect(entry("planning.qa.autoThreshold")).toMatchObject({ type: "int", scope: "project", min: 0, max: 100, default: 70 });
  });
});

describe("claim: Subagents (Entscheidung 0036, Baustein E)", () => {
  const claimWith = async (caps: { subagents?: boolean } | undefined, patch: Record<string, unknown>) => {
    const h = await setup();
    const p = await h.project();
    h.quine.plugins.capabilitiesOf = () => caps;
    await h.api("PUT", "/api/agent-defaults", { defaults: { planner: patch } });
    await h.task(p.id);
    return (await h.claim({ kinds: ["plan"] }))?.agentOptions as { subagents?: string; maxSubagents?: number; hash?: string };
  };

  it("Standard: off, maxSubagents 3", async () => {
    const o = await claimWith({ subagents: true }, {});
    expect(o).toMatchObject({ subagents: "off", maxSubagents: 3 });
  });

  it("on und Grenze kommen nur mit der Fähigkeit des Plugins; der Hash ändert sich", async () => {
    const off = await claimWith({ subagents: true }, {});
    const on = await claimWith({ subagents: true }, { subagents: "on", maxSubagents: 4 });
    expect(on).toMatchObject({ subagents: "on", maxSubagents: 4 });
    expect(on.hash).not.toBe(off.hash);
  });

  it("gespeicherter Altwert 5 wird auf 4 geklemmt, on bleibt", async () => {
    const h = await setup();
    const p = await h.project();
    h.quine.plugins.capabilitiesOf = () => ({ subagents: true });
    await writeFile(join(h.dataDir, "agents.json"), JSON.stringify({ version: 1, defaults: { planner: { subagents: "on", maxSubagents: 5 } } }));
    await h.quine.agents.load();
    await h.task(p.id);
    const o = (await h.claim({ kinds: ["plan"] }))?.agentOptions as { subagents?: string; maxSubagents?: number };
    expect(o).toMatchObject({ subagents: "on", maxSubagents: 4 });
  });

  it.each([[{ subagents: false }], [{}], [undefined]])("Plugin ohne Fähigkeit (%j): off (fail closed)", async (caps) => {
    const o = await claimWith(caps, { subagents: "on", maxSubagents: 5 });
    expect(o.subagents).toBe("off");
  });
});

describe("RunAgentStore: runIds und removeRuns", () => {
  it("entfernt in einem Schreiben, ignoriert unbekannte IDs, Neustart liest den bereinigten Stand", async () => {
    const dir = tempDir();
    const store = new RunAgentStore({ dataDir: dir, log: silentLogger });
    await store.load();
    await store.set("r1", { model: "a" });
    await store.set("r2", { model: "b" });
    await store.set("r3", { model: "c" });
    expect(store.runIds().sort()).toEqual(["r1", "r2", "r3"]);
    expect(await store.removeRuns(new Set(["r1", "r3", "unbekannt"]))).toBe(2);
    expect(await store.removeRuns(new Set(["unbekannt"]))).toBe(0);
    const again = new RunAgentStore({ dataDir: dir, log: silentLogger });
    await again.load();
    expect(again.runIds()).toEqual(["r2"]);
    expect(again.get("r2")).toEqual({ model: "b" });
    expect(JSON.parse(readFileSync(join(dir, "run-agent.json"), "utf8")).version).toBe(3);
  });
});
