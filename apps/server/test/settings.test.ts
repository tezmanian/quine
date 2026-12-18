import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setup, tempDir, TOKEN } from "./helpers.js";
import { ROUTE_ACCESS } from "../src/roles.js";
import { REGISTRY, SettingsService, type SettingsView, type WorkerSettingsReply } from "../src/settings.js";

type ErrorReply = { error: { code: string; message: string; details?: unknown } };

const report = (over: Record<string, unknown> = {}) => ({
  workerId: "w1",
  effective: {
    "worker.concurrency": { value: 3, source: "env" },
    "agent.timeoutMs": { value: 7_200_000, source: "default" },
    "agent.maxTimeoutMs": 14_400_000,
  },
  ...over,
});

describe("GET/PATCH /api/settings", () => {
  it("ohne Datei: nichts gesetzt, Standardwerte angezeigt", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.status).toBe(200);
    expect(r.json.global["worker.concurrency"]).toBeUndefined(); // je Worker, nicht global
    expect(r.json.workerConcurrency).toEqual({ ui: {}, default: 1, min: 1, max: 8 });
    expect(r.json.global["agent.timeoutMs"]).toEqual({ ui: null, default: 7_200_000 });
    expect(r.json.global["snapshot.intervalMs"]).toEqual({ ui: null, default: 600_000 });
    expect(r.json.projects).toEqual({});
    expect(r.json.workers).toEqual([]);
    expect(existsSync(join(h.dataDir, "settings.json"))).toBe(false);
  });

  it("setzt Werte, schreibt die Datei und setzt mit null zurück", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("PATCH", "/api/settings", { "snapshot.intervalMs": 4_000, "agent.timeoutMs": 3_600_000 });
    expect(r.status).toBe(200);
    expect(r.json.global["snapshot.intervalMs"]?.ui).toBe(4_000);
    expect(JSON.parse(readFileSync(join(h.dataDir, "settings.json"), "utf8")).global).toEqual({ "snapshot.intervalMs": 4_000, "agent.timeoutMs": 3_600_000 });

    const reset = await h.api<SettingsView>("PATCH", "/api/settings", { "snapshot.intervalMs": null });
    expect(reset.json.global["snapshot.intervalMs"]?.ui).toBeNull();
    expect(reset.json.global["agent.timeoutMs"]?.ui).toBe(3_600_000); // unberührt
  });

  it.each([
    [{ "worker.concurrency": 2 }, "Unbekannte Einstellung: worker.concurrency"], // nur je Worker (PATCH /api/workers/:id/settings)
    [{ "agent.timeoutMs": 1.5 }, "ganze Zahl"],
    [{ "agent.timeoutMs": "2" }, "muss eine Zahl sein"],
    [{ "agent.timeoutMs": 59_999 }, "mindestens 1 Minute"],
    [{ "snapshot.intervalMs": -1 }, "nicht negativ"],
    [{ "gibtsnicht": 1 }, "Unbekannte Einstellung: gibtsnicht"],
    [{ projects: { x: { "agent.timeoutMs": 1 } } }, "Unbekannte Einstellung: agent.timeoutMs"],
  ])("400 mit deutscher Meldung: %j", async (body, text) => {
    const h = await setup();
    const r = await h.api<ErrorReply>("PATCH", "/api/settings", body);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("invalid_settings");
    expect(JSON.stringify(r.json.error)).toContain(text);
    expect(existsSync(join(h.dataDir, "settings.json"))).toBe(false);
  });

  it("0 bei snapshot.intervalMs ist erlaubt (aus); alles oder nichts bei Fehlern", async () => {
    const h = await setup();
    expect((await h.api("PATCH", "/api/settings", { "snapshot.intervalMs": 0 })).status).toBe(200);
    const bad = await h.api("PATCH", "/api/settings", { "snapshot.intervalMs": 2, "agent.timeoutMs": 1 });
    expect(bad.status).toBe(400);
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.global["snapshot.intervalMs"]?.ui).toBe(0);
  });

  it("Werte je Projekt; unbekanntes Projekt: 404", async () => {
    const h = await setup();
    const p = await h.project();
    const r = await h.api<SettingsView>("PATCH", "/api/settings", { projects: { [p.id]: { "snapshot.intervalMs": 0 } } });
    expect(r.json.projects).toEqual({ [p.id]: { "snapshot.intervalMs": 0 } });
    const none = await h.api<ErrorReply>("PATCH", "/api/settings", { projects: { gibtsnicht: { "snapshot.intervalMs": 5 } } });
    expect(none.status).toBe(404);
    expect(none.json.error.message).toContain("gibtsnicht");
    const back = await h.api<SettingsView>("PATCH", "/api/settings", { projects: { [p.id]: { "snapshot.intervalMs": null } } });
    expect(back.json.projects).toEqual({});
  });

  it("leerer oder kaputter Body: 400", async () => {
    const h = await setup();
    expect((await h.request("PATCH", "/api/settings")).status).toBe(400);
    expect((await h.request("PATCH", "/api/settings", "{kaputt")).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", [1])).status).toBe(400);
  });

  it("schreibt atomar: kein Rest der temporären Datei, gleichzeitige Änderungen überschreiben sich nicht", async () => {
    const h = await setup();
    const results = await Promise.all([
      h.api("PATCH", "/api/settings", { "board.maxCards": 2 }),
      h.api("PATCH", "/api/settings", { "agent.timeoutMs": 120_000 }),
      h.api("PATCH", "/api/settings", { "snapshot.intervalMs": 5 }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(JSON.parse(readFileSync(join(h.dataDir, "settings.json"), "utf8")).global).toEqual({ "board.maxCards": 2, "agent.timeoutMs": 120_000, "snapshot.intervalMs": 5 });
    expect(readdirSync(h.dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("Neustart behält die Werte", async () => {
    const dataDir = tempDir();
    const a = await setup({ config: { dataDir } });
    await a.api("PATCH", "/api/settings", { "board.maxCards": 5 });
    await a.quine.close();
    const b = await setup({ config: { dataDir } });
    expect((await b.api<SettingsView>("GET", "/api/settings")).json.global["board.maxCards"]?.ui).toBe(5);
  });

  it("kaputte settings.json: Standardwerte, Warnung, Datei bleibt bis zum nächsten PATCH", async () => {
    const dataDir = tempDir();
    const file = join(dataDir, "settings.json");
    writeFileSync(file, "{ kaputt");
    const warnings: string[] = [];
    const h = await setup({ config: { dataDir }, logger: { debug() {}, info() {}, error() {}, warn: (m) => void warnings.push(m) } });
    expect(warnings.some((w) => w.includes("settings.json"))).toBe(true);
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.global["board.maxCards"]?.ui).toBeNull();
    expect(readFileSync(file, "utf8")).toBe("{ kaputt");
    expect((await h.api("PATCH", "/api/settings", { "board.maxCards": 2 })).status).toBe(200);
    expect(JSON.parse(readFileSync(file, "utf8")).global).toEqual({ "board.maxCards": 2 });
  });

  it("settings.json mit ungültigem Wert wird ignoriert", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ global: { "board.maxCards": 999 } }));
    const h = await setup({ config: { dataDir } });
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.global["board.maxCards"]?.ui).toBeNull();
  });
});

