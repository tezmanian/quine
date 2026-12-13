import { describe, expect, it } from "vitest";
import type { FactoryEvent, Project, Task } from "@quine/plugin-sdk";
import { silentLogger } from "../src/log.js";
import { NotificationStore, type NotificationTarget } from "../src/notification-store.js";
import { eventOf, NotificationService, selectTargets } from "../src/notifications.js";
import { THROTTLE_MS } from "../src/notification-throttle.js";
import { SecretsVault } from "../src/secrets-vault.js";
import { tempDir } from "./helpers.js";

const SECRET_URL = "https://hooks.example.org/services/SEHR-GEHEIM-98765";
const status = (taskId: string, st: string, via: string, reason?: string): FactoryEvent => ({ type: "task.status", taskId, status: st, via, ...(reason === undefined ? {} : { reason }) }) as FactoryEvent;
const target = (over: Partial<NotificationTarget> = {}): NotificationTarget => ({ id: "t", name: "T", kind: "webhook", url: "secret:u", events: [], enabled: true, internal: false, ...over });

describe("Auswahl: Ereignis → Benachrichtigungsereignis", () => {
  it("bildet die Statuswechsel ab", () => {
    expect(eventOf(status("a", "awaiting-approval", "plan-ready"))?.event).toBe("plan-awaiting");
    expect(eventOf(status("a", "waiting-for-info", "need-info"))?.event).toBe("question-open");
    expect(eventOf(status("a", "failed", "run-failed", "Test rot"))).toEqual({ event: "run-failed", detail: "Test rot" });
    expect(eventOf(status("a", "failed", "step-failed"))?.event).toBe("run-failed");
    expect(eventOf(status("a", "done", "merged"))?.event).toBe("merged");
    expect(eventOf(status("a", "queued", "run-paused"))?.event).toBe("limit-reached");
    expect(eventOf(status("a", "running", "run-started"))).toBeUndefined();
    expect(eventOf(status("a", "in-review", "run-succeeded"))).toBeUndefined();
    expect(eventOf({ type: "server.error", message: "x", at: "2026-12-12T00:00:00Z" })).toBeUndefined();
  });

  it("nur aktive Ziele mit gewähltem Ereignis", () => {
    const targets = [target({ id: "a", events: ["merged"] }), target({ id: "b", events: ["merged"], enabled: false }), target({ id: "c", events: ["run-failed"] }), target({ id: "d", events: [] })];
    expect(selectTargets(targets, "merged").map((t) => t.id)).toEqual(["a"]);
    expect(selectTargets(targets, "pr-ready")).toEqual([]);
  });
});

async function harness(opts: { now?: () => Date } = {}) {
  const dataDir = tempDir();
  const vault = new SecretsVault({ dataDir, key: "cd".repeat(32), log: silentLogger });
  const store = new NotificationStore({ dataDir, vault, quineHosts: [], log: silentLogger });
  for (const scope of ["p1", "p2"]) await vault.set(scope, "u", SECRET_URL, "t");
  const sent: { url: string; body: any }[] = [];
  const errors: string[] = [];
  let clock = Date.parse("2026-12-12T10:00:00Z");
  const now = opts.now ?? (() => new Date(clock));
  const tasks = new Map<string, Task>();
  const projects: Project[] = [
    { id: "p1", name: "Eins", repoUrl: "r", scmPlugin: "s", automation: "semi-auto", intakeLabel: "factory", maxParallelRuns: 2 },
    { id: "p2", name: "Zwei", repoUrl: "r", scmPlugin: "s", automation: "semi-auto", intakeLabel: "factory", maxParallelRuns: 2 },
  ];
  const addTask = (id: string, projectId: string, title = `Aufgabe ${id}`): void => {
    tasks.set(id, { id, projectId, title, body: "GEHEIMER BODY", source: { kind: "chat" }, status: "new", priority: 0, dependsOn: [], createdAt: "x", updatedAt: "x" });
  };
  let workers = [{ workerId: "w1", reachable: true }];
  const service = new NotificationService({
    store,
    vault,
    getTask: async (id) => tasks.get(id),
    getProject: async (id) => projects.find((p) => p.id === id),
    listProjects: async () => projects,
    workers: () => workers,
    allowedWorkers: (id) => (id === "p2" ? ["w2"] : []),
    webPublicUrl: "https://quine.example.org",
    secrets: () => ["server-token-4711"],
    quineHosts: [],
    smtp: undefined,
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch,
    retryDelayMs: 0,
    now,
    log: silentLogger,
    reportError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
  });
  return { store, vault, service, sent, errors, addTask, advance: (ms: number) => void (clock += ms), setWorkers: (w: typeof workers) => void (workers = w) };
}

