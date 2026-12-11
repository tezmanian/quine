import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryEvent } from "@quine/plugin-sdk";
import { listen, type RunningServer } from "../src/server.js";
import { asSession, sleep, type Harness } from "./helpers.js";
import { mcpSetup, type McpHarness } from "./mcp-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const servers: RunningServer[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  for (const s of servers.splice(0)) await s.close();
});

const SYSTEM_REF = { id: "test", displayName: "test" };

interface World {
  m: McpHarness;
  hidden: { projectId: string; taskId: string; planId: string; runId: string };
  visible: { projectId: string; taskId: string; planId: string; runId: string };
  /** Aufruf als bob (member, Projekt „hidden“ = none) */
  bob: ReturnType<typeof asSession>;
  admin: ReturnType<typeof asSession>;
}

async function world(): Promise<World> {
  const m = await mcpSetup();
  const h = m.h;
  const make = async (name: string): Promise<World["hidden"]> => {
    const project = await h.project({ name });
    const task = await h.task(project.id, { title: `Aufgabe ${name}` });
    const { plan, claim } = await h.planned(task.id);
    return { projectId: project.id, taskId: task.id, planId: plan?.id as string, runId: claim.run.id };
  };
  const hidden = await make("Geheim");
  const visible = await make("Offen");
  await h.quine.projectRoles.set(hidden.projectId, m.bob.id, "none", SYSTEM_REF);
  await h.quine.projectRoles.set(hidden.projectId, m.carol.id, "none", SYSTEM_REF);
  return { m, hidden, visible, bob: asSession(h, m.bob.session), admin: asSession(h, m.ada.session) };
}

const ids = (list: unknown): string[] => (list as { id: string }[]).map((x) => x.id);