describe("POST /worker/settings", () => {
  it("nur mit Worker-Token", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report(), null)).status).toBe(401);
    expect((await h.worker("/settings", report(), "falsch")).status).toBe(401);
    expect((await h.worker("/settings", report(), TOKEN)).status).toBe(200);
  });

  it("antwortet mit den UI-Werten (null = nicht gesetzt) und Projektwerten", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", "/api/settings", { "agent.timeoutMs": 600_000, projects: { [p.id]: { "snapshot.intervalMs": 0 } } });
    const r = await h.worker<WorkerSettingsReply>("/settings", report());
    expect(r.json).toEqual({
      values: { "worker.concurrency": null, "agent.timeoutMs": 600_000, "agent.model.planner": null, "agent.effort.planner": null, "agent.model.plan-critic": null, "agent.effort.plan-critic": null, "agent.model.implementer": null, "agent.effort.implementer": null, "agent.model.reviewer": null, "agent.effort.reviewer": null, "snapshot.intervalMs": null, "snapshot.retentionDays": null, "snapshot.retentionDaysFailed": null, "snapshot.cleanup": null, "runs.retentionDays": null, "runs.retentionDaysFailed": null, "runs.maxTotalMb": null, "audit.retentionDays": null, "board.archiveAfterDays": null, "board.maxCards": null, "board.archive.done": null, "board.archive.failed": null, "board.archive.cancelled": null, "board.archive.rejected": null, "chat.teams.inbound": null, "chat.teams.publicUrl": null, "mcp.enabled": null, "mcp.write": null, "pluginConnectionTest.enabled": null, "auth.oidc.issuer": null, "auth.oidc.usernameClaim": null, "auth.oidc.groupsClaim": null, "auth.oidc.groupsScope": null, "scheduler.reserveForPrWork": null, "agentSecrets.enabled": null, "agentSecrets.allowPlainHttpHosts": null, "agents.gemini.enabled": null },
      projects: { [p.id]: { "snapshot.intervalMs": 0 } },
    });
  });

  it("merkt sich die letzte Meldung je Worker; GET /api/settings zeigt sie", async () => {
    const h = await setup();
    await h.worker("/settings", report());
    await h.worker("/settings", report({ workerId: "w2" }));
    await h.worker("/settings", report({ workerId: "w2", effective: { "worker.concurrency": { value: 2, source: "file" }, "agent.timeoutMs": { value: 1, source: "file" } } }));
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.workers.map((w) => w.workerId).sort()).toEqual(["w1", "w2"]);
    const w1 = r.json.workers.find((w) => w.workerId === "w1");
    expect(w1?.effective["worker.concurrency"]).toEqual({ value: 3, source: "env" });
    expect(r.json.workers.find((w) => w.workerId === "w2")?.effective["worker.concurrency"]).toEqual({ value: 2, source: "file" }); // letzte Meldung gilt
    expect(Date.parse(w1?.reportedAt ?? "")).not.toBeNaN();
  });

  it("alte Meldungen fallen nach einer Stunde weg, bis dahin bleiben sie sichtbar", async () => {
    let now = new Date("2026-12-07T10:00:00Z");
    const h = await setup({ now: () => now });
    await h.worker("/settings", report());
    now = new Date("2026-12-07T10:59:00Z");
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.workers).toHaveLength(1);
    now = new Date("2026-12-07T11:01:00Z");
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.workers).toEqual([]);
  });

  it("reachable: bei 4:59 min wahr, bei 5:01 min falsch", async () => {
    let now = new Date("2026-12-07T10:00:00Z");
    const h = await setup({ now: () => now });
    await h.worker("/settings", report());
    now = new Date("2026-12-07T10:04:59Z");
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.workers[0]?.reachable).toBe(true);
    now = new Date("2026-12-07T10:05:01Z");
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.workers[0]?.reachable).toBe(false);
  });

  it("mehrere Worker bleiben getrennt, jüngste zuerst, bei Gleichstand nach Kennung", async () => {
    let now = new Date("2026-12-07T10:00:00Z");
    const h = await setup({ now: () => now });
    await h.worker("/settings", report({ workerId: "b" }));
    await h.worker("/settings", report({ workerId: "a" }));
    now = new Date("2026-12-07T10:01:00Z");
    await h.worker("/settings", report({ workerId: "c" }));
    const ids = (await h.api<SettingsView>("GET", "/api/settings")).json.workers.map((w) => w.workerId);
    expect(ids).toEqual(["c", "a", "b"]);
  });

  it("jobs werden gespeichert und ausgegeben; ohne jobs ist die Liste leer", async () => {
    const h = await setup();
    const job = { jobId: "j1", runId: "r1", taskId: "t1", kind: "build", startedAt: "2026-12-07T10:00:00.000Z" };
    expect((await h.worker("/settings", report({ jobs: [job] }))).status).toBe(200);
    await h.worker("/settings", report({ workerId: "w2" }));
    const workers = (await h.api<SettingsView>("GET", "/api/settings")).json.workers;
    expect(workers.find((w) => w.workerId === "w1")?.jobs).toEqual([job]);
    expect(workers.find((w) => w.workerId === "w2")?.jobs).toEqual([]);
  });

  it("ungültige jobs: 400 (zu viele, unbekannte Felder)", async () => {
    const h = await setup();
    const job = { jobId: "j", runId: "r", taskId: "t", kind: "build", startedAt: "2026-12-07T10:00:00.000Z" };
    expect((await h.worker("/settings", report({ jobs: Array.from({ length: 101 }, () => job) }))).status).toBe(400);
    expect((await h.worker("/settings", report({ jobs: [{ ...job, extra: 1 }] }))).status).toBe(400);
  });

  it("resolve nimmt nur erreichbare Worker (jüngster erreichbarer gilt)", async () => {
    let now = new Date("2026-12-07T10:00:00Z");
    const svc = new SettingsService(tempDir(), { debug() {}, info() {}, warn() {}, error() {} }, async () => true, () => now);
    const def = REGISTRY.find((d) => d.key === "agent.timeoutMs")!;
    const rep = (workerId: string, value: number) => ({ workerId, effective: { "worker.concurrency": { value: 1, source: "env" as const }, "agent.timeoutMs": { value, source: "env" as const } } });
    await svc.report(rep("alt", 70_000));
    now = new Date("2026-12-07T10:03:00Z");
    await svc.report(rep("neu", 80_000));
    expect(svc.resolve(def)).toEqual({ value: 80_000, source: "worker", workerSource: "env" });
    now = new Date("2026-12-07T10:07:00Z"); // "neu" (4:00 min) noch erreichbar
    expect(svc.resolve(def).value).toBe(80_000);
    now = new Date("2026-12-07T10:09:00Z"); // beide nicht mehr erreichbar
    expect(svc.resolve(def)).toEqual({ value: 7_200_000, source: "default" });
  });

  it("ungültige Meldung: 400", async () => {
    const h = await setup();
    expect((await h.worker("/settings", { effective: {} })).status).toBe(400);
    expect((await h.worker("/settings", report({ effective: { "worker.concurrency": { value: 1, source: "ui" }, "agent.timeoutMs": { value: 1, source: "env" } } }))).status).toBe(400);
  });

  it("UI-Token schützt /api/settings, nicht aber die Worker-Route", async () => {
    const h = await setup({ config: { uiToken: "ui-geheim" } });
    expect((await h.request("GET", "/api/settings")).status).toBe(401);
    expect((await h.api("GET", "/api/settings")).status).toBe(200);
    expect((await h.worker("/settings", report())).status).toBe(200);
  });
});

