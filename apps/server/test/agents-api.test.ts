import { describe, expect, it, vi } from "vitest";
import type { Defaults, ResolvedAgent } from "../src/agents.js";
import { asSession, authFakeState, loginAs, setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type Err = { error: { code: string; message: string } };
type View = { projectId: string; inherited: boolean; agents: ResolvedAgent[]; defaults: Defaults; problems: string[]; ignored?: { agentId: string; field: string }[] };

describe("/api/agent-defaults", () => {
  it("liefert die Standards; PUT ändert sie und sie kommen im Projekt an", async () => {
    const h = await setup();
    const p = await h.project();
    const r = await h.api<{ defaults: Defaults }>("GET", "/api/agent-defaults");
    expect(r.status).toBe(200);
    expect(r.json.defaults.reviewer.enabled).toBe(true);
    const put = await h.api<{ defaults: Defaults }>("PUT", "/api/agent-defaults", { defaults: { implementer: { model: "opus" } } });
    expect(put.status).toBe(200);
    const v = await h.api<View>("GET", `/api/projects/${p.id}/agents`);
    expect(v.json.inherited).toBe(true);
    expect(v.json.agents.find((a) => a.role === "implementer")?.model).toBe("opus");
    // Der Lauf bekommt das Modell ebenfalls (agentOptions)
    expect(h.quine.agents.getDefaults().implementer.model).toBe("opus");
  });
  it.each([
    [{ defaults: { implementer: { model: "bad model" } } }],
    [{ defaults: { implementer: { prompt: `ghp_${"a".repeat(30)}` } } }],
    [{ defaults: { boss: { model: "x" } } }],
    [{ defaults: { implementer: { unknown: 1 } } }],
    [{ nope: 1 }],
  ])("400 bei ungültigem Body %j", async (body) => {
    const h = await setup();
    const r = await h.api<Err>("PUT", "/api/agent-defaults", body);
    expect(r.status).toBe(400);
  });
});

describe("/api/projects/:id/agents", () => {
  it("404 für unbekanntes Projekt und Agenten", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("GET", "/api/projects/nope/agents")).status).toBe(404);
    expect((await h.api("DELETE", `/api/projects/${p.id}/agents/ghost`)).status).toBe(404);
  });

  it("Überschreibung, zurück auf Standard je Feld, Löschen", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise" });
    await h.api("PUT", "/api/agent-defaults", { defaults: { reviewer: { model: "sonnet" } } });
    const put = await h.api<View>("PUT", `/api/projects/${p.id}/agents`, {
      agents: [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer", model: "haiku", effort: "low" }, { id: "reviewer", role: "reviewer" }],
    });
    expect(put.status).toBe(200);
    expect(put.json.agents.find((a) => a.id === "implementer")).toMatchObject({ model: "haiku", effort: "low", overridden: ["model", "effort"] });
    const reset = await h.api<View>("POST", `/api/projects/${p.id}/agents/implementer/reset`, { fields: ["model"] });
    expect(reset.json.agents.find((a) => a.id === "implementer")).toMatchObject({ model: "", effort: "low" });
    expect(reset.json.agents.find((a) => a.id === "reviewer")?.model).toBe("sonnet");
    const hashBefore = reset.json.agents.find((a) => a.id === "reviewer")?.hash;
    expect(hashBefore).toMatch(/^[0-9a-f]{16}$/);
    const del = await h.api<Err>("DELETE", `/api/projects/${p.id}/agents/reviewer`);
    expect(del.status).toBe(400); // review.agent ist nicht off: der letzte Reviewer ist Pflicht
    expect(del.json.error.message).toContain("reviewer");
  });

  it("400: Grenzen (Fokus bei Parallelität, Pflichtrolle, doppelte ID, ungültige ID, Token im Prompt)", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise" });
    const base = [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer" }];
    const url = `/api/projects/${p.id}/agents`;
    const two = await h.api<Err>("PUT", url, { agents: [...base, { id: "r1", role: "reviewer" }, { id: "r2", role: "reviewer" }] });
    expect(two.status).toBe(400);
    expect(two.json.error.message).toContain("Schwerpunkt");
    const ok = await h.api<View>("PUT", url, { agents: [...base, { id: "r1", role: "reviewer", focus: "Code" }, { id: "r2", role: "reviewer", focus: "Sicherheit" }] });
    expect(ok.status).toBe(200);
    expect((await h.api<Err>("PUT", url, { agents: base })).json.error.message).toContain("reviewer");
    expect((await h.api<Err>("PUT", url, { agents: [...base, { id: "planner", role: "planner" }, { id: "x", role: "reviewer" }] })).status).toBe(400);
    expect((await h.api("PUT", url, { agents: [{ id: "Bad Id", role: "planner" }] })).status).toBe(400);
    expect((await h.api("PUT", url, { agents: [...base, { id: "x", role: "reviewer", prompt: `sk-ant-${"a".repeat(30)}` }] })).status).toBe(400);
    expect((await h.api("PUT", url, "{kaputt" as unknown)).status).toBe(400);
  });

  it("POST: neuer Agent und unabhängige Kopie aus anderem Projekt", async () => {
    const h = await setup();
    const a = await h.project();
    const b = await h.project();
    await h.api("PUT", `/api/projects/${a.id}/agents`, { agents: [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer", model: "opus" }, { id: "reviewer", role: "reviewer" }] });
    const copy = await h.api<View>("POST", `/api/projects/${b.id}/agents`, { copyFrom: { projectId: a.id, agentId: "implementer" } });
    expect(copy.status).toBe(201);
    expect(copy.json.agents.filter((x) => x.role === "implementer").map((x) => x.id)).toEqual(["implementer", "implementer-2"]);
    await h.api("PUT", `/api/agent-defaults`, { defaults: { implementer: { model: "haiku" } } });
    const after = await h.api<View>("GET", `/api/projects/${b.id}/agents`);
    expect(after.json.agents.find((x) => x.id === "implementer-2")?.model).toBe("opus"); // Kopie ist unabhängig vom Standard
    expect((await h.api("POST", `/api/projects/${b.id}/agents`, { copyFrom: { projectId: "nope", agentId: "x" } })).status).toBe(404);
    expect((await h.api("POST", `/api/projects/${b.id}/agents`, { agent: { id: "implementer", role: "implementer" } })).status).toBe(400);
  });

  it("Felder ohne Unterstützung des Plugins werden ignoriert und gemeldet", async () => {
    const h = await setup();
    const p = await h.project();
    // Das Test-Plugin agent-fake kennt keine capabilities; für claude-code gilt: subagents nicht unterstützt
    const caps = { models: ["^opus$"], efforts: ["low"], skills: true, subagents: false };
    h.quine.plugins.capabilitiesOf = () => caps;
    const r = await h.api<View>("PUT", `/api/projects/${p.id}/agents`, {
      agents: [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer", model: "sonnet", effort: "high", subagents: "on" }, { id: "reviewer", role: "reviewer" }],
    });
    expect(r.status).toBe(200);
    expect(r.json.ignored?.map((i) => i.field).sort()).toEqual(["effort", "model", "subagents"]);
    expect(r.json.agents.find((a) => a.id === "implementer")).toMatchObject({ model: "", effort: "", subagents: "off" });
  });

  it("Verlauf: Änderungen stehen ohne Prompttext im Verlauf", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner", role: "planner", prompt: "geheimer Text" }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }] });
    const hist = await h.api<{ entries: { key: string; length?: number }[] }>("GET", `/api/projects/${p.id}/settings/history`);
    expect(hist.json.entries.find((e) => e.key === "agents:planner")).toMatchObject({ length: 13 });
    expect(JSON.stringify(hist.json)).not.toContain("geheimer");
  });
});

describe("Rechte", () => {
  it("nur admin (Standards und Projekte)", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" } });
    const admin = (await loginAs(h, "ada")).json;
    const member = (await loginAs(h, "bob")).json;
    await h.quine.storage.auth?.users.update(member.user.id, { role: "member" });
    const asMember = asSession(h, member.sessionToken);
    expect((await asMember("GET", "/api/agent-defaults")).status).toBe(403);
    expect((await asMember("PUT", "/api/agent-defaults", { defaults: {} })).status).toBe(403);
    expect((await asMember("GET", "/api/projects/x/agents")).status).toBe(403);
    expect((await asSession(h, admin.sessionToken)("GET", "/api/agent-defaults")).status).toBe(200);
  });
});

