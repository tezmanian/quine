import { describe, expect, it, vi } from "vitest";
import type { Run, Task } from "@quine/plugin-sdk";
import { buildCockpit, serverTimeZone, startOfDay, SECTION_LIMIT, type CockpitInput } from "../src/cockpit.js";
import type { TaskView } from "../src/views.js";
import { roleSetup } from "./roles-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const NOW = new Date("2026-12-11T12:00:00Z");
const view = (over: Partial<Task> & Partial<TaskView> = {}): TaskView => ({
  id: "t1",
  projectId: "p1",
  title: "T",
  body: "",
  source: { kind: "chat" },
  status: "queued",
  priority: 1,
  dependsOn: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-11T10:00:00Z",
  blockedBy: [],
  externalBlockers: [],
  ignoredLog: [],
  archived: false,
  ...over,
});
const input = (tasks: TaskView[], over: Partial<CockpitInput> = {}): CockpitInput => ({
  now: NOW,
  timeZone: "UTC",
  tasks,
  runs: new Map(),
  openQuestions: new Map(),
  usage: [],
  workers: [],
  ...over,
});

describe("buildCockpit", () => {
  it("gruppiert „Braucht dich“ nach Art, Freigaben zuerst, dann Rückfragen, PRs, aufgegebene", () => {
    const pr = { number: 7, url: "https://x/7" };
    const c = buildCockpit(
      input(
        [
          view({ id: "a", status: "failed" }),
          view({ id: "b", status: "in-review", pullRequest: pr, autoMerge: { code: "ci", text: "CI läuft" } }),
          view({ id: "c", status: "waiting-for-info" }),
          view({ id: "d", status: "awaiting-approval" }),
          view({ id: "e", status: "in-review" }), // ohne PR: nicht bereit
        ],
        { openQuestions: new Map([["c", 2]]) },
      ),
    );
    expect(c.needsYou.items.map((i) => [i.taskId, i.kind])).toEqual([["d", "approval"], ["c", "question"], ["b", "merge"], ["a", "abandoned"]]);
    expect(c.needsYou.items[1]?.openQuestions).toBe(2);
    expect(c.needsYou.items[2]).toMatchObject({ pullRequest: pr, autoMerge: { code: "ci" } });
    expect(c.needsYou.total).toBe(4);
  });

  it("läuft: Stufe, Agent und Start aus dem laufenden Lauf", () => {
    const runs: Run[] = [
      { id: "r1", taskId: "a", phase: "plan", agent: "x", status: "succeeded", startedAt: "2026-12-11T08:00:00Z" },
      { id: "r2", taskId: "a", phase: "build", agent: "claude", status: "running", startedAt: "2026-12-11T11:00:00Z" },
    ];
    const c = buildCockpit(input([view({ id: "a", status: "running" })], { runs: new Map([["a", runs]]) }));
    expect(c.running.items).toEqual([expect.objectContaining({ taskId: "a", stage: "build", agent: "claude", startedAt: "2026-12-11T11:00:00Z" })]);
  });

  it("läuft: Modelle aus runModels; ohne Angabe fehlt das Feld", () => {
    const runs: Run[] = [{ id: "r2", taskId: "a", phase: "build", agent: "claude", status: "running", startedAt: "2026-12-11T11:00:00Z" }];
    const withModels = buildCockpit(input([view({ id: "a", status: "running" })], { runs: new Map([["a", runs]]), runModels: new Map([["r2", ["claude-sonnet-5-5"]]]) }));
    expect(withModels.running.items[0]?.models).toEqual(["claude-sonnet-5-5"]);
    const without = buildCockpit(input([view({ id: "a", status: "running" })], { runs: new Map([["a", runs]]) }));
    expect(without.running.items[0]).not.toHaveProperty("models");
  });

  it("als Nächstes: Priorität, dann Alter; mit Grund", () => {
    const reason = { code: "no-worker" } as never;
    const c = buildCockpit(
      input([
        view({ id: "low", priority: 3 }),
        view({ id: "young", priority: 1, createdAt: "2026-12-05T00:00:00Z", waitReason: reason }),
        view({ id: "old", priority: 1 }),
        view({ id: "hi", priority: 0, status: "planning" }),
      ]),
    );
    expect(c.next.items.map((i) => i.taskId)).toEqual(["hi", "old", "young", "low"]);
    expect(c.next.items[2]?.waitReason).toBe(reason);
  });

  it("zuletzt gemergt: 24-h-Grenze", () => {
    const c = buildCockpit(
      input([
        view({ id: "in", status: "done", updatedAt: "2026-12-10T12:00:01Z" }),
        view({ id: "edge", status: "done", updatedAt: "2026-12-10T12:00:00Z" }),
        view({ id: "out", status: "done", updatedAt: "2026-12-10T11:59:59Z" }),
        view({ id: "new", status: "done", updatedAt: "2026-12-11T11:00:00Z" }),
      ]),
    );
    expect(c.recentlyMerged.items.map((i) => i.taskId)).toEqual(["new", "in", "edge"]);
  });

  it("Kennzahlen heute: Tagesgrenze in der Zeitzone", () => {
    // 11.12. 12:00 UTC = 13:00 in Berlin; „heute“ beginnt dort um 23:00 UTC des Vortags
    const tasks = [
      view({ id: "m1", status: "done", updatedAt: "2026-12-10T23:30:00Z" }),
      view({ id: "m2", status: "done", updatedAt: "2026-12-10T22:30:00Z" }),
      view({ id: "f1", status: "failed", updatedAt: "2026-12-11T09:00:00Z" }),
      view({ id: "f2", status: "failed", updatedAt: "2026-12-10T09:00:00Z" }),
    ];
    const berlin = buildCockpit(input(tasks, { timeZone: "Europe/Berlin" }));
    expect(berlin.todaySince).toBe("2026-12-10T23:00:00.000Z");
    expect(berlin.today).toMatchObject({ merged: 1, failed: 1 });
    const utc = buildCockpit(input(tasks));
    expect(utc.todaySince).toBe("2026-12-11T00:00:00.000Z");
    expect(utc.today).toMatchObject({ merged: 0, failed: 1 });
  });

  it("startOfDay: Sommerzeit-Wechsel", () => {
    // 2026-10-25: Berlin wechselt um 03:00 auf 02:00 (UTC+2 → UTC+1); Mitternacht liegt noch in UTC+2
    expect(new Date(startOfDay(new Date("2026-10-25T20:00:00Z"), "Europe/Berlin")).toISOString()).toBe("2026-10-24T22:00:00.000Z");
    expect(new Date(startOfDay(new Date("2026-10-26T20:00:00Z"), "Europe/Berlin")).toISOString()).toBe("2026-10-25T23:00:00.000Z");
  });

  it("API-Preis: nur heute, Läufe ohne Preis zählen nicht als 0, Summe unvollständig", () => {
    const u = (at: string, costUsd?: number, tokens?: number) => ({ at, stage: "build" as const, ...(costUsd === undefined ? {} : { costUsd }), ...(tokens === undefined ? {} : { tokens }) });
    const c = buildCockpit(input([], { usage: [u("2026-12-11T01:00:00Z", 1.5, 10), u("2026-12-11T02:00:00Z", 0.25, 10), u("2026-12-10T23:00:00Z", 9, 10)] }));
    expect(c.today.apiCost).toEqual({ costUsd: 1.75, runs: 2, incomplete: false });
    const partial = buildCockpit(input([], { usage: [u("2026-12-11T01:00:00Z", 1, 10), u("2026-12-11T02:00:00Z", undefined, 500)] }));
    expect(partial.today.apiCost).toEqual({ costUsd: 1, runs: 2, incomplete: true });
  });

  it("Systemaufgaben und archivierte Aufgaben fehlen", () => {
    const c = buildCockpit(input([view({ id: "s", status: "awaiting-approval", createdBy: "system:learning" }), view({ id: "z", status: "failed", archived: true }), view({ id: "ok", status: "awaiting-approval" })]));
    expect(c.needsYou.items.map((i) => i.taskId)).toEqual(["ok"]);
  });

  it("Worker: nur erreichbare zählen Plätze, belegt aus den übergebenen Jobs", () => {
    const c = buildCockpit(
      input([], {
        workers: [
          { workerId: "a", reachable: true, capacity: 2, jobs: [{ taskId: "x" }] },
          { workerId: "b", reachable: false, capacity: 4, jobs: [] },
        ],
      }),
    );
    expect(c.workers).toEqual({ slots: 2, busy: 1, reachable: 1, total: 2 });
  });

  it("je Bereich höchstens SECTION_LIMIT Einträge, total nennt alle", () => {
    const many = Array.from({ length: SECTION_LIMIT + 5 }, (_, i) => view({ id: `t${i}` }));
    const c = buildCockpit(input(many));
    expect(c.next.items).toHaveLength(SECTION_LIMIT);
    expect(c.next.total).toBe(SECTION_LIMIT + 5);
  });

  it("leere Eingabe: leere Bereiche", () => {
    const c = buildCockpit(input([]));
    expect([c.needsYou.total, c.running.total, c.next.total, c.recentlyMerged.total]).toEqual([0, 0, 0, 0]);
  });
});