describe("checks.* im Worker-Abruf", () => {
  it("Projektwerte der Prüfungen kommen mit POST /worker/settings beim Worker an", async () => {
    const h = await setup();
    const p = await h.project();
    const set = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "checks.mode": "enforce", "checks.command": "pnpm test", "checks.maxRounds": 2, "checks.timeoutMinutes": 30 });
    expect(set.status).toBe(200);
    const r = await h.worker<WorkerSettingsReply>("/settings", report());
    expect(r.json.projects[p.id]).toEqual({ "checks.mode": "enforce", "checks.command": "pnpm test", "checks.maxRounds": 2, "checks.timeoutMinutes": 30 });
    expect(r.json.values).not.toHaveProperty("checks.mode");
  });
  it("Projektwerte der Vorbereitung kommen mit POST /worker/settings beim Worker an", async () => {
    const h = await setup();
    const p = await h.project();
    const set = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "sandbox.setupCommand": "pnpm install --frozen-lockfile", "sandbox.setupTimeoutMinutes": 15 });
    expect(set.status).toBe(200);
    const r = await h.worker<WorkerSettingsReply>("/settings", report());
    expect(r.json.projects[p.id]).toEqual({ "sandbox.setupCommand": "pnpm install --frozen-lockfile", "sandbox.setupTimeoutMinutes": 15 });
  });
});

