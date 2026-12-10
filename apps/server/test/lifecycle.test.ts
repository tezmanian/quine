import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Job, Run } from "@quine/plugin-sdk";
import type { ClaimResult } from "../src/worker-service.js";
import { TOKEN, ofType, pushResult, setup, sleep, tempDir, transitions, type Harness, type SetupOptions } from "./helpers.js";

type ErrorReply = { error: { code: string; message: string; details?: unknown } };

const PLAN = { summary: "Plan" };

/** Zwei Server-Instanzen nacheinander auf derselben Datenbankdatei, wie bei einem Neustart des Prozesses. */
async function twoLives(options: SetupOptions = {}): Promise<{ first: Harness; restart: () => Promise<Harness> }> {
  const dir = tempDir();
  const config = { dataDir: dir, dbPath: join(dir, "quine.db"), ...options.config };
  const first = await setup({ ...options, config });
  return {
    first,
    restart: async () => {
      await first.quine.close();
      return setup({ ...options, config });
    },
  };
}

const auth = { authorization: `Bearer ${TOKEN}` };
const post = (h: Harness, path: string, body: unknown) => h.request("POST", `/worker${path}`, body, auth);
const lockedUntil = async (h: Harness, jobId: string): Promise<string | undefined> => (await h.quine.storage.jobs.get(jobId))?.lockedUntil;