describe("serverTimeZone", () => {
  it("TZ gültig, sonst Europe/Berlin", () => {
    expect(serverTimeZone("America/New_York")).toBe("America/New_York");
    expect(serverTimeZone("Kein/Ort")).toBe("Europe/Berlin");
    expect(serverTimeZone(undefined)).toBe("Europe/Berlin");
  });
});

describe("GET /api/cockpit", () => {
  type C = { next: { items: { taskId: string }[] }; workers: { slots: number } };
  it("Plätze: UI-Wert vor Grundwert, mehrere Worker summiert", async () => {
    const r = await roleSetup();
    const eff = (n: number) => ({ "worker.concurrency": { value: n, source: "default" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } });
    await r.h.worker("/settings", { workerId: "w1", jobs: [], effective: eff(1) });
    await r.h.worker("/settings", { workerId: "w2", jobs: [], effective: eff(2) });
    expect((await r.as.admin("PATCH", "/api/workers/w1/settings", { "worker.concurrency": 3 })).status).toBe(200);
    const c = await r.as.admin<C>("GET", "/api/cockpit");
    expect(c.json.workers.slots).toBe(5);
  });

  it("Sichtbarkeit nach Rolle (0038) und Projektfilter", async () => {
    const r = await roleSetup();
    const a = await r.h.project({ name: "A" });
    const b = await r.h.project({ name: "B" });
    const ta = await r.h.task(a.id, { title: "in A" });
    const tb = await r.h.task(b.id, { title: "in B" });
    expect((await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.member}`, { role: "none" })).status).toBe(200);
    const ids = (c: C): string[] => c.next.items.map((i) => i.taskId);
    const member = await r.as.member<C>("GET", "/api/cockpit");
    expect(member.status).toBe(200);
    expect(ids(member.json)).toEqual([tb.id]);
    // Projektfilter ohne Zugang: 404 wie bei den anderen Endpunkten
    expect((await r.as.member("GET", `/api/cockpit?projectId=${a.id}`)).status).toBe(404);
    expect(ids((await r.as.member<C>("GET", `/api/cockpit?projectId=${b.id}`)).json)).toEqual([tb.id]);
    const admin = await r.as.admin<C>("GET", "/api/cockpit");
    expect(ids(admin.json).sort()).toEqual([ta.id, tb.id].sort());
    expect(ids((await r.as.admin<C>("GET", `/api/cockpit?projectId=${a.id}`)).json)).toEqual([ta.id]);
  });
});

describe("Cockpit: Prüfaufgaben", () => {
  it("done-Aufgabe aus checkOnly zählt weder als „zuletzt gemergt“ noch als „heute gemergt“", () => {
    const c = buildCockpit({
      ...input([view({ id: "pr", status: "done", updatedAt: "2026-12-11T11:00:00Z" }), view({ id: "check", status: "done", updatedAt: "2026-12-11T11:00:00Z" })]),
      checkOnly: new Set(["check"]),
    });
    expect(c.recentlyMerged.items.map((i) => i.taskId)).toEqual(["pr"]);
    expect(c.today.merged).toBe(1);
  });
});