describe("Sichtbarkeit: Projektrolle none (REST)", () => {
  it("Projekte, Aufgaben, Pläne, Läufe, Board, Archiv und Suche zeigen das Projekt nicht", async () => {
    const w = await world();
    const { hidden, visible } = w;
    expect(ids((await w.bob("GET", "/api/projects")).json)).toEqual([visible.projectId]);
    expect(ids((await w.admin("GET", "/api/projects")).json).sort()).toEqual([hidden.projectId, visible.projectId].sort());
    expect(ids((await w.bob("GET", "/api/tasks")).json)).toEqual([visible.taskId]);
    expect(ids((await w.bob("GET", `/api/tasks?projectId=${hidden.projectId}`)).json)).toEqual([]);
    expect(((await w.bob("GET", "/api/tasks?limit=10")).json as { total: number }).total).toBe(1);
    expect(ids((await w.bob("GET", "/api/tasks?archived=false")).json)).toEqual([visible.taskId]); // Board
    expect(ids((await w.bob("GET", "/api/tasks?archived=true")).json)).toEqual([]); // Archiv
    expect(ids((await w.bob("GET", "/api/tasks?q=Geheim")).json)).toEqual([]); // Suche
    expect(ids((await w.admin("GET", "/api/tasks?q=Geheim")).json)).toEqual([hidden.taskId]);
    expect(ids((await w.bob("GET", "/api/plans")).json)).toEqual([visible.planId]);
    expect(ids((await w.bob("GET", `/api/plans?taskId=${hidden.taskId}`)).json)).toEqual([]);
    expect(ids((await w.bob("GET", "/api/runs")).json)).toEqual([visible.runId]);
    expect(ids((await w.bob("GET", `/api/runs?taskId=${hidden.taskId}`)).json)).toEqual([]);
    expect(ids((await w.admin("GET", "/api/runs")).json).sort()).toEqual([hidden.runId, visible.runId].sort());
  });

  it("Einzelabrufe sind 404 (nicht 403), bekannte Projekte bleiben erreichbar", async () => {
    const w = await world();
    const { hidden, visible } = w;
    const hiddenGets = [
      `/api/projects/${hidden.projectId}`,
      `/api/projects/${hidden.projectId}/settings`,
      `/api/projects/${hidden.projectId}/settings/history`,
      `/api/projects/${hidden.projectId}/flaky-tests`,
      `/api/projects/${hidden.projectId}/learning`,
      `/api/projects/${hidden.projectId}/members`,
      `/api/tasks/${hidden.taskId}`,
      `/api/tasks/${hidden.taskId}/plans`,
      `/api/tasks/${hidden.taskId}/runs`,
      `/api/tasks/${hidden.taskId}/clarification`,
      `/api/plans/${hidden.planId}`,
      `/api/plans/${hidden.planId}/reviews`,
      `/api/runs/${hidden.runId}`,
      `/api/runs/${hidden.runId}/events`,
      `/api/runs/${hidden.runId}/log`,
      `/api/runs/${hidden.runId}/patch`,
      `/api/runs/${hidden.runId}/review`,
    ];
    for (const path of hiddenGets) expect([path, (await w.bob("GET", path)).status]).toEqual([path, 404]);
    for (const path of hiddenGets.filter((p) => !p.endsWith("/members"))) {
      const seen = path.replace(hidden.projectId, visible.projectId).replace(hidden.taskId, visible.taskId).replace(hidden.planId, visible.planId).replace(hidden.runId, visible.runId);
      expect([seen, (await w.bob("GET", seen)).status === 404 && !seen.endsWith("/patch") && !seen.endsWith("/review") && !seen.endsWith("/learning")]).toEqual([seen, false]);
    }
    // Schreibende Aufrufe: auch 404, nichts ändert sich
    for (const [method, path, body] of [
      ["POST", `/api/tasks/${hidden.taskId}/pause`, undefined],
      ["POST", `/api/tasks/${hidden.taskId}/cancel`, {}],
      ["POST", `/api/plans/${hidden.planId}/approve`, {}],
      ["PATCH", `/api/projects/${hidden.projectId}`, { name: "x" }],
      ["POST", "/api/tasks", { projectId: hidden.projectId, title: "neu" }],
    ] as const) {
      expect([method, path, (await w.bob(method, path, body)).status]).toEqual([method, path, 404]);
    }
    expect(w.m.h.quine.taskPauses.isPaused(hidden.taskId)).toBe(false);
    expect((await w.m.h.quine.storage.tasks.list({ projectId: hidden.projectId })).length).toBe(1);
  });

  it("Sammelaktionen prüfen je Aufgabe: versteckte Aufgaben sind „nicht gefunden“, sichtbare gehen durch", async () => {
    const w = await world();
    const res = await w.bob<{ results: { id: string; ok: boolean; error?: { code: string } }[] }>("POST", "/api/tasks/archive", { ids: [w.hidden.taskId, w.visible.taskId] });
    expect(res.status).toBe(200);
    expect(res.json.results.find((r) => r.id === w.hidden.taskId)).toMatchObject({ ok: false, error: { code: "not_found" } });
    // die sichtbare Aufgabe wird geprüft (ob sie archivierbar ist, entscheidet der Zustand), aber nie als „nicht gefunden“ abgewiesen
    expect(res.json.results.find((r) => r.id === w.visible.taskId)?.error?.code).not.toBe("not_found");
    expect(res.json.results.find((r) => r.id === w.visible.taskId)?.error?.code).not.toBe("forbidden");
    expect(w.m.h.quine.taskArchive.get(w.hidden.taskId)).toBeUndefined();
  });

  it("GET /api/me nennt das Projekt nicht; ein Admin mit Projektrolle none sieht trotzdem alles", async () => {
    const w = await world();
    const me = (await w.bob<{ projects: Record<string, unknown> }>("GET", "/api/me")).json;
    expect(Object.keys(me.projects)).toEqual([w.visible.projectId]);
    await w.m.h.quine.projectRoles.set(w.hidden.projectId, w.m.ada.id, "none", SYSTEM_REF);
    expect((await w.admin("GET", `/api/projects/${w.hidden.projectId}`)).status).toBe(200);
  });

  it("eine Rollenänderung gilt sofort: wieder member sieht das Projekt, none verbirgt es", async () => {
    const w = await world();
    expect((await w.admin("PUT", `/api/projects/${w.hidden.projectId}/members/${w.m.bob.id}`, { role: "member" })).status).toBe(200);
    expect((await w.bob("GET", `/api/tasks/${w.hidden.taskId}`)).status).toBe(200);
    expect((await w.admin("PUT", `/api/projects/${w.hidden.projectId}/members/${w.m.bob.id}`, { role: "none" })).status).toBe(200);
    expect((await w.bob("GET", `/api/tasks/${w.hidden.taskId}`)).status).toBe(404);
  });
});