describe("Herzschlag", () => {
  it("POST /worker/jobs/:id/heartbeat verlängert die Sperre und gibt die neue Frist zurück", async () => {
    const h = await setup({ config: { lockMs: 60_000 } });
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const before = claim?.job.lockedUntil as string;
    await sleep(25);
    const r = await h.worker<{ lockedUntil: string; cancel: boolean }>(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken });
    expect(r.status).toBe(200);
    expect(r.json.cancel).toBe(false);
    expect(r.json.lockedUntil > before).toBe(true);
    expect(await lockedUntil(h, claim?.job.id ?? "")).toBe(r.json.lockedUntil);
    expect((await h.quine.storage.jobs.get(claim?.job.id ?? ""))?.lockToken).toBe(claim?.job.lockToken); // Token bleibt
  });

  it("jedes POST /worker/runs/:id/events verlängert die Sperre des Jobs", async () => {
    const h = await setup({ config: { lockMs: 60_000 } });
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const before = claim?.job.lockedUntil as string;
    await sleep(25);
    expect((await h.sendEvents(claim, { type: "message", text: "noch da" })).status).toBe(200);
    const after = (await lockedUntil(h, claim?.job.id ?? "")) as string;
    expect(after > before).toBe(true);
    await sleep(25);
    await h.sendEvents(claim, [{ type: "usage", tokens: 5 }]);
    expect(((await lockedUntil(h, claim?.job.id ?? "")) as string) > after).toBe(true);
  });

  it("abgelaufene Sperre trotz Herzschlag nicht verloren: Events halten den Job, ohne Herzschlag geht er an den Nächsten", async () => {
    const h = await setup({ config: { lockMs: 400 } });
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    await sleep(250);
    await h.sendEvents(claim, { type: "message", text: "lebe" }); // Frist: jetzt + 400
    await sleep(250); // 500 ms nach der Vergabe: die ursprüngliche Frist (400) ist vorbei
    expect(await h.claim()).toBeUndefined(); // nicht neu vergeben
    const done = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: PLAN } });
    expect(done.status).toBe(200); // der Inhaber ist nicht verloren gegangen
    expect((await h.getTask(claim?.task.id ?? "")).status).toBe("awaiting-approval");
  });

  it("dasselbe mit dem Herzschlag-Endpunkt; ohne weiteren Herzschlag läuft die Sperre danach doch ab", async () => {
    const h = await setup({ config: { lockMs: 400 } });
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    await sleep(250);
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken })).status).toBe(200);
    await sleep(250);
    expect(await h.claim()).toBeUndefined();
    await sleep(300); // 800 ms: auch die verlängerte Frist (650) ist vorbei
    const again = await h.claim();
    expect(again?.job.id).toBe(claim?.job.id);
    expect(again?.job.attempts).toBe(2);
    expect(again?.job.lockToken).not.toBe(claim?.job.lockToken);
    // Der alte Inhaber hat nichts mehr zu melden.
    const late = await h.worker<ErrorReply>(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken });
    expect(late.status).toBe(409);
    expect(late.json.error).toMatchObject({ code: "lock_lost", details: { jobId: claim?.job.id } });
  });

  it("Herzschlag mit falschem Token: 409 lock_lost, die Sperre bleibt unverändert", async () => {
    const h = await setup({ config: { lockMs: 60_000 } });
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const r = await h.worker<ErrorReply>(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: "geraten" });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatchObject({ code: "lock_lost", details: { jobId: claim?.job.id } });
    expect(await h.quine.storage.jobs.get(claim?.job.id ?? "")).toEqual(claim?.job);
  });

  it("Herzschlag: unbekannter Job 404, ungültiger Body 400, ohne Token 401, nach Abschluss 409", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    expect((await h.worker("/jobs/gibt-es-nicht/heartbeat", { lockToken: "x" })).status).toBe(404);
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, {})).status).toBe(400);
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: "" })).status).toBe(400);
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: "x", extra: 1 })).status).toBe(400);
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken }, null)).status).toBe(401);
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: PLAN } });
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken })).status).toBe(409);
  });

  it("abgebrochene Aufgabe: Herzschlag und Events melden den Abbruch", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    await h.api("POST", `/api/tasks/${t.id}/cancel`);
    const events = await h.sendEvents<{ accepted: number; cancel: boolean }>(claim, { type: "message", text: "x" });
    expect(events.json).toEqual({ accepted: 0, cancel: true });
    // Der Job wurde mit dem Abbruch geschlossen: auch der Herzschlag erfährt es (409).
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken })).status).toBe(409);
  });

  it("Events mit fremder oder verlorener Sperre: nichts wird verteilt", async () => {
    // Die Sperre muss die beiden claim-Aufrufe überdauern; 40 ms waren auf langsamen CI-Rechnern zu knapp (dann bekam der zweite claim schon wieder „eins“).
    const h = await setup({ config: { lockMs: 1_000, maxAttempts: 5 } });
    const p = await h.project({ maxParallelRuns: 5 });
    await h.task(p.id, { title: "eins" });
    await h.task(p.id, { title: "zwei" });
    const one = await h.claim();
    const two = await h.claim();
    // Job von „zwei“ zu Lauf von „eins“: passt nicht zusammen
    const mismatch = await h.sendEvents<ErrorReply>(one, { type: "message", text: "x" }, { jobId: two?.job.id, lockToken: two?.job.lockToken });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error.code).toBe("job_run_mismatch");
    expect((await h.sendEvents(one, { type: "message", text: "x" }, { jobId: "gibt-es-nicht" })).status).toBe(404);
    expect(ofType(h.events, "run.event")).toEqual([]);

    await sleep(1_100); // beide Sperren sind abgelaufen
    const again = await h.claim(); // „eins“ wird neu vergeben
    expect(again?.job.id).toBe(one?.job.id);
    // Der alte Inhaber von „eins“ ist seine Sperre los: 409, nichts wird verteilt.
    expect((await h.sendEvents(one, { type: "message", text: "zu spät" })).status).toBe(409);
    expect((await h.sendEvents(again, { type: "message", text: "neuer Inhaber" })).status).toBe(200);
    // „zwei“ ist abgelaufen und noch nicht neu vergeben: der Inhaber darf noch senden und verlängert damit.
    expect((await h.sendEvents(two, { type: "message", text: "ich lebe noch" })).status).toBe(200);
    expect(ofType(h.events, "run.event").map((e) => (e.event.type === "message" ? e.event.text : ""))).toEqual(["neuer Inhaber", "ich lebe noch"]);
  });
});

