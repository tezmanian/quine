import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { SettingsService, WORKER_REPORT_TTL_MS, type SettingsView, type WorkerSettingsReply } from "../src/settings.js";
import { asSession, authFakeState, loginAs, setup, tempDir } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type ErrorReply = { error: { code: string; message: string } };
const report = (workerId: string) => ({
  workerId,
  effective: { "worker.concurrency": { value: 3, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } },
});
const file = (dir: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
const capture = (): { log: Logger; infos: string[]; warns: string[] } => {
  const infos: string[] = [];
  const warns: string[] = [];
  return { infos, warns, log: { debug() {}, error() {}, info: (m) => void infos.push(m), warn: (m) => void warns.push(m) } };
};

describe("PATCH /api/workers/:id/settings", () => {
  it("setzt, ändert und setzt zurück; settings.json enthält nur workers.<id>", async () => {
    const h = await setup();
    const set = await h.api<SettingsView>("PATCH", "/api/workers/w1/settings", { "worker.concurrency": 4 });
    expect(set.status).toBe(200);
    expect(set.json.workerConcurrency.ui).toEqual({ w1: 4 });
    expect(file(h.dataDir)).toEqual({ global: {}, projects: {}, workers: { w1: { "worker.concurrency": 4 } } });
    await h.api("PATCH", "/api/workers/w1/settings", { "worker.concurrency": 2 });
    expect(file(h.dataDir).workers).toEqual({ w1: { "worker.concurrency": 2 } });
    const reset = await h.api<SettingsView>("PATCH", "/api/workers/w1/settings", { "worker.concurrency": null });
    expect(reset.json.workerConcurrency.ui).toEqual({});
    expect(file(h.dataDir)).not.toHaveProperty("workers");
  });

  it.each([
    [{ "worker.concurrency": 0 }, "mindestens 1"],
    [{ "worker.concurrency": 9 }, "höchstens 8"],
    [{ "worker.concurrency": 1.5 }, "ganze Zahl"],
    [{ "worker.concurrency": "2" }, "muss eine Zahl sein"],
    [{}, "fehlt"],
    [{ "agent.timeoutMs": 1 }, "Unbekannte Einstellung"],
  ])("400 mit deutscher Meldung: %j", async (body, text) => {
    const h = await setup();
    const r = await h.api<ErrorReply>("PATCH", "/api/workers/w1/settings", body);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("invalid_settings");
    expect(JSON.stringify(r.json.error)).toContain(text);
  });

  it("ungültige Kennung: 400", async () => {
    const h = await setup();
    const r = await h.api<ErrorReply>("PATCH", `/api/workers/${encodeURIComponent("a b")}/settings`, { "worker.concurrency": 2 });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toContain("Kennung");
    expect((await h.api("PATCH", `/api/workers/${"x".repeat(101)}/settings`, { "worker.concurrency": 2 })).status).toBe(400);
  });

  it("gleichzeitige Anfragen verlieren nichts", async () => {
    const h = await setup();
    await Promise.all(["a", "b", "c"].map((id, i) => h.api("PATCH", `/api/workers/${id}/settings`, { "worker.concurrency": i + 1 })));
    expect(file(h.dataDir).workers).toEqual({ a: { "worker.concurrency": 1 }, b: { "worker.concurrency": 2 }, c: { "worker.concurrency": 3 } });
  });

  it("die Antwort auf POST /worker/settings liefert den Wert des meldenden Workers, für andere null", async () => {
    const h = await setup();
    await h.api("PATCH", "/api/workers/w1/settings", { "worker.concurrency": 5 });
    expect((await h.worker<WorkerSettingsReply>("/settings", report("w1"))).json.values["worker.concurrency"]).toBe(5);
    expect((await h.worker<WorkerSettingsReply>("/settings", report("w2"))).json.values["worker.concurrency"]).toBeNull();
    const view = (await h.api<SettingsView>("GET", "/api/settings")).json;
    expect(view.workers.find((w) => w.workerId === "w1")?.concurrencyUi).toBe(5);
    expect(view.workers.find((w) => w.workerId === "w2")?.concurrencyUi).toBeNull();
  });

  it("Rolle admin nötig (saveSettings): viewer und member bekommen 403 und ändern nichts", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob", "carol"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" }, carol: { subject: "3", login: "carol" } });
    const admin = (await loginAs(h, "ada")).json;
    const member = (await loginAs(h, "bob")).json;
    const viewer = (await loginAs(h, "carol")).json;
    await h.quine.storage.auth?.users.update(member.user.id, { role: "member" });
    const body = { "worker.concurrency": 2 };
    expect((await asSession(h, viewer.sessionToken)("PATCH", "/api/workers/w1/settings", body)).status).toBe(403);
    expect((await asSession(h, member.sessionToken)("PATCH", "/api/workers/w1/settings", body)).status).toBe(403);
    expect((await asSession(h, "ungueltig")("PATCH", "/api/workers/w1/settings", body)).status).toBe(401);
    expect((await asSession(h, admin.sessionToken)("PATCH", "/api/workers/w1/settings", body)).status).toBe(200);
    const me = await asSession(h, viewer.sessionToken)<{ actions: Record<string, boolean> }>("GET", "/api/auth/me");
    if (me.status === 200 && me.json.actions) expect(me.json.actions["saveSettings"]).toBe(false);
  });
});

