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

describe("Verlauf je Agent", () => {
  type Entry = { field?: string; action: string; old?: string; new?: string; length?: number; by: string; byId: string; at: string };
  type Hist = { projectId: string; agentId: string; entries: Entry[] };
  const base = [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }];

  it("Feld, alt und neu; langer Prompt gekürzt; Bool und Zahl als Zeichenfolge; Unverändertes ohne Eintrag", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: base });
    const long = "x".repeat(500);
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [base[0], { ...base[1], prompt: long, invokeSkills: true, maxSubagents: 4 }, base[2]] });
    const r = await h.api<Hist>("GET", `/api/projects/${p.id}/agents/implementer/history`);
    expect(r.status).toBe(200);
    expect(r.json.entries.map((e) => e.field).sort()).toEqual(["invokeSkills", "maxSubagents", "prompt"]);
    const prompt = r.json.entries.find((e) => e.field === "prompt");
    expect(prompt).toMatchObject({ action: "set", old: "", length: 500 });
    expect(prompt?.new).toBe(`${"x".repeat(200)}…`);
    expect(r.json.entries.find((e) => e.field === "invokeSkills")).toMatchObject({ old: "", new: "true" });
    expect(r.json.entries.find((e) => e.field === "maxSubagents")).toMatchObject({ old: "", new: "4" });
    // unverändert: kein weiterer Eintrag
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [base[0], { ...base[1], prompt: long, invokeSkills: true, maxSubagents: 4 }, base[2]] });
    expect((await h.api<Hist>("GET", `/api/projects/${p.id}/agents/implementer/history`)).json.entries).toHaveLength(3);
  });

  it("Reset und Löschen; filtert auf den Agenten; neueste zuerst; limit", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [base[0], { ...base[1], focus: "a" }, base[2]] });
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [base[0], { ...base[1], focus: "b" }, base[2]] });
    await h.api("POST", `/api/projects/${p.id}/agents/implementer/reset`, { fields: ["focus"] });
    const r = await h.api<Hist>("GET", `/api/projects/${p.id}/agents/implementer/history`);
    expect(r.json.entries.map((e) => [e.action, e.old, e.new])).toEqual([["reset", "b", undefined], ["set", "a", "b"], ["set", "", "a"]]);
    expect((await h.api<Hist>("GET", `/api/projects/${p.id}/agents/implementer/history?limit=1`)).json.entries).toHaveLength(1);
    expect((await h.api<Hist>("GET", `/api/projects/${p.id}/agents/planner/history`)).json.entries).toEqual([]);
    await h.api("DELETE", `/api/projects/${p.id}/agents/reviewer`);
    const del = await h.api<Hist>("GET", `/api/projects/${p.id}/agents/reviewer/history`);
    expect(del.json.entries).toMatchObject([{ action: "reset" }]);
    expect(del.json.entries[0]?.field).toBeUndefined();
  });

  it("Zugangsdaten-Muster in alten Texten: nur die Länge, kein Text", async () => {
    const h = await setup();
    const p = await h.project();
    const secret = `ghp_${"a".repeat(30)}`;
    // alte Datei aus der Zeit vor der Prüfung: schreibt am Schema vorbei
    await h.quine.agents.setProjectAgents(p.id, base as never);
    const own = (await h.quine.agents.projectAgents(p.id)) ?? [];
    own[1] = { ...own[1], prompt: secret } as never;
    (h.quine.agents as unknown as { projects: Map<string, unknown> }).projects.set(p.id, own);
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: base });
    const r = await h.api<Hist>("GET", `/api/projects/${p.id}/agents/implementer/history`);
    expect(r.json.entries).toMatchObject([{ field: "prompt", action: "reset" }]);
    expect(JSON.stringify(r.json)).not.toContain("ghp_");
  });

  it("404 bei unbekanntem Projekt, leere Liste ohne Verlauf; alte Einträge ohne Feld werden geliefert", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("GET", "/api/projects/gibt-es-nicht/agents/planner/history")).status).toBe(404);
    expect((await h.api<Hist>("GET", `/api/projects/${p.id}/agents/planner/history`)).json.entries).toEqual([]);
    await h.quine.settings.recordAgentChanges(p.id, [{ agentId: "planner", action: "set", promptLength: 7 }], undefined);
    const r = await h.api<Hist>("GET", `/api/projects/${p.id}/agents/planner/history`);
    expect(r.json.entries).toMatchObject([{ action: "set", length: 7, by: "system" }]);
    expect(r.json.entries[0]?.field).toBeUndefined();
  });

  it("die Verlaufs-Route verlangt settings.manage; der allgemeine Verlauf liefert keine Texte", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" } });
    const admin = (await loginAs(h, "ada")).json;
    const member = (await loginAs(h, "bob")).json;
    await h.quine.storage.auth?.users.update(member.user.id, { role: "viewer" });
    const p = await h.project();
    const asAdmin = asSession(h, admin.sessionToken);
    await asAdmin("PUT", `/api/projects/${p.id}/agents`, { agents: [base[0], { ...base[1], prompt: "streng intern" }, base[2]] });
    expect((await asSession(h, member.sessionToken)("GET", `/api/projects/${p.id}/agents/implementer/history`)).status).toBe(403);
    expect((await asAdmin("GET", `/api/projects/${p.id}/agents/implementer/history`)).status).toBe(200);
    const general = await asSession(h, member.sessionToken)("GET", `/api/projects/${p.id}/settings/history`);
    expect(JSON.stringify(general.json)).not.toContain("streng");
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
    expect(before.json.skillSources).toEqual({ paths: [], names: [], collection: [] });
    for (const a of before.json.agents) expect(a.skillsCheck).toEqual({ available: [], missing: [], known: false, items: [] });

    await h.api("PUT", "/api/agent-defaults", { defaults: { reviewer: { skills: "test, fehlt" } } });
    await h.quine.projectSkills.set(p.id, { names: ["lint", "test"], paths: [".claude/skills"] });
    const v = await h.api<SkillView>("GET", `/api/projects/${p.id}/agents`);
    expect(v.json.skillSources.names).toEqual(["lint", "test"]);
    expect(v.json.agents.find((a) => a.role === "reviewer")?.skillsCheck).toMatchObject({ available: ["test"], missing: ["fehlt"], known: true });
    expect(v.json.agents.find((a) => a.role === "implementer")?.skillsCheck).toMatchObject({ available: ["lint", "test"], missing: [], known: true });
    expect(v.json.agents.find((a) => a.role === "implementer")?.skills).toBe("all"); // das Feld bleibt der Text
  });
});