describe("Selbsttest des Sandbox-Netzes (sandboxNet)", () => {
  const net = (over: Record<string, unknown> = {}) => ({
    checkedAt: "2026-12-10T10:00:00.000Z",
    ok: false,
    npmAllowed: true,
    hosts: [
      { host: "registry.npmjs.org", ok: false, reason: "not-public" },
      { host: "api.github.com", ok: true },
    ],
    ...over,
  });

  it("wird angenommen und in GET /api/settings je Worker ausgegeben", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report({ sandboxNet: net() }))).status).toBe(200);
    const w = (await h.api<SettingsView>("GET", "/api/settings")).json.workers[0];
    expect(w?.sandboxNet).toEqual(net());
  });

  it("ältere Worker ohne das Feld funktionieren; die Meldung ohne Feld löscht nichts Falsches", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report())).status).toBe(200);
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.workers[0]?.sandboxNet).toBeUndefined();
  });

  it.each([
    [{ hosts: [{ host: "a.example", ok: false, reason: "kaputt" }] }],
    [{ hosts: [{ host: "x".repeat(256), ok: true }] }],
    [{ hosts: Array.from({ length: 101 }, (_, i) => ({ host: `h${i}.example`, ok: true })) }],
    [{ extra: 1 }],
    [{ error: "e".repeat(301) }],
  ])("ungültiges Feld wird mit 400 abgelehnt (%#)", async (over) => {
    const h = await setup();
    expect((await h.worker("/settings", report({ sandboxNet: net(over) }))).status).toBe(400);
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.workers).toEqual([]);
  });

  it("POST /api/workers/net-check merkt die Anforderung; der Worker bekommt selfTestRequestedAt", async () => {
    const h = await setup({ now: () => new Date("2026-12-10T11:00:00Z") });
    expect((await h.worker<WorkerSettingsReply>("/settings", report())).json.selfTestRequestedAt).toBeUndefined();
    const r = await h.api<{ requestedAt: string }>("POST", "/api/workers/net-check", {});
    expect(r.status).toBe(202);
    expect(ROUTE_ACCESS["POST /api/workers/net-check"]).toBe("admin"); // Rollenprüfung je Route: roles.test.ts
    expect(r.json.requestedAt).toBe("2026-12-10T11:00:00.000Z");
    expect((await h.worker<WorkerSettingsReply>("/settings", report())).json.selfTestRequestedAt).toBe("2026-12-10T11:00:00.000Z");
  });
});