describe("Migration des globalen worker.concurrency", () => {
  const seed = (value: unknown, extra: Record<string, unknown> = {}): string => {
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ global: { "worker.concurrency": value, "board.maxCards": 5 }, projects: {}, ...extra }));
    return dir;
  };

  it("übernimmt den Wert für bekannte Kennungen sofort, für später meldende einmalig; global danach weg; Log-Eintrag", async () => {
    const dir = seed(3, { workers: { alt: {} } });
    const { log, infos } = capture();
    const svc = new SettingsService(dir, log, async () => true);
    const view = await svc.view();
    expect(view.global["worker.concurrency"]).toBeUndefined();
    expect(view.global["board.maxCards"]?.ui).toBe(5); // Datei nicht als ganze verworfen
    expect(view.workerConcurrency.ui).toEqual({ alt: 3 });
    expect(infos.some((m) => m.includes("worker.concurrency=3") && m.includes("für jeden Worker"))).toBe(true);
    expect((file(dir).global as Record<string, unknown>)["worker.concurrency"]).toBeUndefined();

    expect((await svc.report({ workerId: "neu", effective: report("neu").effective as never })).values["worker.concurrency"]).toBe(3);
    await svc.setWorkerConcurrency("neu", { "worker.concurrency": 6 });
    // einmalig: eine spätere Meldung überschreibt den eigenen Wert nicht
    expect((await svc.report({ workerId: "neu", effective: report("neu").effective as never })).values["worker.concurrency"]).toBe(6);
    expect((file(dir).workers as Record<string, unknown>)["neu"]).toEqual({ "worker.concurrency": 6 });
  });

  it("Zurücksetzen während der Vormerkung wird bei der nächsten Meldung nicht rückgängig gemacht", async () => {
    const dir = seed(3);
    const svc = new SettingsService(dir, capture().log, async () => true);
    const rep = (id: string) => svc.report({ workerId: id, effective: report(id).effective as never });
    expect((await rep("gemeldet")).values["worker.concurrency"]).toBe(3);
    await svc.setWorkerConcurrency("gemeldet", { "worker.concurrency": null });
    expect((await rep("gemeldet")).values["worker.concurrency"]).toBeNull();
    expect((await svc.view()).workerConcurrency.ui).not.toHaveProperty("gemeldet");
    expect(file(dir).workers ?? {}).not.toHaveProperty("gemeldet");
    // noch nie gemeldet, Vormerkung offen: Zurücksetzen markiert die Kennung ebenfalls
    await svc.setWorkerConcurrency("nie", { "worker.concurrency": null });
    expect((await rep("nie")).values["worker.concurrency"]).toBeNull();
    expect(file(dir).workers ?? {}).not.toHaveProperty("nie");
    // ein anderer, noch nicht gemeldeter Worker bekommt den Wert weiterhin einmalig
    expect((await rep("anderer")).values["worker.concurrency"]).toBe(3);
  });

  it("zweiter Start ändert nichts (kein neuer Log-Eintrag, Werte bleiben)", async () => {
    const dir = seed(2);
    const first = capture();
    const a = new SettingsService(dir, first.log, async () => true);
    await a.report({ workerId: "w1", effective: report("w1").effective as never });
    const before = file(dir);
    const second = capture();
    const b = new SettingsService(dir, second.log, async () => true);
    expect((await b.view()).workerConcurrency.ui).toEqual({ w1: 2 });
    expect(second.infos).toEqual([]);
    expect(file(dir)).toEqual(before);
  });

  it("Frist: nach WORKER_REPORT_TTL_MS übernimmt kein Worker mehr den alten Wert", async () => {
    const dir = seed(4);
    let now = new Date("2026-12-10T10:00:00Z");
    const svc = new SettingsService(dir, capture().log, async () => true, () => now);
    await svc.load();
    now = new Date(now.getTime() + WORKER_REPORT_TTL_MS + 1000);
    expect((await svc.report({ workerId: "spaet", effective: report("spaet").effective as never })).values["worker.concurrency"]).toBeNull();
    expect(file(dir)).not.toHaveProperty("legacy");
  });

  it("ungültiger alter Wert (99) wird ohne Übernahme verworfen; die Datei bleibt gültig", async () => {
    const dir = seed(99);
    const { log, warns } = capture();
    const svc = new SettingsService(dir, log, async () => true);
    const view = await svc.view();
    expect(view.workerConcurrency.ui).toEqual({});
    expect(view.global["board.maxCards"]?.ui).toBe(5);
    expect(warns.some((w) => w.includes("worker.concurrency"))).toBe(true);
    expect((await svc.report({ workerId: "w", effective: report("w").effective as never })).values["worker.concurrency"]).toBeNull();
    expect((file(dir).global as Record<string, unknown>)["worker.concurrency"]).toBeUndefined();
  });

  it("über den Server: Meldung eines Workers nach dem Start bekommt den Wert", async () => {
    const dataDir = seed(3);
    const h = await setup({ config: { dataDir } });
    const r = await h.worker<WorkerSettingsReply>("/settings", report("w1"));
    expect(r.json.values["worker.concurrency"]).toBe(3);
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.workerConcurrency.ui).toEqual({ w1: 3 });
  });
});