describe("Neustart des Servers (neue Instanz auf derselben Datenbank)", () => {
  it("complete: Plan wird gespeichert, obwohl die neue Instanz den Job nie vergeben hat", async () => {
    const { first, restart } = await twoLives();
    const p = await first.project();
    const t = await first.task(p.id);
    const claim = await first.claim();

    const second = await restart();
    const r = await second.worker<{ planId: string }>(`/jobs/${claim?.job.id}/complete`, {
      lockToken: claim?.job.lockToken,
      result: { plan: PLAN, summary: "fertig" },
    });
    expect(r.status).toBe(200);
    expect((await second.getTask(t.id)).status).toBe("awaiting-approval");
    expect(await second.getRun(claim?.run.id ?? "")).toMatchObject({ status: "succeeded", summary: "fertig" });
    expect(ofType(second.events, "plan.ready")).toHaveLength(1);
    expect(transitions(second.events, t.id)).toEqual(["plan-ready→awaiting-approval"]);
    // zweiter Abschluss: weiter 409
    expect((await second.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: PLAN } })).status).toBe(409);
  });

  it("complete eines Build-Jobs nach dem Neustart: in-review", async () => {
    const { first, restart } = await twoLives();
    const p = await first.project({ automation: "autopilot" });
    const t = await first.task(p.id);
    await first.queued(t.id);
    const claim = await first.claim({ kinds: ["build"] });
    const second = await restart();
    expect((await second.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(t.id) })).status).toBe(200);
    expect((await second.getTask(t.id)).status).toBe("in-review");
  });

  it("falscher Token und unbekannter Job nach dem Neustart: 409 und 404", async () => {
    const { first, restart } = await twoLives();
    const p = await first.project();
    await first.task(p.id);
    const claim = await first.claim();
    const second = await restart();
    expect((await second.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: "geraten", result: { plan: PLAN } })).status).toBe(409);
    expect((await second.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: "geraten", error: "x" })).status).toBe(409);
    expect((await second.worker("/jobs/gibt-es-nicht/complete", { lockToken: "x" })).status).toBe(404);
    expect((await second.getRun(claim?.run.id ?? "")).status).toBe("running");
  });

  it("fail: die Versuche kommen aus dem Job, nicht aus dem Speicher des Servers", async () => {
    const { first, restart } = await twoLives(); // maxAttempts 3
    const p = await first.project();
    const t = await first.task(p.id);
    let claim: ClaimResult | undefined = await first.claim(); // Versuch 1
    await first.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "e1" });
    claim = await first.claim(); // Versuch 2
    expect(claim?.job.attempts).toBe(2);

    const second = await restart();
    const r2 = await second.worker<{ retry: boolean; attempts: number }>(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "e2" });
    expect(r2.json).toMatchObject({ retry: true, attempts: 2 }); // nicht „1“
    claim = await second.claim(); // Versuch 3
    expect(claim?.job.attempts).toBe(3);

    const third = await second.worker<{ retry: boolean; attempts: number }>(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "e3" });
    expect(third.json).toMatchObject({ retry: false, attempts: 3 });
    expect((await second.getTask(t.id)).status).toBe("failed");
    expect(await second.claim()).toBeUndefined();
  });

  it("fail mit retry:false ist endgültig, auch wenn Versuche übrig sind", async () => {
    const { first } = await twoLives(); // maxAttempts 3
    const p = await first.project();
    const t = await first.task(p.id);
    const claim: ClaimResult | undefined = await first.claim();
    const r = await first.worker<{ retry: boolean; attempts: number }>(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "rot", retry: false });
    expect(r.json).toMatchObject({ retry: false, attempts: 1 });
    expect((await first.getTask(t.id)).status).toBe("failed");
    expect(await first.getRun(claim?.run.id ?? "")).toMatchObject({ status: "failed", summary: "rot" });
    expect(await first.claim()).toBeUndefined();
  });

  it("fail im dritten Versuch gleich nach dem Neustart ist endgültig (Versuchszahl aus dem Job)", async () => {
    const { first, restart } = await twoLives({ config: { maxAttempts: 2 } });
    const p = await first.project();
    const t = await first.task(p.id);
    let claim: ClaimResult | undefined = await first.claim();
    await first.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "e1" });
    claim = await first.claim();
    const second = await restart();
    const r = await second.worker<{ retry: boolean }>(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "e2" });
    expect(r.json.retry).toBe(false);
    expect((await second.getTask(t.id)).status).toBe("failed");
    expect(transitions(second.events, t.id)).toEqual(["step-failed→failed"]);
    expect(await second.getRun(claim?.run.id ?? "")).toMatchObject({ status: "failed", summary: "e2" });
  });

  it("Limit-Pause nach dem Neustart: Lauf pausiert, alter Job geschlossen, neuer mit runAfter, Fortsetzung im selben Lauf", async () => {
    const { first, restart } = await twoLives({ config: { lockMs: 60_000 } });
    const p = await first.project({ automation: "autopilot" });
    const t = await first.task(p.id);
    await first.queued(t.id);
    const claim = await first.claim({ kinds: ["build"] });

    const second = await restart();
    // Großzügig: Bis zur Prüfung „noch nicht fällig“ laufen mehrere Anfragen; auf langsamen CI-Rechnern dauert das.
    const resetsAt = new Date(Date.now() + 2_000).toISOString();
    const r = await second.sendEvents(claim, [{ type: "usage", limitHit: true, resetsAt }]);
    expect(r.status).toBe(200);
    expect(await second.getRun(claim?.run.id ?? "")).toMatchObject({ status: "limit-paused" });
    expect((await second.getTask(t.id)).status).toBe("queued");
    expect(transitions(second.events, t.id)).toEqual(["run-paused→queued"]);
    expect((await post(second, `/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken })).status).toBe(409); // alter Job geschlossen
    expect(await second.claim()).toBeUndefined();

    await sleep(Math.max(0, Date.parse(resetsAt) - Date.now()) + 50);
    const resumed = await second.claim({ kinds: ["build"] });
    expect(resumed?.run.id).toBe(claim?.run.id);
    expect(resumed?.job.id).not.toBe(claim?.job.id);
    expect(resumed?.job.attempts).toBe(1);
    expect(resumed?.job.runAfter).toBe(resetsAt);
    expect(resumed?.task.status).toBe("running");
  });

  it("Limit-Pause mit falschem Token nach dem Neustart: 409, der Lauf bleibt unberührt", async () => {
    const { first, restart } = await twoLives({ config: { lockMs: 60_000 } });
    const p = await first.project();
    const t = await first.task(p.id);
    const claim = await first.claim();
    const second = await restart();
    const r = await second.sendEvents(claim, { type: "usage", limitHit: true }, { lockToken: "falsch" });
    expect(r.status).toBe(409);
    expect(await second.getRun(claim?.run.id ?? "")).toMatchObject({ status: "running" });
    expect((await second.getTask(t.id)).status).toBe("planning");
    expect(ofType(second.events, "run.event")).toEqual([]);
  });

  it("Events nach dem Neustart: die Header genügen, sie verlängern die Sperre; ohne Header 400", async () => {
    const { first, restart } = await twoLives({ config: { lockMs: 60_000 } });
    const p = await first.project();
    await first.task(p.id);
    const claim = await first.claim();
    const second = await restart();
    expect((await second.sendEvents(claim, { type: "message", text: "ohne" }, { jobId: null, lockToken: null })).status).toBe(400);
    const before = (await lockedUntil(second, claim?.job.id ?? "")) as string;
    await sleep(25);
    expect((await second.sendEvents(claim, { type: "message", text: "mit" })).status).toBe(200);
    expect(((await lockedUntil(second, claim?.job.id ?? "")) as string) > before).toBe(true);
    expect(ofType(second.events, "run.event")).toHaveLength(1);
  });

  it("Herzschlag nach dem Neustart funktioniert; nach einem Abbruch meldet er cancel", async () => {
    const { first, restart } = await twoLives({ config: { lockMs: 60_000 } });
    const p = await first.project();
    const t = await first.task(p.id);
    const claim = await first.claim();
    const second = await restart();
    const ok = await post(second, `/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ cancel: false });

    await second.api("POST", `/api/tasks/${t.id}/cancel`); // die neue Instanz kennt den Job nicht und kann ihn nicht gleich schließen
    const afterCancel = await post(second, `/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken });
    expect(afterCancel.status).toBe(200);
    expect(afterCancel.json).toMatchObject({ cancel: true });
    const events = await second.sendEvents(claim, { type: "message", text: "x" });
    expect(events.json).toEqual({ accepted: 0, cancel: true });
    expect((await post(second, `/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: PLAN } })).status).toBe(409);
    expect((await second.getRun(claim?.run.id ?? "")).status).toBe("cancelled");
  });

  it("Abbruch nach dem Neustart: der gesperrte Job wird bei Ablauf der Sperre verworfen, nicht vergeben", async () => {
    const { first, restart } = await twoLives({ config: { lockMs: 150 } });
    const p = await first.project();
    const t = await first.task(p.id);
    const claim = await first.claim();
    const second = await restart();
    await second.api("POST", `/api/tasks/${t.id}/cancel`);
    expect(await second.claim()).toBeUndefined();
    await sleep(200);
    expect(await second.claim()).toBeUndefined(); // abgelaufen, aber verworfen
    const job = (await second.quine.storage.jobs.get(claim?.job.id ?? "")) as Job;
    expect(job.status).toBe("done");
    expect((await second.getRun(claim?.run.id ?? "") as Run).status).toBe("cancelled");
  });

  it("der Server hält für die Korrektheit nichts im Speicher: eine frische Instanz kommt mit allen Jobs des alten zurecht", async () => {
    const { first, restart } = await twoLives();
    const p = await first.project({ maxParallelRuns: 3 });
    const tasks = [await first.task(p.id, { title: "a" }), await first.task(p.id, { title: "b" }), await first.task(p.id, { title: "c" })];
    const claims = [await first.claim(), await first.claim(), await first.claim()];
    const second = await restart();
    const results = await Promise.all(
      claims.map((c) => second.worker(`/jobs/${c?.job.id}/complete`, { lockToken: c?.job.lockToken, result: { plan: PLAN } })),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    for (const t of tasks) expect((await second.getTask(t.id)).status).toBe("awaiting-approval");
  });
});
