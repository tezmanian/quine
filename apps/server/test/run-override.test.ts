import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunAgentStore } from "../src/agent-options.js";
import { RunOverrideStore } from "../src/run-override.js";
import { attribute, aggregateByAgent, aggregateByRole, type RunUsageRecord } from "../src/run-usage.js";
import { silentLogger } from "../src/log.js";
import { pushResult, setup, tempDir, type Harness } from "./helpers.js";

type Err = { error: { code: string; message: string } };
const fileOf = (h: Harness) => join(h.dataDir, "run-override.json");
const stored = (h: Harness): Record<string, Record<string, string>> => (existsSync(fileOf(h)) ? (JSON.parse(readFileSync(fileOf(h), "utf8")) as { tasks: Record<string, Record<string, string>> }).tasks : {});

describe("RunOverrideStore", () => {
  it("speichert, überschreibt, verbraucht einmal, leer löscht", async () => {
    const dir = tempDir();
    const store = new RunOverrideStore({ dataDir: dir, log: silentLogger });
    await store.load();
    await store.set("t1", { model: "a", effort: "low" });
    await store.set("t1", { agentId: "x" });
    expect(store.peek("t1")).toMatchObject({ agentId: "x" });
    expect(store.peek("t1")).not.toHaveProperty("model");
    const again = new RunOverrideStore({ dataDir: dir, log: silentLogger });
    await again.load();
    expect(again.peek("t1")?.agentId).toBe("x");
    expect(await again.take("t1")).toMatchObject({ agentId: "x" });
    expect(await again.take("t1")).toBeUndefined();
    await again.set("t2", { model: "m" });
    await again.set("t2", {});
    expect(again.taskIds()).toEqual([]);
  });

  it("kaputte Datei gilt als leer", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "run-override.json"), "{kaputt");
    const store = new RunOverrideStore({ dataDir: dir, log: silentLogger });
    await store.load();
    expect(store.taskIds()).toEqual([]);
    await store.set("t", { effort: "high" });
    expect(store.peek("t")?.effort).toBe("high");
  });

  it("prune entfernt Einträge gelöschter Aufgaben", async () => {
    const store = new RunOverrideStore({ dataDir: tempDir(), log: silentLogger });
    await store.load();
    await store.set("keep", { model: "a" });
    await store.set("gone", { model: "b" });
    expect(await store.prune(async (id) => id === "keep")).toBe(1);
    expect(store.taskIds()).toEqual(["keep"]);
  });
});