describe("Zuletzt genutztes Modell", () => {
  it("lastModel/lastModelAt je Agent und lastModels je Rolle; nichts ohne Modellangabe", async () => {
    const h = await setup();
    const p = await h.project();
    const ctx = { taskId: "t1", projectId: p.id, stage: "build" as const };
    await h.quine.runAgents.set("m1", { projectId: p.id, role: "implementer", agentId: "implementer" });
    await h.quine.runAgents.set("m2", { projectId: p.id, role: "planner", agentId: "planner" });
    await h.quine.runUsage.record("m1", ctx, [{ type: "usage", tokens: 10, models: [{ model: "claude-small", input: 1 }, { model: "claude-sonnet-5-5", input: 9 }] }]);
    await h.quine.runUsage.record("m2", { ...ctx, stage: "plan" }, [{ type: "usage", tokens: 10 }]);

    const v = await h.api<{ agents: Array<{ id: string; lastModel?: string; lastModelAt?: string }> }>("GET", `/api/projects/${p.id}/agents`);
    const by = (id: string) => v.json.agents.find((a) => a.id === id);
    expect(by("implementer")?.lastModel).toBe("claude-sonnet-5-5");
    expect(typeof by("implementer")?.lastModelAt).toBe("string");
    expect(by("planner")?.lastModel).toBeUndefined();

    const d = await h.api<{ lastModels: Record<string, { model: string; at: string }> }>("GET", "/api/agent-defaults");
    expect(d.json.lastModels["implementer"]?.model).toBe("claude-sonnet-5-5");
    expect(d.json.lastModels["planner"]).toBeUndefined();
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

describe("Version der Agentenliste (If-Match)", () => {
  type Ver = View & { version: string };
  type DefVer = { defaults: Defaults; version: string };
  const entries = (v: Ver, name?: string) => v.agents.map((a) => ({ id: a.id, role: a.role, ...(name !== undefined && a.id === "planner" ? { name } : {}) }));

  it("GET liefert version und ETag, stabil bei unveränderter Liste, anders nach Änderung", async () => {
    const h = await setup();
    const p = await h.project();
    const a = await h.api<Ver>("GET", `/api/projects/${p.id}/agents`);
    const b = await h.api<Ver>("GET", `/api/projects/${p.id}/agents`);
    expect(a.json.version).toBeTruthy();
    expect(a.res.headers.get("etag")).toBe(`"${a.json.version}"`);
    expect(b.json.version).toBe(a.json.version);
    const put = await h.api<Ver>("PUT", `/api/projects/${p.id}/agents`, { agents: entries(a.json), version: a.json.version });
    expect(put.status).toBe(200);
    expect(put.json.version).not.toBe(a.json.version);
    expect(put.res.headers.get("etag")).toBe(`"${put.json.version}"`);
    expect((await h.api<Ver>("GET", `/api/projects/${p.id}/agents`)).json.version).toBe(put.json.version);
  });

  it("PUT mit If-Match: aktuelle Version ok, zweiter Bearbeiter mit alter Version 409 und die Liste bleibt die des ersten", async () => {
    const h = await setup();
    const p = await h.project();
    const url = `/api/projects/${p.id}/agents`;
    const start = (await h.api<Ver>("GET", url)).json;
    const first = await h.request<Ver>("PUT", url, { agents: entries(start, "Eins") }, { "if-match": `"${start.version}"` });
    expect(first.status).toBe(200);
    const second = await h.request<Err>("PUT", url, { agents: entries(start, "Zwei") }, { "if-match": `W/"${start.version}"` });
    expect(second.status).toBe(409);
    expect(second.json.error.code).toBe("agents_changed");
    const now = (await h.api<Ver>("GET", url)).json;
    expect(now.agents.find((x) => x.id === "planner")?.name).toBe("Eins");
    // mit der neuen Version klappt es; `*` passt immer
    expect((await h.request("PUT", url, { agents: entries(start, "Drei") }, { "if-match": now.version })).status).toBe(200);
    expect((await h.request("PUT", url, { agents: entries(start, "Vier") }, { "if-match": "*" })).status).toBe(200);
  });

  it("PUT mit version im Body; ohne Version weiterhin erlaubt; Widerspruch Header/Body ⇒ 400", async () => {
    const h = await setup();
    const p = await h.project();
    const url = `/api/projects/${p.id}/agents`;
    const v = (await h.api<Ver>("GET", url)).json;
    const list = entries(v);
    expect((await h.api<Err>("PUT", url, { agents: list, version: "falsch" })).status).toBe(409);
    expect((await h.request<Err>("PUT", url, { agents: list, version: v.version }, { "if-match": '"anders"' })).status).toBe(400);
    expect((await h.api("PUT", url, { agents: list, version: v.version })).status).toBe(200);
    expect((await h.api("PUT", url, { agents: list })).status).toBe(200);
  });

  it("gleichzeitige PUTs mit gleicher Version: genau einer 200, einer 409", async () => {
    const h = await setup();
    const p = await h.project();
    const url = `/api/projects/${p.id}/agents`;
    const v = (await h.api<Ver>("GET", url)).json;
    const rs = await Promise.all(["A", "B", "C"].map((n) => h.api("PUT", url, { agents: entries(v, n), version: v.version })));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  });

  it("Projekt ohne eigene Liste hat eine gültige Version; POST und DELETE liefern die neue", async () => {
    const h = await setup();
    const p = await h.project();
    const url = `/api/projects/${p.id}/agents`;
    const v = (await h.api<Ver>("GET", url)).json;
    expect(v.inherited).toBe(true);
    expect(v.version).toBeTruthy();
    const added = await h.api<Ver>("POST", url, { agent: { id: "dev-2", role: "implementer", name: "Zweiter" } });
    expect(added.status).toBe(201);
    expect(added.json.version).not.toBe(v.version);
    const del = await h.api<Ver>("DELETE", `${url}/dev-2`);
    expect(del.json.version).toBeTruthy();
    // Änderung der Standards ändert die Projektversion nicht
    const before = (await h.api<Ver>("GET", url)).json.version;
    await h.api("PUT", "/api/agent-defaults", { defaults: { implementer: { model: "opus" } } });
    expect((await h.api<Ver>("GET", url)).json.version).toBe(before);
  });

  it("Standards: version/ETag, 409 bei alter Version, ohne Version erlaubt, Widerspruch 400, Parallel", async () => {
    const h = await setup();
    const g = await h.api<DefVer>("GET", "/api/agent-defaults");
    expect(g.res.headers.get("etag")).toBe(`"${g.json.version}"`);
    const ok = await h.request<DefVer>("PUT", "/api/agent-defaults", { defaults: { implementer: { model: "opus" } } }, { "if-match": `"${g.json.version}"` });
    expect(ok.status).toBe(200);
    expect(ok.json.version).not.toBe(g.json.version);
    const stale = await h.api<Err>("PUT", "/api/agent-defaults", { defaults: { implementer: { model: "sonnet" } }, version: g.json.version });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe("agents_changed");
    expect(h.quine.agents.getDefaults().implementer.model).toBe("opus");
    expect((await h.request("PUT", "/api/agent-defaults", { defaults: {}, version: ok.json.version }, { "if-match": '"x"' })).status).toBe(400);
    expect((await h.api("PUT", "/api/agent-defaults", { defaults: { implementer: { model: "sonnet" } } })).status).toBe(200);
    const cur = (await h.api<DefVer>("GET", "/api/agent-defaults")).json.version;
    const rs = await Promise.all(["a", "b"].map((m) => h.api("PUT", "/api/agent-defaults", { defaults: { implementer: { model: m } }, version: cur })));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

describe("Agent Gemini (agents.gemini.enabled, Entscheidung 0046 B)", () => {
  const gemini = { id: "implementer", role: "implementer", plugin: "gemini" };
  const list = (extra: object[] = []) => ({ agents: [{ id: "planner", role: "planner" }, gemini, ...extra] });

  it("Einstellung: global, Standard aus, nur true/false", async () => {
    const h = await setup();
    const view = (await h.api<{ global: Record<string, { ui: unknown; default: unknown }>; registry: { key: string; scope: string; type: string; section: string }[] }>("GET", "/api/settings")).json;
    expect(view.global["agents.gemini.enabled"]).toEqual({ ui: null, default: false });
    expect(view.registry.find((e) => e.key === "agents.gemini.enabled")).toMatchObject({ scope: "global", type: "bool", section: "worker" });
    expect((await h.api("PATCH", "/api/settings", { "agents.gemini.enabled": "ja" })).status).toBe(400);
  });

  it("aus: Speichern mit plugin=gemini wird abgelehnt (Liste, Anlegen, Standards); ein anderes Plugin geht", async () => {
    const h = await setup();
    const p = await h.project();
    const put = await h.api<Err>("PUT", `/api/projects/${p.id}/agents`, list());
    expect(put.status).toBe(400);
    expect(put.json.error.message).toContain("agents.gemini.enabled");
    expect((await h.api("POST", `/api/projects/${p.id}/agents`, { agent: { ...gemini, id: "extra" } })).status).toBe(400);
    expect((await h.api("PUT", "/api/agent-defaults", { defaults: { implementer: { plugin: "gemini" } } })).status).toBe(400);
    expect(h.quine.agents.getDefaults().implementer.plugin).not.toBe("gemini");
    expect((await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer", plugin: "codex" }] })).status).toBe(200);
  });

  it("an: Speichern mit plugin=gemini wird angenommen; danach aus: bestehender Agent bleibt, neuer wird abgelehnt", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("PATCH", "/api/settings", { "agents.gemini.enabled": true })).status).toBe(200);
    expect((await h.api("PUT", `/api/projects/${p.id}/agents`, list())).status).toBe(200);
    expect((await h.api("PATCH", "/api/settings", { "agents.gemini.enabled": false })).status).toBe(200);
    // unverändert erneut speichern (z. B. Reihenfolge) ist erlaubt, ein weiterer Gemini-Agent nicht
    expect((await h.api("PUT", `/api/projects/${p.id}/agents`, list([{ id: "reviewer", role: "reviewer" }]))).status).toBe(200);
    expect((await h.api("PUT", `/api/projects/${p.id}/agents`, list([{ id: "reviewer", role: "reviewer", plugin: "gemini" }]))).status).toBe(400);
    const v = await h.api<View>("GET", `/api/projects/${p.id}/agents`);
    expect(v.json.agents.find((a) => a.id === "implementer")?.plugin).toBe("gemini");
  });

  it("Zugangsdaten GEMINI_API_KEY und GEMINI_OAUTH_CREDS_JSON erscheinen in der Liste, nie mit Wert", async () => {
    const h = await setup({ extraPlugins: ["agent-gemini-fake"], env: { QUINE_SECRETS_KEY: "ab".repeat(32) } });
    const value = ["tok", "gemini", "z".repeat(24)].join("-");
    const names = (await h.api<{ secrets: { name: string }[] }>("GET", "/api/agent-secrets")).json.secrets.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["GEMINI_API_KEY", "GEMINI_OAUTH_CREDS_JSON"]));
    expect((await h.api("PUT", "/api/agent-secrets/GEMINI_API_KEY", { value })).status).toBe(200);
    expect(JSON.stringify((await h.api("GET", "/api/agent-secrets")).json)).not.toContain(value);
  });
});

describe("Subagents: Rollen und Obergrenze (Entscheidung 0049, Baustein E)", () => {
  const roles = (extra: Record<string, unknown>, role: string) => [
    { id: "planner", role: "planner", ...(role === "planner" ? extra : {}) },
    { id: "implementer", role: "implementer", ...(role === "implementer" ? extra : {}) },
    { id: "reviewer", role: "reviewer", ...(role === "reviewer" ? extra : {}) },
  ];

  it("Planer und Reviewer dürfen subagents on (Plugin mit Fähigkeit), die Umsetzung nicht", async () => {
    const h = await setup();
    const p = await h.project();
    h.quine.plugins.capabilitiesOf = () => ({ subagents: true });
    for (const role of ["planner", "reviewer"]) {
      const ok = await h.api<View>("PUT", `/api/projects/${p.id}/agents`, { agents: roles({ subagents: "on", maxSubagents: 4 }, role) });
      expect(ok.status).toBe(200);
    }
    const bad = await h.api<Err>("PUT", `/api/projects/${p.id}/agents`, { agents: roles({ subagents: "on" }, "implementer") });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toMatch(/Subagents sind für diese Rolle nicht erlaubt/);
    const dup = await h.api<Err>("POST", `/api/projects/${p.id}/agents`, { agent: { id: "fix", role: "ci-fixer", subagents: "on" } });
    expect(dup.status).toBe(400);
  });

  it("Standards: subagents on nur für Planer, Plan-Kritiker, Reviewer", async () => {
    const h = await setup();
    h.quine.plugins.capabilitiesOf = () => ({ subagents: true });
    expect((await h.api("PUT", "/api/agent-defaults", { defaults: { planner: { subagents: "on" }, "plan-critic": { subagents: "on" }, reviewer: { subagents: "on" } } })).status).toBe(200);
    for (const role of ["implementer", "ci-fixer", "conflict-resolver", "answerer", "learner"]) {
      const r = await h.api<Err>("PUT", "/api/agent-defaults", { defaults: { [role]: { subagents: "on" } } });
      expect(r.status).toBe(400);
    }
  });

  it("Standard ist aus, maxSubagents höchstens 4", async () => {
    const h = await setup();
    const p = await h.project();
    const d = await h.api<{ defaults: Defaults }>("GET", "/api/agent-defaults");
    for (const role of Object.keys(d.json.defaults)) expect((d.json.defaults as Record<string, { subagents: string }>)[role]!.subagents).toBe("off");
    h.quine.plugins.capabilitiesOf = () => ({ subagents: true });
    expect((await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: roles({ subagents: "on", maxSubagents: 5 }, "planner") })).status).toBe(400);
    expect((await h.api("PUT", "/api/agent-defaults", { defaults: { planner: { maxSubagents: 5 } } })).status).toBe(400);
    expect((await h.api("PUT", "/api/agent-defaults", { defaults: { planner: { maxSubagents: 4 } } })).status).toBe(200);
  });
});