describe("Platz und Aufräumen des Workers (disk, sandboxCleanup)", () => {
  const disk = (over: Record<string, unknown> = {}) => ({
    entries: [
      { label: "docker", freeBytes: 5_000, totalBytes: 100_000, freePercent: 5 },
      { label: "data", freeBytes: 50_000, totalBytes: 100_000, freePercent: 50 },
    ],
    accepting: false,
    minFreePercent: 10,
    ...over,
  });
  const cleanup = { removedTotal: 3, failedTotal: 1, lastSweepAt: "2026-12-10T10:00:00.000Z" };

  it("wird angenommen und in GET /api/settings je Worker ausgegeben", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report({ disk: disk(), sandboxCleanup: cleanup }))).status).toBe(200);
    const w = (await h.api<SettingsView>("GET", "/api/settings")).json.workers[0];
    expect(w?.disk).toEqual(disk());
    expect(w?.sandboxCleanup).toEqual(cleanup);
  });

  it("ältere Worker ohne die Felder funktionieren", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report())).status).toBe(200);
    const w = (await h.api<SettingsView>("GET", "/api/settings")).json.workers[0];
    expect(w?.disk).toBeUndefined();
    expect(w?.sandboxCleanup).toBeUndefined();
  });

  it.each([[{ extra: 1 }], [{ accepting: "ja" }], [{ entries: [{ label: "data", freeBytes: -1, totalBytes: 1, freePercent: 0 }] }]])("ungültiges Feld wird mit 400 abgelehnt (%#)", async (over) => {
    const h = await setup();
    expect((await h.worker("/settings", report({ disk: disk(over) }))).status).toBe(400);
  });
});

describe("POST /worker/settings: buildSha", () => {
  it("wird gespeichert (klein geschrieben) und in GET /api/settings je Worker ausgegeben; ohne Feld fehlt es (additiv)", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report({ workerId: "neu", buildSha: "ABCDEF1234" }))).status).toBe(200);
    await h.worker("/settings", report({ workerId: "alt" }));
    const workers = (await h.api<SettingsView>("GET", "/api/settings")).json.workers;
    expect(workers.find((w) => w.workerId === "neu")?.buildSha).toBe("abcdef1234");
    expect(workers.find((w) => w.workerId === "alt")).not.toHaveProperty("buildSha");
  });

  it("ungültiger Wert: 400; unbekannte Felder bleiben verboten (strict)", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report({ buildSha: "nicht-hex" }))).status).toBe(400);
    expect((await h.worker("/settings", report({ buildSha: "abc" }))).status).toBe(400);
    expect((await h.worker("/settings", report({ sonst: 1 } as never))).status).toBe(400);
  });
});