describe("GET /api/projects/:id/agents: Skills je Projekt", () => {
  type Check = { available: string[]; missing: string[]; known: boolean; checkedAt?: string };
  type SkillView = { agents: (ResolvedAgent & { skillsCheck: Check })[]; skillSources: { paths: string[]; names: string[] } };
  it("known=false ohne Meldung; danach available/missing je Agent mit Vererbung des skills-Feldes", async () => {
    const h = await setup();
    const p = await h.project();
    const before = await h.api<SkillView>("GET", `/api/projects/${p.id}/agents`);
    expect(before.json.skillSources).toEqual({ paths: [], names: [] });
    for (const a of before.json.agents) expect(a.skillsCheck).toEqual({ available: [], missing: [], known: false });

    await h.api("PUT", "/api/agent-defaults", { defaults: { reviewer: { skills: "test, fehlt" } } });
    await h.quine.projectSkills.set(p.id, { names: ["lint", "test"], paths: [".claude/skills"] });
    const v = await h.api<SkillView>("GET", `/api/projects/${p.id}/agents`);
    expect(v.json.skillSources.names).toEqual(["lint", "test"]);
    expect(v.json.agents.find((a) => a.role === "reviewer")?.skillsCheck).toMatchObject({ available: ["test"], missing: ["fehlt"], known: true });
    expect(v.json.agents.find((a) => a.role === "implementer")?.skillsCheck).toMatchObject({ available: ["lint", "test"], missing: [], known: true });
    expect(v.json.agents.find((a) => a.role === "implementer")?.skills).toBe("all"); // das Feld bleibt der Text
  });
});