describe("Auswahl im Dienst", () => {
  it("sendet nur an Ziele des Projekts mit gewähltem Ereignis (Projekt-Isolation)", async () => {
    const h = await harness();
    await h.store.put("p1", target({ id: "a", events: ["plan-awaiting", "run-failed"] }));
    await h.store.put("p1", target({ id: "off", events: ["plan-awaiting"], enabled: false }));
    await h.store.put("p2", target({ id: "b", events: ["plan-awaiting"] }));
    h.addTask("t1", "p1");
    await h.service.handle(status("t1", "awaiting-approval", "plan-ready"));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe(SECRET_URL);
    expect(h.sent[0]?.body).toMatchObject({ event: "plan-awaiting", project: "p1", taskId: "t1" });
    await h.service.handle(status("t1", "merged-nicht", "run-started"));
    await h.service.handle(status("t1", "done", "merged"));
    expect(h.sent).toHaveLength(1);
  });

  it("jedes Ereignis erreicht sein Ziel; Systemaufgaben und unbekannte Aufgaben nicht", async () => {
    const h = await harness();
    await h.store.put("p1", target({ events: ["plan-awaiting", "question-open", "run-failed", "merged", "limit-reached"] }));
    h.addTask("t1", "p1");
    for (const [st, via] of [["awaiting-approval", "plan-ready"], ["waiting-for-info", "need-info"], ["failed", "run-failed"], ["done", "merged"], ["queued", "run-paused"]] as const) await h.service.handle(status("t1", st, via));
    expect(h.sent.map((s) => s.body.event)).toEqual(["plan-awaiting", "question-open", "run-failed", "merged", "limit-reached"]);
    await h.service.handle(status("gibt-es-nicht", "failed", "run-failed"));
    expect(h.sent).toHaveLength(5);
  });

  it("Nachricht enthält weder Aufgabentext noch Geheimnisse; Fehlertext geschwärzt und gekürzt", async () => {
    const h = await harness();
    await h.store.put("p1", target({ events: ["run-failed"] }));
    h.addTask("t1", "p1", "Titel mit server-token-4711");
    await h.service.handle(status("t1", "failed", "run-failed", `Bearer abcdefgh123456 ${SECRET_URL} ${"x".repeat(500)}`));
    const json = JSON.stringify(h.sent[0]?.body);
    expect(json).not.toMatch(/GEHEIMER BODY|server-token-4711|abcdefgh123456|SEHR-GEHEIM/);
    expect(h.sent[0]?.body.message.length).toBeLessThan(450);
  });

  it("Drosselung im Dienst: zweite Nachricht in 10 min unterdrückt, danach „+N weitere“", async () => {
    const h = await harness();
    await h.store.put("p1", target({ events: ["run-failed"] }));
    h.addTask("t1", "p1");
    h.addTask("t2", "p1");
    await h.service.handle(status("t1", "failed", "run-failed"));
    await h.service.handle(status("t1", "failed", "run-failed"));
    await h.service.handle(status("t1", "failed", "run-failed"));
    await h.service.handle(status("t2", "failed", "run-failed"));
    expect(h.sent).toHaveLength(2);
    h.advance(THROTTLE_MS);
    await h.service.handle(status("t1", "failed", "run-failed"));
    expect(h.sent).toHaveLength(3);
    expect(h.sent[2]?.body.message).toContain("+2 weitere");
  });

  it("Ruhezeit: gesammelt, danach eine Zusammenfassung; „braucht dich“ nur mit Ausnahme sofort", async () => {
    const h = await harness();
    const quiet = { from: "22:00", to: "07:00", tz: "UTC" };
    await h.store.put("p1", target({ id: "q", events: ["run-failed", "plan-awaiting", "merged"], quiet: { ...quiet, urgent: false } }));
    await h.store.put("p1", target({ id: "u", events: ["plan-awaiting", "merged"], quiet: { ...quiet, urgent: true } }));
    h.addTask("t1", "p1");
    h.addTask("t2", "p1");
    h.advance(13 * 3_600_000); // 23:00 UTC
    await h.service.handle(status("t1", "failed", "run-failed"));
    await h.service.handle(status("t2", "failed", "run-failed"));
    await h.service.handle(status("t1", "awaiting-approval", "plan-ready"));
    await h.service.handle(status("t1", "done", "merged"));
    // sofort nur: „braucht dich“ beim Ziel mit Ausnahme
    expect(h.sent.map((s) => s.body.event)).toEqual(["plan-awaiting"]);
    await h.service.tick();
    expect(h.sent).toHaveLength(1);
    h.advance(9 * 3_600_000); // 08:00 UTC
    await h.service.tick();
    expect(h.sent).toHaveLength(3);
    const digest = h.sent.slice(1).map((s) => s.body.message).sort();
    expect(digest).toEqual(["Gemergt: 1", "Lauf fehlgeschlagen: 2; Plan wartet auf Freigabe: 1; Gemergt: 1"].sort());
    await h.service.tick();
    expect(h.sent).toHaveLength(3);
  });

  it("Worker offline: einmal beim Übergang, nur für Projekte, die den Worker nutzen", async () => {
    const h = await harness();
    await h.store.put("p1", target({ events: ["worker-offline"] }));
    await h.store.put("p2", target({ events: ["worker-offline"] }));
    await h.service.tick();
    h.setWorkers([{ workerId: "w1", reachable: false }]);
    await h.service.tick();
    await h.service.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.body).toMatchObject({ event: "worker-offline", project: "p1" });
    h.setWorkers([{ workerId: "w1", reachable: true }]);
    await h.service.tick();
    expect(h.sent).toHaveLength(1);
  });

  it("bereit zum Merge: je Aufgabe und Kopf einmal", async () => {
    const h = await harness();
    await h.store.put("p1", target({ events: ["pr-ready"] }));
    h.addTask("t1", "p1");
    const task = { id: "t1", projectId: "p1", title: "Aufgabe t1" } as Task;
    await h.service.readyToMerge(task, { id: "p1", name: "Eins" }, "abc");
    await h.service.readyToMerge(task, { id: "p1", name: "Eins" }, "abc");
    expect(h.sent).toHaveLength(1);
    h.advance(THROTTLE_MS);
    await h.service.readyToMerge(task, { id: "p1", name: "Eins" }, "def");
    expect(h.sent).toHaveLength(2);
  });

  it("Fehler beim Senden: Meldung ohne Werte, höchstens einmal je Ziel; fehlendes Geheimnis ist ein Code", async () => {
    const h = await harness();
    await h.store.put("p1", target({ id: "x", events: ["run-failed"] }));
    await h.vault.delete("p1", "u");
    h.addTask("t1", "p1");
    h.addTask("t2", "p1");
    await h.service.handle(status("t1", "failed", "run-failed"));
    await h.service.handle(status("t2", "failed", "run-failed"));
    expect(h.sent).toHaveLength(0);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toContain("secrets");
    expect(h.errors[0]).not.toContain("hooks.example.org");
  });

  it("Testnachricht: ohne Drosselung, auch bei ausgeschaltetem Ziel", async () => {
    const h = await harness();
    const t = target({ events: ["merged"], enabled: false });
    expect(await h.service.test("p1", t)).toEqual({ ok: true, code: "ok" });
    expect(await h.service.test("p1", t)).toEqual({ ok: true, code: "ok" });
    expect(h.sent[0]?.body.title).toMatch(/^Test/);
  });
});