describe("Export und Import", () => {
  it("exportValues enthält die Werte je Worker; importValues übernimmt sie und behandelt den alten Schlüssel als Migration", async () => {
    const svc = new SettingsService(tempDir(), capture().log, async () => true);
    await svc.setWorkerConcurrency("w1", { "worker.concurrency": 2 });
    expect((await svc.exportValues()).workers).toEqual({ w1: { "worker.concurrency": 2 } });

    const target = new SettingsService(tempDir(), capture().log, async () => true);
    const ok = await target.importValues({ global: { "board.maxCards": 3 }, projects: {}, workers: { w1: { "worker.concurrency": 2 }, "a b": { "worker.concurrency": 2 }, w2: { "worker.concurrency": 99 } } });
    expect(ok.dropped.length).toBe(2);
    expect((await target.exportValues()).workers).toEqual({ w1: { "worker.concurrency": 2 } });

    const legacy = await target.importValues({ global: { "worker.concurrency": 4, "board.maxCards": 3 }, projects: {} });
    expect(legacy.dropped).toEqual([]);
    expect((await target.exportValues()).global).toEqual({ "board.maxCards": 3 });
    expect((await target.report({ workerId: "w9", effective: report("w9").effective as never })).values["worker.concurrency"]).toBe(4);

    const bad = await target.importValues({ global: { "worker.concurrency": 99 }, projects: {} });
    expect(bad.dropped).toEqual(["worker.concurrency"]);
  });
});