const failed = async (h: Harness, projectId: string) => {
  const t = await h.task(projectId);
  expect((await h.api("POST", `/api/tasks/${t.id}/cancel`, {})).status).toBe(200);
  return t;
};
const withImpl2 = async (h: Harness, projectId: string) => {
  const put = await h.api("PUT", `/api/projects/${projectId}/agents`, {
    agents: [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer" }, { id: "impl2", role: "implementer", model: "stark", effort: "high" }, { id: "rev2", role: "reviewer", focus: "x" }, { id: "off", role: "implementer", enabled: false }],
  });
  expect(put.status).toBe(200);
};

describe("retry/request-changes mit override", () => {
  it("ohne Body bleibt gültig und speichert nichts", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await failed(h, p.id);
    expect((await h.api("POST", `/api/tasks/${t.id}/retry`)).status).toBe(200);
    expect(stored(h)).toEqual({});
  });

  it("Validierung: unbekannter Agent, falsche Rolle, inaktiver Agent, Modell, Aufwand → 400 invalid_override; nichts gespeichert, Status bleibt", async () => {
    const h = await setup();
    const p = await h.project();
    await withImpl2(h, p.id);
    const t = await failed(h, p.id);
    for (const override of [{ agentId: "ghost" }, { agentId: "rev2" }, { agentId: "off" }, { model: "hat Leerzeichen" }, { effort: "max" }]) {
      const r = await h.api<Err>("POST", `/api/tasks/${t.id}/retry`, { override });
      expect([JSON.stringify(override), r.status, r.json.error.code]).toEqual([JSON.stringify(override), 400, "invalid_override"]);
    }
    expect((await h.getTask(t.id)).status).toBe("cancelled");
    expect(stored(h)).toEqual({});
    expect((await h.api("POST", `/api/tasks/${t.id}/retry`, { override: { foo: 1 } })).status).toBe(400);
  });

  it("409 (falscher Status) speichert nichts", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    expect((await h.api("POST", `/api/tasks/${t.id}/retry`, { override: { model: "x" } })).status).toBe(409);
    expect((await h.api("POST", `/api/tasks/${t.id}/request-changes`, { comment: "c", override: { model: "x" } })).status).toBe(409);
    expect(stored(h)).toEqual({});
  });

  it("gültige Abweichung wird nach dem Übergang gemerkt, leeres Objekt löscht sie, neue überschreibt", async () => {
    const h = await setup();
    const p = await h.project();
    await withImpl2(h, p.id);
    const t = await failed(h, p.id);
    expect((await h.api("POST", `/api/tasks/${t.id}/retry`, { override: { agentId: "planner", model: "m1", effort: "low" } })).status).toBe(200);
    expect(stored(h)[t.id]).toMatchObject({ agentId: "planner", model: "m1", effort: "low" });
    expect((await h.api("POST", `/api/tasks/${t.id}/cancel`, {})).status).toBe(200);
    expect((await h.api("POST", `/api/tasks/${t.id}/retry`, { override: {} })).status).toBe(200);
    expect(stored(h)[t.id]).toBeUndefined();
    expect((await h.api("POST", `/api/tasks/${t.id}/cancel`, {})).status).toBe(200);
    await h.api("POST", `/api/tasks/${t.id}/retry`, { override: { model: "m2" } });
    expect(stored(h)[t.id]).toMatchObject({ model: "m2" });
  });

  it("Übergang ohne override löscht eine unverbrauchte Abweichung", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await failed(h, p.id);
    await h.api("POST", `/api/tasks/${t.id}/retry`, { override: { model: "m1" } });
    expect(stored(h)[t.id]).toMatchObject({ model: "m1" });
    expect((await h.api("POST", `/api/tasks/${t.id}/cancel`, {})).status).toBe(200);
    expect((await h.api("POST", `/api/tasks/${t.id}/retry`)).status).toBe(200);
    expect(stored(h)[t.id]).toBeUndefined();
  });

  it("Ticket- und PR-Kommentare nennen den Modellnamen nicht", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    const t = await h.task(p.id);
    await h.queued(t.id);
    const build = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${build?.job.id}/complete`, { lockToken: build?.job.lockToken, result: pushResult(t.id) });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    const r = await h.api("POST", `/api/tasks/${t.id}/request-changes`, { comment: "Bitte ändern", override: { model: "geheimes-modell" } });
    expect(r.status).toBe(200);
    expect(JSON.stringify(h.scm.calls ?? [])).not.toContain("geheimes-modell");
    expect(stored(h)[t.id]).toMatchObject({ model: "geheimes-modell" });
  });
});

describe("claim wendet die Abweichung genau einmal an", () => {
  it("plan-Job: anderer Agent derselben Rolle samt Modell/Aufwand; Eintrag mit from; nächster Lauf wieder Standard", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "agent.model.planner": "std-modell", "agent.effort.planner": "low" });
    const t = await failed(h, p.id);
    await h.api("POST", `/api/tasks/${t.id}/retry`, { override: { model: "anders", effort: "high" } });
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.agentOptions).toMatchObject({ agentId: "planner", model: "anders", effort: "high" });
    const entry = new RunAgentStore({ dataDir: h.dataDir, log: silentLogger });
    await entry.load();
    expect(entry.get(claim!.run.id)).toMatchObject({ agentId: "planner", model: "anders", effort: "high", override: { model: "anders", effort: "high", from: { agentId: "planner", model: "std-modell", effort: "low" } } });
    expect(stored(h)).toEqual({});
    // Läufe-API zeigt override
    const run = await h.api<{ override?: { model?: string; from: { model?: string } } }>("GET", `/api/runs/${claim!.run.id}`);
    expect(run.json.override).toMatchObject({ model: "anders", from: { model: "std-modell" } });
    // nicht dauerhaft: nach Abbruch und erneutem Wiederholen ohne Abweichung gilt wieder der Standard
    await h.api("POST", `/api/tasks/${t.id}/cancel`, {});
    await h.api("POST", `/api/tasks/${t.id}/retry`);
    const next = await h.claim({ kinds: ["plan"] });
    expect(next?.agentOptions).toMatchObject({ model: "std-modell", effort: "low" });
    expect(new RunAgentStore({ dataDir: h.dataDir, log: silentLogger }).get(next!.run.id)).not.toHaveProperty("override");
  });

  it("build-Job: Ersatz-Agent der Rolle ersetzt agentId und Hash; Eintrag zeigt ihn", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    await withImpl2(h, p.id);
    const t = await h.task(p.id);
    await h.queued(t.id);
    // Abweichung nach dem Plan setzen: Aufgabe abbrechen und mit Plan neu starten ist schwer; direkt im Speicher merken
    await h.quine.runOverrides.set(t.id, { agentId: "impl2" });
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.agentOptions).toMatchObject({ agentId: "impl2", model: "stark", effort: "high", role: "implementer" });
    const run = await h.api<{ agentId?: string; override?: { agentId?: string; from: { agentId?: string } } }>("GET", `/api/runs/${claim!.run.id}`);
    expect(run.json).toMatchObject({ agentId: "impl2", override: { agentId: "impl2", from: { agentId: "implementer" } } });
    expect(h.quine.runOverrides.peek(t.id)).toBeUndefined();
  });

  it("Agent falscher Rolle für den Job: nur Modell/Aufwand greifen; derselbe Wert wie der Standard zählt nicht als Abweichung", async () => {
    const h = await setup();
    const p = await h.project();
    await withImpl2(h, p.id);
    const t = await h.task(p.id);
    await h.quine.runOverrides.set(t.id, { agentId: "impl2", effort: "high" });
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.agentOptions).toMatchObject({ agentId: "planner", effort: "high" });
    const run = await h.api<{ override?: { agentId?: string; effort?: string } }>("GET", `/api/runs/${claim!.run.id}`);
    expect(run.json.override).toMatchObject({ effort: "high" });
    expect(run.json.override).not.toHaveProperty("agentId");
  });

  it("Review-, Prüfer- und Lernläufe verbrauchen die Abweichung nicht (sie bleibt für plan/build)", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    await h.quine.runOverrides.set(t.id, { model: "x" });
    // weder answerer noch plan-review noch review noch learner noch CI-Reparatur: ein plan-Claim ist hier der erste, der sie bekommt
    const none = await h.claim({ kinds: ["review", "plan-review", "learner", "answerer"] });
    expect(none).toBeUndefined();
    expect(h.quine.runOverrides.peek(t.id)).toBeDefined();
    const plan = await h.claim({ kinds: ["plan"] });
    expect(plan?.agentOptions.model).toBe("x");
    expect(h.quine.runOverrides.peek(t.id)).toBeUndefined();
  });

  it("CI-/Konflikt-Reparatur verbraucht sie nicht", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    const t = await h.task(p.id);
    await h.queued(t.id);
    await h.quine.runOverrides.set(t.id, { model: "x" });
    const spy = h.quine.worker as unknown as { applyOverride: (r: unknown) => Promise<unknown> };
    // Ein build-Job mit fix.kind = ci: gleiches Ergebnis wie der Claim, aber ohne Verbrauch
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim).toBeDefined();
    expect(typeof spy.applyOverride).toBe("function");
    await h.quine.runOverrides.set(t.id, { model: "y" });
    expect(await spy.applyOverride({ run: { id: "r", phase: "build" }, task: { id: t.id }, project: { id: p.id }, fix: { kind: "ci" }, agentOptions: {} })).toBeUndefined();
    expect(await spy.applyOverride({ run: { id: "r", phase: "build" }, task: { id: t.id }, project: { id: p.id }, fix: { kind: "conflict" }, agentOptions: {} })).toBeUndefined();
    expect(h.quine.runOverrides.peek(t.id)?.model).toBe("y");
  });
});

describe("Kosten", () => {
  const rec = (runId: string, costUsd: number): RunUsageRecord => ({ runId, taskId: "t", projectId: "p", stage: "build", at: "2026-12-01T10:00:00Z", tokens: 10, costUsd });

  it("attribute/aggregate ordnen dem Ersatz-Agenten zu und zählen overridden; Einträge ohne Feld bleiben lesbar", () => {
    const refs: Record<string, object> = {
      a: { projectId: "p", role: "implementer", agentId: "impl2", override: { agentId: "impl2", from: { agentId: "implementer" } } },
      b: { projectId: "p", role: "implementer", agentId: "implementer" },
      c: { projectId: "p", role: "implementer", agentId: "implementer", override: { model: "x", from: {} } },
    };
    const attributed = attribute([rec("a", 1), rec("b", 2), rec("c", 3), rec("d", 4)], (id) => refs[id]);
    const { byAgent, unassigned } = aggregateByAgent(attributed);
    expect(byAgent.map((a) => [a.agentId, a.runs, a.overridden])).toEqual([["impl2", 1, 1], ["implementer", 2, 1]]);
    expect(unassigned?.runs).toBe(1);
    expect(aggregateByRole(attributed)).toEqual([expect.objectContaining({ role: "implementer", runs: 3, overridden: 2 })]);
  });

  it("alte run-agent.json ohne override bleibt lesbar", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "run-agent.json"), JSON.stringify({ version: 2, runs: { r: { model: "m", agentId: "planner", role: "planner" } } }));
    const store = new RunAgentStore({ dataDir: dir, log: silentLogger });
    await store.load();
    expect(store.get("r")).toEqual({ model: "m", agentId: "planner", role: "planner" });
  });

  it("GET /projects/:id/usage und /agents liefern overridden", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    await h.quine.runOverrides.set(t.id, { model: "anders" });
    const claim = await h.claim({ kinds: ["plan"] });
    await h.sendEvents(claim, { events: [{ type: "usage", models: [{ model: "anders", input: 1, output: 1, costUsd: 0.5 }] }] });
    const usage = await h.api<{ byAgent?: { agentId: string; overridden: number }[]; byRole: { role: string; overridden: number }[] }>("GET", `/api/projects/${p.id}/usage`);
    expect(usage.json.byAgent?.[0]).toMatchObject({ agentId: "planner", overridden: 1 });
    const agents = await h.api<{ agents: { id: string; usage?: { overridden: number } }[] }>("GET", `/api/projects/${p.id}/agents`);
    expect(agents.json.agents.find((a) => a.id === "planner")?.usage?.overridden).toBe(1);
  });
});