describe("Kosten je Agent", () => {
  type Usage = { runs: number; tokens: number; costUsd?: number; incomplete: boolean };
  it("usage je Agent (mit/ohne Kosten, ohne Läufe kein Feld) und byRole/byAgent in der Auswertung", async () => {
    const h = await setup();
    const p = await h.project();
    const other = await h.project();
    const ctx = { taskId: "t1", projectId: p.id, stage: "build" as const };
    await h.quine.runAgents.set("r1", { projectId: p.id, role: "implementer", agentId: "implementer", hash: "h1" });
    await h.quine.runAgents.set("r2", { projectId: p.id, role: "implementer", agentId: "implementer", hash: "h2" });
    await h.quine.runAgents.set("r3", { projectId: p.id, role: "planner", agentId: "planner" });
    await h.quine.runAgents.set("r4", { projectId: other.id, role: "implementer", agentId: "implementer" });
    await h.quine.runUsage.record("r1", ctx, [{ type: "usage", tokens: 100, costUsd: 0.5 }]);
    await h.quine.runUsage.record("r2", ctx, [{ type: "usage", tokens: 50, costUsd: 0.25 }]);
    await h.quine.runUsage.record("r3", { ...ctx, stage: "plan" }, [{ type: "usage", tokens: 30 }]);
    await h.quine.runUsage.record("r4", { ...ctx, projectId: other.id }, [{ type: "usage", tokens: 999, costUsd: 99 }]);
    await h.quine.runUsage.record("alt", ctx, [{ type: "usage", tokens: 7 }]); // ohne run-agent-Eintrag

    const v = await h.api<{ agents: Array<{ id: string; role: string; usage?: Usage }> }>("GET", `/api/projects/${p.id}/agents`);
    const by = (id: string) => v.json.agents.find((a) => a.id === id);
    expect(by("implementer")?.usage).toEqual({ runs: 2, tokens: 150, costUsd: 0.75, incomplete: false });
    expect(by("planner")?.usage).toEqual({ runs: 1, tokens: 30, incomplete: true });
    expect(by("reviewer") === undefined || by("reviewer")?.usage === undefined).toBe(true);

    const u = await h.api<{ total: { runs: number }; byRole: Array<{ role: string; runs: number }>; byAgent: Array<{ agentId: string; role: string; byHash: Record<string, unknown> }>; unassigned: { runs: number; tokens: number } }>("GET", `/api/projects/${p.id}/usage`);
    expect(u.json.total.runs).toBe(4);
    expect(u.json.byRole.map((r) => [r.role, r.runs])).toEqual([["implementer", 2], ["planner", 1]]);
    expect(u.json.byAgent.map((a) => a.agentId)).toEqual(["implementer", "planner"]);
    expect(Object.keys(u.json.byAgent[0]?.byHash ?? {})).toEqual(["h1", "h2"]);
    expect(u.json.unassigned).toMatchObject({ runs: 1, tokens: 7 });
    const none = await h.api<{ byRole: unknown[]; byAgent: unknown[] }>("GET", `/api/projects/${p.id}/usage?to=2000-01-01`);
    expect(none.json.byRole).toEqual([]);
    expect(none.json.byAgent).toEqual([]);
  });
});