describe("Sichtbarkeit: Live-Ereignisse (SSE)", () => {
  async function live(h: Harness, port: number, session: string): Promise<{ messages: FactoryEvent[] }> {
    const ticket = await asSession(h, session)<{ ticket: string }>("POST", "/api/events-ticket");
    const ws = new WebSocket(`ws://127.0.0.1:${port}/events?ticket=${ticket.json.ticket}`);
    sockets.push(ws);
    const messages: FactoryEvent[] = [];
    ws.addEventListener("message", (e) => messages.push(JSON.parse(String(e.data)) as FactoryEvent));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket konnte nicht verbinden")), { once: true });
    });
    return { messages };
  }
  const taskIds = (messages: FactoryEvent[]): string[] =>
    messages.flatMap((m) => (m.type === "task.created" ? [m.task.id] : m.type === "task.status" ? [m.taskId] : m.type === "plan.ready" ? [m.plan.taskId] : []));

  it("Ereignisse eines Projekts mit none kommen nicht an (task, plan, run, Fehler); der Admin bekommt alles", async () => {
    const w = await world();
    const h = w.m.h;
    const server = await listen(h.quine, { port: 0, host: "127.0.0.1" });
    servers.push(server);
    const bob = await live(h, server.port, w.m.bob.session);
    const ada = await live(h, server.port, w.m.ada.session);

    // Ereignisse beider Projekte: neue Aufgaben, Planbereitschaft, Lauf-Ereignisse, Fehler
    const hiddenNew = await h.task(w.hidden.projectId, { title: "neu geheim" });
    const visibleNew = await h.task(w.visible.projectId, { title: "neu offen" });
    const planned = await h.planned(hiddenNew.id);
    h.quine.bus.emit({ type: "run.event", runId: w.hidden.runId, event: { type: "message", text: "geheimer Text" } });
    h.quine.bus.emit({ type: "run.event", runId: w.visible.runId, event: { type: "message", text: "offener Text" } });
    h.quine.bus.emit({ type: "approval.requested", runId: w.hidden.runId, action: "git push", risk: "high" });
    h.quine.bus.emit({ type: "server.error", message: "Interna", at: new Date().toISOString() });
    await sleep(300);

    const text = JSON.stringify(bob.messages);
    expect(text).not.toContain(w.hidden.projectId);
    expect(text).not.toContain(hiddenNew.id);
    expect(text).not.toContain(planned.plan?.id);
    expect(text).not.toContain("geheimer Text");
    expect(text).not.toContain("Interna");
    expect(taskIds(bob.messages)).toContain(visibleNew.id);
    expect(bob.messages.some((m) => m.type === "run.event" && m.runId === w.visible.runId)).toBe(true);
    expect(bob.messages.some((m) => m.type === "run.event" && m.runId === w.hidden.runId)).toBe(false);
    expect(bob.messages.some((m) => m.type === "approval.requested")).toBe(false);
    // Admin: alles
    expect(taskIds(ada.messages)).toEqual(expect.arrayContaining([hiddenNew.id, visibleNew.id]));
    expect(JSON.stringify(ada.messages)).toContain("geheimer Text");
    expect(ada.messages.some((m) => m.type === "server.error")).toBe(true);
  });

  it("Rollenänderung bei offener Verbindung: ab dem nächsten Ereignis gefiltert bzw. wieder geliefert", async () => {
    const w = await world();
    const h = w.m.h;
    const server = await listen(h.quine, { port: 0, host: "127.0.0.1" });
    servers.push(server);
    const bob = await live(h, server.port, w.m.bob.session);
    const emit = (text: string): void => h.quine.bus.emit({ type: "run.event", runId: w.visible.runId, event: { type: "message", text } });
    emit("eins");
    await sleep(150);
    expect(JSON.stringify(bob.messages)).toContain("eins");

    // bob verliert den Zugang zum sichtbaren Projekt, die Verbindung bleibt offen
    expect((await w.admin("PUT", `/api/projects/${w.visible.projectId}/members/${w.m.bob.id}`, { role: "none" })).status).toBe(200);
    emit("zwei");
    await sleep(150);
    expect(JSON.stringify(bob.messages)).not.toContain("zwei");

    // und bekommt ihn zurück: ab dem nächsten Ereignis wieder
    expect((await w.admin("DELETE", `/api/projects/${w.visible.projectId}/members/${w.m.bob.id}`)).status).toBe(204);
    emit("drei");
    await sleep(150);
    expect(JSON.stringify(bob.messages)).toContain("drei");

    // und bekommt Zugang zu dem anderen Projekt
    h.quine.bus.emit({ type: "run.event", runId: w.hidden.runId, event: { type: "message", text: "vier" } });
    await sleep(150);
    expect(JSON.stringify(bob.messages)).not.toContain("vier");
    await w.admin("PUT", `/api/projects/${w.hidden.projectId}/members/${w.m.bob.id}`, { role: "viewer" });
    h.quine.bus.emit({ type: "run.event", runId: w.hidden.runId, event: { type: "message", text: "fünf" } });
    await sleep(150);
    expect(JSON.stringify(bob.messages)).toContain("fünf");
  });

  it("eine Verbindung nur mit UI-Token (ohne Benutzer) bekommt weiter alles", async () => {
    const w = await world();
    const h = w.m.h;
    const server = await listen(h.quine, { port: 0, host: "127.0.0.1" });
    servers.push(server);
    const ticket = await asSession(h, undefined)<{ ticket: string }>("POST", "/api/events-ticket");
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/events?ticket=${ticket.json.ticket}`);
    sockets.push(ws);
    const messages: string[] = [];
    ws.addEventListener("message", (e) => messages.push(String(e.data)));
    await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve(), { once: true }));
    h.quine.bus.emit({ type: "run.event", runId: w.hidden.runId, event: { type: "message", text: "geheimer Text" } });
    await sleep(150);
    expect(messages.join()).toContain("geheimer Text");
  });
});

describe("Sichtbarkeit: MCP", () => {
  it("alle Werkzeuge und Listen blenden das Projekt mit none aus, Einzelabrufe sind „nicht gefunden“", async () => {
    const w = await world();
    const { m, hidden, visible } = w;
    const t = (await m.token(m.bob)).token;
    const call = async (name: string, args: Record<string, unknown> = {}): ReturnType<McpHarness["call"]> => m.call(t, name, args);

    expect((await call("list_projects")).body.data.map((p: { id: string }) => p.id)).toEqual([visible.projectId]);
    const tasks = (await call("list_tasks")).body.data as { items: { id: string }[]; total: number };
    expect(tasks.items.map((x) => x.id)).toEqual([visible.taskId]);
    expect(tasks.total).toBe(1);
    expect(((await call("list_tasks", { projectId: hidden.projectId })).body.data as { total: number }).total).toBe(0);
    expect(((await call("list_tasks", { q: "Geheim" })).body.data as { total: number }).total).toBe(0);
    expect(((await call("list_runs")).body.data as { items: { id: string }[] }).items.map((r) => r.id)).toEqual([visible.runId]);
    expect(((await call("list_runs", { taskId: hidden.taskId })).body.data as { total: number }).total).toBe(0);
    const queue = (await call("get_queue")).body.data as { queue: { taskId: string }[] };
    expect(queue.queue.map((q) => q.taskId)).not.toContain(hidden.taskId);

    for (const [name, args] of [
      ["get_project", { projectId: hidden.projectId }],
      ["get_task", { taskId: hidden.taskId }],
      ["get_run", { runId: hidden.runId }],
      ["get_run_log", { runId: hidden.runId }],
      ["get_run_review", { runId: hidden.runId }],
      ["list_flaky_tests", { projectId: hidden.projectId }],
      ["list_inbox", { projectId: hidden.projectId }],
    ] as const) {
      const r = await call(name, args);
      expect([name, r.isError, r.body.error?.code]).toEqual([name, true, "not_found"]);
    }
    for (const [name, args] of [
      ["get_project", { projectId: visible.projectId }],
      ["get_task", { taskId: visible.taskId }],
      ["get_run", { runId: visible.runId }],
      ["get_run_log", { runId: visible.runId }],
    ] as const) {
      expect([name, (await call(name, args)).isError]).toEqual([name, false]);
    }
    // der Admin sieht beides
    const ta = (await m.token(m.ada)).token;
    expect((await m.call(ta, "list_projects")).body.data).toHaveLength(2);
  });

  it("eine Rollenänderung wirkt beim nächsten Aufruf, auch mit demselben Token", async () => {
    const w = await world();
    const { m, hidden } = w;
    const t = (await m.token(m.bob)).token;
    expect((await m.call(t, "get_task", { taskId: hidden.taskId })).isError).toBe(true);
    await w.admin("PUT", `/api/projects/${hidden.projectId}/members/${m.bob.id}`, { role: "viewer" });
    expect((await m.call(t, "get_task", { taskId: hidden.taskId })).isError).toBe(false);
    await w.admin("PUT", `/api/projects/${hidden.projectId}/members/${m.bob.id}`, { role: "none" });
    expect((await m.call(t, "get_task", { taskId: hidden.taskId })).isError).toBe(true);
    expect(((await m.call(t, "list_projects")).body.data as unknown[]).length).toBe(1);
  });
});
