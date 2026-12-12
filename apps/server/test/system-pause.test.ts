import { describe, expect, it, vi } from "vitest";
import { UI_ACTIONS, uiActions } from "../src/roles.js";
import { setup, tempDir } from "./helpers.js";
import { roleSetup } from "./roles-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

interface PauseView {
  paused: boolean;
  at?: string;
  by?: string;
  reason?: string;
}

describe("Globale Pause", () => {
  it("ohne Pause wird vergeben; GET meldet nicht pausiert", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    expect((await h.api<PauseView>("GET", "/api/system/pause")).json).toEqual({ paused: false });
    expect((await h.claim())?.task.id).toBe(t.id);
  });

  it("pausiert bekommt kein Projekt einen Job; nach dem Fortsetzen startet der wartende Job", async () => {
    const h = await setup();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    await h.task(a.id, { title: "a1" });
    await h.task(b.id, { title: "b1" });
    const r = await h.api<PauseView>("POST", "/api/system/pause", {});
    expect(r.status).toBe(200);
    expect(r.json.paused).toBe(true);
    expect(await h.claim()).toBeUndefined();
    expect(await h.claim()).toBeUndefined();

    expect((await h.api<PauseView>("POST", "/api/system/resume")).json).toEqual({ paused: false });
    expect(await h.claim()).toBeDefined();
  });

  it("bereits eingestellter, fälliger Job wird ohne Versuch zurückgestellt und danach vergeben (auch Review-Arten greifen über denselben Weg)", async () => {
    const h = await setup({ config: { resumeDelayMs: 30 } });
    const p = await h.project();
    const t = await h.task(p.id, { title: "wartet" });
    const first = await h.claim();
    expect(first?.task.id).toBe(t.id);
    await h.worker(`/jobs/${first?.job.id}/fail`, { lockToken: first?.job.lockToken, error: "kaputt" });
    await h.api("POST", "/api/system/pause", {});
    await new Promise((r) => setTimeout(r, 300));
    expect(await h.claim()).toBeUndefined();
    expect((await h.getRun(first?.run.id as string)).status).not.toBe("cancelled");
    expect((await h.getTask(t.id)).status).toBe("planning");

    await h.api("POST", "/api/system/resume");
    await new Promise((r) => setTimeout(r, 100));
    const again = await h.claim();
    expect(again?.task.id).toBe(t.id);
    expect(again?.job.attempts).toBeLessThanOrEqual(2);
  });

  it("ein laufender Job läuft zu Ende: Heartbeat und Abschluss klappen", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    await h.api("POST", "/api/system/pause", {});
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken })).status).toBe(200);
    const done = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "Plan" } } });
    expect(done.status).toBe(200);
    expect((await h.getRun(claim?.run.id as string)).status).toBe("succeeded");
    expect(await h.claim()).toBeUndefined();
    await h.api("POST", "/api/system/resume");
    expect((await h.claim())?.task.id).toBe(t.id);
  });

  it("Pause ist idempotent und merkt Wer/Wann der ersten Pause; Fortsetzen ist idempotent", async () => {
    let now = new Date("2026-12-12T10:00:00.000Z");
    const h = await setup({ now: () => now });
    const first = await h.api<PauseView>("POST", "/api/system/pause", { reason: "Wartung" });
    expect(first.json).toMatchObject({ paused: true, at: "2026-12-12T10:00:00.000Z", reason: "Wartung" });
    expect(typeof first.json.by).toBe("string");
    now = new Date("2026-12-12T11:00:00.000Z");
    const second = await h.api<PauseView>("POST", "/api/system/pause", { reason: "anders" });
    expect(second.json).toEqual(first.json);
    expect((await h.api<PauseView>("GET", "/api/system/pause")).json).toEqual(first.json);
    await h.api("POST", "/api/system/resume");
    expect((await h.api<PauseView>("POST", "/api/system/resume")).json).toEqual({ paused: false });
  });

  it("Pause und Fortsetzen erzeugen genau ein Ereignis an die UI (Wiederholung nicht)", async () => {
    const h = await setup();
    const seen: string[] = [];
    h.quine.hub.add({ send: (m) => seen.push(m) });
    await h.api("POST", "/api/system/pause", {});
    await h.api("POST", "/api/system/pause", {});
    await h.api("POST", "/api/system/resume");
    await h.api("POST", "/api/system/resume");
    expect(seen.map((m) => JSON.parse(m))).toEqual([
      { type: "system.pause", paused: true },
      { type: "system.pause", paused: false },
    ]);
  });

  it("die Pause überlebt einen Neustart (Datei)", async () => {
    const dataDir = tempDir();
    const h1 = await setup({ config: { dataDir } });
    const r = await h1.api<PauseView>("POST", "/api/system/pause", {});
    const h2 = await setup({ config: { dataDir } });
    expect((await h2.api<PauseView>("GET", "/api/system/pause")).json).toEqual(r.json);
    const p = await h2.project();
    await h2.task(p.id);
    expect(await h2.claim()).toBeUndefined();
  });

  it("Wartegrund: wartende Aufgabe nennt „System pausiert“", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    await h.api("POST", "/api/system/pause", {});
    const view = (await h.api<{ waitReason?: { code: string } }>("GET", `/api/tasks/${t.id}`)).json;
    expect(view.waitReason?.code).toBe("paused-system");
  });
});

describe("Globale Pause: Rollen", () => {
  it("nur Admin pausiert und setzt fort; jede Rolle liest den Stand (Banner)", async () => {
    const r = await roleSetup();
    for (const role of ["maintainer", "member", "viewer"] as const) {
      expect((await r.as[role]("POST", "/api/system/pause", {})).status, role).toBe(403);
      expect((await r.as[role]("POST", "/api/system/resume")).status, role).toBe(403);
    }
    expect((await r.as.admin("POST", "/api/system/pause", {})).status).toBe(200);
    for (const role of ["admin", "maintainer", "member", "viewer"] as const) {
      const got = await r.as[role]<PauseView>("GET", "/api/system/pause");
      expect(got.status, role).toBe(200);
      expect(got.json.paused).toBe(true);
    }
    expect((await r.as.viewer("POST", "/api/system/resume")).status).toBe(403);
    expect((await r.as.admin("POST", "/api/system/resume")).status).toBe(200);
  });

  it("neue Routen gehören zur UI-Aktion pauseSystem (nur admin)", () => {
    expect(UI_ACTIONS.pauseSystem).toEqual(["POST /api/system/pause", "POST /api/system/resume"]);
    expect(uiActions("admin").actions.pauseSystem).toBe(true);
    expect(uiActions("maintainer").actions.pauseSystem).toBe(false);
    expect(uiActions("viewer").required.pauseSystem).toBe("admin");
  });

  it("das Ereignis geht auch an Clients mit Sichtfilter (jede Rolle)", async () => {
    const r = await roleSetup();
    const seen: string[] = [];
    r.h.quine.hub.add({ send: (m) => seen.push(m), canSee: async () => false });
    await r.as.admin("POST", "/api/system/pause", {});
    await new Promise((res) => setTimeout(res, 20));
    expect(seen).toHaveLength(1);
  });
});
