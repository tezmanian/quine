import { describe, expect, it } from "vitest";
import type { Run, Task } from "@quine/plugin-sdk";
import type { TaskView } from "../src/views.js";
import type { ClaimResult } from "../src/worker-service.js";
import { exportAll, runImport, upload } from "./import-helpers.js";
import { ofType, pushResult, setup, sleep, transitions, type Harness } from "./helpers.js";

const PLAN = { summary: "Plan" };

/** Schließt einen Plan-Job mit einem Plan ab. */
async function finishPlan(h: Harness, claim: ClaimResult | undefined): Promise<void> {
  const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: PLAN } });
  if (r.status !== 200) throw new Error(`complete: ${r.status} ${JSON.stringify(r.json)}`);
}

async function fail(h: Harness, claim: ClaimResult | undefined, error = "kaputt") {
  return h.worker<{ retry: boolean; attempts: number }>(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error });
}

const titles = (claims: (ClaimResult | undefined)[]): (string | undefined)[] => claims.map((c) => c?.task.title);

describe("Scheduler: maxParallelRuns", () => {
  it("vergibt je Projekt höchstens maxParallelRuns Läufe; andere Projekte sind unabhängig", async () => {
    const h = await setup();
    const a = await h.project({ name: "A", maxParallelRuns: 2 });
    const b = await h.project({ name: "B", maxParallelRuns: 1 });
    await h.task(a.id, { title: "a1" });
    await h.task(a.id, { title: "a2" });
    await h.task(a.id, { title: "a3" });
    await h.task(b.id, { title: "b1" });
    await h.task(b.id, { title: "b2" });

    const first = await h.claim();
    const second = await h.claim();
    const third = await h.claim(); // a3 muss warten, b1 ist dran
    const fourth = await h.claim(); // b2 muss warten
    const fifth = await h.claim();
    expect(titles([first, second, third, fourth, fifth])).toEqual(["a1", "a2", "b1", undefined, undefined]);
  });

  it("ein abgeschlossener Lauf gibt den Platz frei", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 1 });
    await h.task(p.id, { title: "eins" });
    await h.task(p.id, { title: "zwei" });
    const first = await h.claim();
    expect(await h.claim()).toBeUndefined();
    await finishPlan(h, first);
    expect((await h.claim())?.task.title).toBe("zwei");
  });

  it("ein endgültig fehlgeschlagener oder abgebrochener Lauf gibt den Platz frei", async () => {
    const h = await setup({ config: { maxAttempts: 1 } });
    const p = await h.project({ maxParallelRuns: 1 });
    const t1 = await h.task(p.id, { title: "eins" });
    await h.task(p.id, { title: "zwei" });
    await h.task(p.id, { title: "drei" });
    const first = await h.claim();
    expect(await h.claim()).toBeUndefined();
    await fail(h, first);
    const second = await h.claim();
    expect(second?.task.title).toBe("zwei");
    await h.api("POST", `/api/tasks/${second?.task.id}/cancel`);
    expect((await h.claim())?.task.title).toBe("drei");
    expect((await h.getTask(t1.id)).status).toBe("failed");
  });

  it("ein Lauf, der auf einen neuen Versuch wartet, belegt seinen Platz weiter", async () => {
    const h = await setup({ config: { retryDelayMs: 60_000 } });
    const p = await h.project({ maxParallelRuns: 1 });
    await h.task(p.id, { title: "eins" });
    await h.task(p.id, { title: "zwei" });
    const first = await h.claim();
    const r = await fail(h, first);
    expect(r.json.retry).toBe(true);
    expect(await h.claim()).toBeUndefined(); // „zwei“ darf nicht vorbei, „eins“ ist erst später wieder fällig
  });

  it("gleichzeitige claim-Aufrufe: jede Aufgabe genau einmal, höchstens maxParallelRuns Läufe", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 3 });
    for (let i = 1; i <= 5; i++) await h.task(p.id, { title: `t${i}` });
    const claims = await Promise.all(Array.from({ length: 8 }, () => h.claim()));
    const got = claims.filter((c): c is ClaimResult => c !== undefined);
    expect(got).toHaveLength(3);
    expect(new Set(got.map((c) => c.task.id)).size).toBe(3);
    expect(new Set(got.map((c) => c.job.id)).size).toBe(3);
    expect((await h.api<Run[]>("GET", "/api/runs?status=running")).json).toHaveLength(3);
  });

  it("Build- und Plan-Läufe zählen gemeinsam", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 2 });
    const a = await h.task(p.id, { title: "a" });
    await h.queued(a.id); // a wartet auf den Build
    await h.task(p.id, { title: "b" });
    await h.task(p.id, { title: "c" });
    const build = await h.claim({ kinds: ["build"] });
    const planB = await h.claim({ kinds: ["plan"] });
    expect([build?.run.phase, planB?.task.title]).toEqual(["build", "b"]);
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined(); // c wartet: zwei Läufe laufen
  });
});

describe("Scheduler: Priorität", () => {
  it("niedrigere Zahl zuerst, bei Gleichstand die ältere Aufgabe", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 10 });
    await h.task(p.id, { title: "p2", priority: 2 });
    await h.task(p.id, { title: "p0-alt", priority: 0 });
    await h.task(p.id, { title: "p1", priority: 1 });
    await h.task(p.id, { title: "p0-neu", priority: 0 });
    const claims = [await h.claim(), await h.claim(), await h.claim(), await h.claim(), await h.claim()];
    expect(titles(claims)).toEqual(["p0-alt", "p0-neu", "p1", "p2", undefined]);
  });

  it("gilt über Projekte hinweg", async () => {
    const h = await setup();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    await h.task(a.id, { title: "a-niedrig", priority: 5 });
    await h.task(b.id, { title: "b-dringend", priority: 0 });
    expect(titles([await h.claim(), await h.claim()])).toEqual(["b-dringend", "a-niedrig"]);
  });

  it("wird freier Platz frei, bekommt die wichtigste wartende Aufgabe ihn", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 1 });
    await h.task(p.id, { title: "läuft" });
    const running = await h.claim();
    await h.task(p.id, { title: "später", priority: 5 });
    await h.task(p.id, { title: "dringend", priority: 0 });
    expect(await h.claim()).toBeUndefined();
    await finishPlan(h, running);
    expect((await h.claim())?.task.title).toBe("dringend");
  });
});

describe("Scheduler: dependsOn", () => {
  /** Plan-Job abholen und abschließen, Build-Job abholen und abschließen: Aufgabe steht danach in `in-review`. */
  async function buildDone(h: Harness, taskId: string): Promise<void> {
    await finishPlan(h, await h.claim({ kinds: ["plan"] }));
    const build = await h.claim({ kinds: ["build"] });
    expect(build?.task.id).toBe(taskId);
    await h.worker(`/jobs/${build?.job.id}/complete`, { lockToken: build?.job.lockToken, result: pushResult(taskId) });
    expect((await h.getTask(taskId)).status).toBe("in-review");
  }
  const merge = (h: Harness, id: string) => h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, id, "merged", out));
  /** `deps.planEarly` je Projekt an (Entscheidung 0020, Nachtrag): Es wird wie früher sofort geplant. */
  const planEarly = async (h: Harness, projectId: string, value: boolean | null = true) => {
    const r = await h.api("PATCH", `/api/projects/${projectId}/settings`, { "deps.planEarly": value });
    if (r.status !== 200) throw new Error(`planEarly: ${r.status} ${JSON.stringify(r.json)}`);
  };

  it("planEarly = on: planen darf vor den Abhängigkeiten laufen, der Build wartet bis alle done sind", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    await planEarly(h, p.id);
    const a = await h.task(p.id, { title: "A" });
    const b = await h.task(p.id, { title: "B", dependsOn: [a.id], priority: 0 }); // wichtiger als A
    const c = await h.task(p.id, { title: "C", dependsOn: [a.id, b.id] });

    // Alle drei dürfen geplant werden, B (Priorität 0) zuerst.
    const plans = [await h.claim({ kinds: ["plan"] }), await h.claim({ kinds: ["plan"] }), await h.claim({ kinds: ["plan"] })];
    expect(titles(plans)).toEqual(["B", "A", "C"]);
    for (const claim of plans) await finishPlan(h, claim);
    expect([a.id, b.id, c.id].map((id) => id)).toHaveLength(3);
    for (const id of [a.id, b.id, c.id]) expect((await h.getTask(id)).status).toBe("queued"); // Autopilot

    // Gebaut wird nur A; B und C warten.
    const buildA = await h.claim({ kinds: ["build"] });
    expect(buildA?.task.id).toBe(a.id);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    await h.worker(`/jobs/${buildA?.job.id}/complete`, { lockToken: buildA?.job.lockToken, result: pushResult(a.id) });
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined(); // A ist in-review, nicht done

    // A ist erst nach den Plänen von B und C gemergt: deren Pläne gelten als veraltet und werden neu erstellt.
    await merge(h, a.id);
    await h.quine.intake.idle();
    for (const id of [b.id, c.id]) expect((await h.getTask(id)).status).toBe("planning");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    for (const claim of [await h.claim({ kinds: ["plan"] }), await h.claim({ kinds: ["plan"] })]) await finishPlan(h, claim);

    const buildB = await h.claim({ kinds: ["build"] });
    expect(buildB?.task.id).toBe(b.id); // C wartet weiter auf B
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    await h.worker(`/jobs/${buildB?.job.id}/complete`, { lockToken: buildB?.job.lockToken, result: pushResult(b.id) });
    await merge(h, b.id);
    await h.quine.intake.idle();
    expect((await h.getTask(c.id)).status).toBe("planning"); // auch B wurde erst nach dem Plan von C gemergt
    await finishPlan(h, await h.claim({ kinds: ["plan"] }));
    expect((await h.claim({ kinds: ["build"] }))?.task.id).toBe(c.id);
  });

  it("planEarly = on: eine Aufgabe mit offener Abhängigkeit wird geplant und kommt trotzdem nicht in den Build", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto", maxParallelRuns: 10 });
    await planEarly(h, p.id);
    const a = await h.task(p.id, { title: "A" });
    const b = await h.task(p.id, { title: "B", dependsOn: [a.id] });
    await h.queued(a.id); // A: geplant, freigegeben, wartet auf Build
    await h.queued(b.id); // B: darf geplant und freigegeben werden …
    expect((await h.getTask(b.id)).status).toBe("queued");
    const first = await h.claim({ kinds: ["build"] });
    expect(first?.task.id).toBe(a.id); // … aber gebaut wird erst A
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
  });

  it("mit erfüllter Abhängigkeit geht es sofort los", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    const a = await h.task(p.id, { title: "A" });
    await buildDone(h, a.id);
    await merge(h, a.id);
    await h.task(p.id, { title: "B", dependsOn: [a.id] });
    await finishPlan(h, await h.claim({ kinds: ["plan"] }));
    expect((await h.claim({ kinds: ["build"] }))?.task.title).toBe("B");
  });

  it("planEarly = on: eine abgebrochene oder fehlgeschlagene Abhängigkeit hält den Build an; die API zeigt blockedBy, es wird nichts automatisch abgebrochen", async () => {
    const h = await setup({ config: { maxAttempts: 1 } });
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    await planEarly(h, p.id);
    const cancelled = await h.task(p.id, { title: "wird abgebrochen" });
    const failing = await h.task(p.id, { title: "scheitert" });
    const waiting = await h.task(p.id, { title: "wartet", dependsOn: [cancelled.id, failing.id] });
    expect(waiting.blockedBy).toEqual([]);

    await h.api("POST", `/api/tasks/${cancelled.id}/cancel`);
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.task.id).toBe(failing.id); // älteste zuerst: "wartet" ist nach "scheitert" angelegt
    await fail(h, claim);
    expect((await h.getTask(failing.id)).status).toBe("failed");

    // Planung der abhängigen Aufgabe läuft trotzdem, der Build bleibt stehen.
    await finishPlan(h, await h.claim({ kinds: ["plan"] }));
    expect((await h.getTask(waiting.id)).status).toBe("queued");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();

    const view = await h.getTask(waiting.id);
    expect(view.blockedBy).toEqual([
      { id: cancelled.id, status: "cancelled", ignorable: true },
      { id: failing.id, status: "failed", ignorable: true },
    ]);
    expect(view.status).toBe("queued"); // bleibt stehen, nicht automatisch abgebrochen
    const listed = (await h.api<TaskView[]>("GET", "/api/tasks?status=queued")).json;
    expect(listed.map((t) => [t.id, t.blockedBy.length])).toEqual([[waiting.id, 2]]);

    // Erst wenn die fehlgeschlagene Abhängigkeit wieder zum Ziel kommt, ändert sich das Bild.
    await h.api("POST", `/api/tasks/${failing.id}/retry`);
    expect((await h.getTask(waiting.id)).blockedBy).toEqual([{ id: cancelled.id, status: "cancelled", ignorable: true }]);
  });
});

describe("Scheduler: Planung wartet auf Abhängigkeiten (Standard, deps.planEarly aus)", () => {
  const merge = (h: Harness, id: string) => h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, id, "merged", out));
  const setPlanEarly = async (h: Harness, projectId: string, value: boolean) => {
    const r = await h.api("PATCH", `/api/projects/${projectId}/settings`, { "deps.planEarly": value });
    if (r.status !== 200) throw new Error(`planEarly: ${r.status} ${JSON.stringify(r.json)}`);
  };

  it("geplant wird erst, wenn alle dependsOn done sind; der Standard ist aus", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    const a = await h.task(p.id, { title: "A" });
    const b = await h.task(p.id, { title: "B", dependsOn: [a.id] });

    const first = await h.claim({ kinds: ["plan"] });
    expect(first?.task.id).toBe(a.id);
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined(); // B wartet
    await finishPlan(h, first);
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined(); // A ist geplant, aber nicht done

    const build = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${build?.job.id}/complete`, { lockToken: build?.job.lockToken, result: pushResult(a.id) });
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined(); // in-review ist nicht done

    await merge(h, a.id);
    expect((await h.claim({ kinds: ["plan"] }))?.task.id).toBe(b.id);
  });

  it("eine abgebrochene oder fehlgeschlagene Abhängigkeit hält auch die Planung an", async () => {
    const h = await setup({ config: { maxAttempts: 1 } });
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    const cancelled = await h.task(p.id, { title: "abgebrochen" });
    const failing = await h.task(p.id, { title: "scheitert" });
    const waiting = await h.task(p.id, { title: "wartet", dependsOn: [cancelled.id, failing.id] });
    await h.api("POST", `/api/tasks/${cancelled.id}/cancel`);
    await fail(h, await h.claim({ kinds: ["plan"] }));
    expect((await h.getTask(failing.id)).status).toBe("failed");
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    expect((await h.getTask(waiting.id)).status).toBe("planning");
  });

  it("offene externe Blocker halten die Planung an, auch wenn alle Abhängigkeiten done sind", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id, { title: "T" });
    let blocked = true;
    const seen: string[] = [];
    h.quine.scheduler.setExternalBlocker((id) => {
      seen.push(id);
      return blocked;
    });
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    expect(seen).toContain(t.id);
    blocked = false;
    expect((await h.claim({ kinds: ["plan"] }))?.task.id).toBe(t.id);
  });

  it("deps.planEarly = on plant sofort, auch bei offenem externem Blocker; der Build wartet weiter; die Einstellung gilt nur je Projekt", async () => {
    const h = await setup();
    const early = await h.project({ name: "früh", automation: "autopilot", maxParallelRuns: 10 });
    const late = await h.project({ name: "spät", automation: "autopilot", maxParallelRuns: 10 });
    await setPlanEarly(h, early.id, true);
    const a = await h.task(early.id, { title: "A" });
    const b = await h.task(early.id, { title: "B", dependsOn: [a.id] });
    const c = await h.task(late.id, { title: "C" });
    const d = await h.task(late.id, { title: "D", dependsOn: [c.id] });
    h.quine.scheduler.setExternalBlocker((id) => id === a.id || id === c.id);

    // früh: A und B werden sofort geplant, trotz externem Blocker an A und offener Abhängigkeit von B (wie bisher)
    // spät: C ist extern blockiert, D wartet auf C
    const planned = [];
    for (let i = 0; i < 4; i++) planned.push((await h.claim({ kinds: ["plan"] }))?.task.id);
    expect(planned.filter(Boolean).sort()).toEqual([a.id, b.id].sort());
    h.quine.scheduler.setExternalBlocker(() => false);
    const rest = [(await h.claim({ kinds: ["plan"] }))?.task.id, (await h.claim({ kinds: ["plan"] }))?.task.id];
    expect(rest).toEqual([c.id, undefined]); // D bleibt bei aus: C ist nicht done
    expect(rest).not.toContain(d.id);
  });

  it("deps.planEarly lässt sich je Projekt zurücksetzen (null = Standard aus)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    const a = await h.task(p.id, { title: "A" });
    const b = await h.task(p.id, { title: "B", dependsOn: [a.id] });
    await setPlanEarly(h, p.id, true);
    expect([(await h.claim({ kinds: ["plan"] }))?.task.id, (await h.claim({ kinds: ["plan"] }))?.task.id].sort()).toEqual([a.id, b.id].sort());
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": null });
    const entry = (await h.api<{ settings: { key: string; value: unknown; own: unknown }[] }>("GET", `/api/projects/${p.id}/settings`)).json.settings.find((e) => e.key === "deps.planEarly");
    expect(entry).toMatchObject({ value: false, own: null });
  });
});

describe("Scheduler: Versuche je Job", () => {
  it("drei Versuche, danach endgültig failed und step-failed an der Aufgabe", async () => {
    const h = await setup(); // maxAttempts 3, retryDelayMs 0
    const p = await h.project();
    const t = await h.task(p.id);

    const outcomes: [number, boolean][] = [];
    let lastRun = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const claim = await h.claim();
      expect(claim?.job.attempts).toBe(attempt);
      lastRun = claim?.run.id ?? "";
      const r = await fail(h, claim, `Fehler ${attempt}`);
      expect(r.status).toBe(200);
      outcomes.push([r.json.attempts, r.json.retry]);
    }
    expect(outcomes).toEqual([
      [1, true],
      [2, true],
      [3, false],
    ]);
    expect(await h.claim()).toBeUndefined(); // Job ist endgültig failed
    expect((await h.getTask(t.id)).status).toBe("failed");
    expect(transitions(h.events, t.id).at(-1)).toBe("step-failed→failed");
    expect(ofType(h.events, "task.status").at(-1)?.reason).toBe("Fehler 3");
    expect(await h.getRun(lastRun)).toMatchObject({ status: "failed", summary: "Fehler 3", finishedAt: expect.any(String) });
    expect((await h.api<Run[]>("GET", `/api/tasks/${t.id}/runs`)).json).toHaveLength(1); // alle Versuche liefen im selben Lauf
  });

  it("Build-Job: nach den Versuchen run-failed; retry startet einen neuen Lauf", async () => {
    const h = await setup({ config: { maxAttempts: 2 } });
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    await h.queued(t.id);

    const first = await h.claim({ kinds: ["build"] });
    expect((await fail(h, first, "e1")).json.retry).toBe(true);
    const second = await h.claim({ kinds: ["build"] });
    expect(second?.job.attempts).toBe(2);
    expect((await fail(h, second, "e2")).json.retry).toBe(false);
    expect(transitions(h.events, t.id).slice(-2)).toEqual(["run-started→running", "run-failed→failed"]);
    expect(transitions(h.events, t.id).at(-1)).toBe("run-failed→failed");
    expect((await h.getTask(t.id)).status).toBe("failed");

    expect((await h.api<Task>("POST", `/api/tasks/${t.id}/retry`)).json.status).toBe("queued"); // freigegebener Plan existiert
    const again = await h.claim({ kinds: ["build"] });
    expect(again?.job.attempts).toBe(1); // neuer Job, neuer Lauf
    expect(again?.run.id).not.toBe(first?.run.id);
    expect(again?.plans[0]?.approval?.decision).toBe("approved");
  });

  it("maxAttempts ist einstellbar (auch über QUINE_MAX_ATTEMPTS)", async () => {
    const h = await setup({ env: { QUINE_MAX_ATTEMPTS: "1" } });
    expect(h.quine.config.maxAttempts).toBe(1);
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    expect((await fail(h, claim)).json.retry).toBe(false);
    expect((await h.getTask(t.id)).status).toBe("failed");
  });

  it("abgelaufene Sperren zählen als Versuch: nach der letzten wird der Job endgültig fehlgeschlagen", async () => {
    const h = await setup({ config: { lockMs: 30, maxAttempts: 1 } });
    const p = await h.project();
    const t = await h.task(p.id);
    const crashed = await h.claim(); // Worker stürzt ab und meldet sich nie wieder
    await sleep(60);
    expect(await h.claim()).toBeUndefined(); // zweite Vergabe wäre Versuch 2 > 1: verworfen
    expect((await h.getTask(t.id)).status).toBe("failed");
    expect(await h.getRun(crashed?.run.id ?? "")).toMatchObject({ status: "failed", summary: "Versuche aufgebraucht" });
    expect(transitions(h.events, t.id).at(-1)).toBe("step-failed→failed");
    // Der abgestürzte Worker meldet sich doch noch: kein Job mehr zu retten.
    expect((await fail(h, crashed)).status).toBe(409);
  });

  it("Jobs abgebrochener Aufgaben werden verworfen, nicht vergeben", async () => {
    const h = await setup({ config: { retryDelayMs: 0 } });
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    await fail(h, claim); // Job wartet auf den nächsten Versuch
    await h.api("POST", `/api/tasks/${t.id}/cancel`);
    expect(await h.claim()).toBeUndefined();
    expect((await h.getRun(claim?.run.id ?? "")).status).toBe("cancelled");
  });
});

describe("Scheduler: Limit-Pause (usage.limitHit)", () => {
  const limit = (resetsAt?: string) => ({ type: "usage", tokens: 10, limitHit: true, ...(resetsAt ? { resetsAt } : {}) });

  it("Build: Lauf limit-paused, Aufgabe zurück nach queued, neuer Job mit runAfter = resetsAt; danach geht es im selben Lauf weiter", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    expect((await h.getTask(t.id)).status).toBe("running");

    // Großzügig: Bis zur Prüfung „noch nicht fällig“ laufen mehrere Anfragen; auf langsamen CI-Rechnern dauert das.
    const resetsAt = new Date(Date.now() + 2_000).toISOString();
    const r = await h.sendEvents<{ accepted: number; cancel: boolean }>(claim, [{ type: "message", text: "arbeite" }, limit(resetsAt)]);
    expect(r.json).toEqual({ accepted: 2, cancel: false });

    expect(await h.getRun(claim?.run.id ?? "")).toMatchObject({ status: "limit-paused" });
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(transitions(h.events, t.id).slice(-2)).toEqual(["run-started→running", "run-paused→queued"]);
    expect(ofType(h.events, "run.event").map((e) => e.event.type)).toEqual(["message", "usage"]);

    // Noch nicht fällig; der alte Job ist geschlossen.
    expect(await h.claim()).toBeUndefined();
    expect((await fail(h, claim)).status).toBe(409);

    await sleep(Math.max(0, Date.parse(resetsAt) - Date.now()) + 50);
    const resumed = await h.claim({ kinds: ["build"] });
    expect(resumed?.run.id).toBe(claim?.run.id);
    expect(resumed?.run.status).toBe("running");
    expect(resumed?.job.id).not.toBe(claim?.job.id);
    expect(resumed?.job.attempts).toBe(1); // Pausen verbrauchen keine Versuche
    expect(resumed?.job.runAfter).toBe(resetsAt);
    expect(resumed?.task.status).toBe("running");
    expect(transitions(h.events, t.id).slice(-1)).toEqual(["run-started→running"]);
    expect(await h.claim()).toBeUndefined();

    // Und fertig.
    const done = await h.worker(`/jobs/${resumed?.job.id}/complete`, { lockToken: resumed?.job.lockToken, result: pushResult(t.id) });
    expect(done.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("Plan: Lauf pausiert, die Aufgabe bleibt in planning", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    await h.sendEvents(claim, limit(new Date(Date.now() + 150).toISOString()));
    expect(await h.getRun(claim?.run.id ?? "")).toMatchObject({ status: "limit-paused" });
    expect((await h.getTask(t.id)).status).toBe("planning");
    expect(transitions(h.events, t.id)).toEqual(["triage→triage", "triaged→planning"]);
    expect(await h.claim()).toBeUndefined(); // auch kein zweiter Lauf für dieselbe Aufgabe
    await sleep(200);
    const resumed = await h.claim();
    expect(resumed?.run.id).toBe(claim?.run.id);
    expect(resumed?.job.attempts).toBe(1);
  });

  it("ohne resetsAt oder mit ungültigem gilt limitFallbackMs; ein resetsAt in der Vergangenheit heißt sofort", async () => {
    const h = await setup({ config: { limitFallbackMs: 200 } });
    const p = await h.project({ maxParallelRuns: 10 });
    await h.task(p.id, { title: "ohne" });
    await h.task(p.id, { title: "ungültig" });
    await h.task(p.id, { title: "vorbei" });
    const [a, b, c] = [await h.claim(), await h.claim(), await h.claim()];
    await h.sendEvents(a, limit());
    await h.sendEvents(b, limit("morgen irgendwann"));
    await h.sendEvents(c, limit("2000-01-01T00:00:00.000Z"));
    expect((await h.claim())?.task.title).toBe("vorbei");
    expect(await h.claim()).toBeUndefined();
    await sleep(250);
    expect(titles([await h.claim(), await h.claim()]).sort()).toEqual(["ohne", "ungültig"]);
  });

  it("pausierte Läufe belegen keinen Platz: andere Aufgaben kommen dran; die Fortsetzung wartet, bis wieder Platz ist", async () => {
    const h = await setup({ config: { resumeDelayMs: 100 } });
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 1 });
    const a = await h.task(p.id, { title: "A" });
    const b = await h.task(p.id, { title: "B" });
    await h.queued(a.id);
    await h.queued(b.id);

    const runA = await h.claim({ kinds: ["build"] });
    expect(runA?.task.id).toBe(a.id);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined(); // Platz belegt
    await h.sendEvents(runA, limit(new Date(Date.now() + 100).toISOString()));

    const runB = await h.claim({ kinds: ["build"] });
    expect(runB?.task.id).toBe(b.id); // A pausiert und belegt nichts

    await sleep(150); // A ist fällig, aber B läuft
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await h.getRun(runA?.run.id ?? "")).status).toBe("limit-paused");
    expect((await h.getTask(a.id)).status).toBe("queued");

    await h.worker(`/jobs/${runB?.job.id}/complete`, { lockToken: runB?.job.lockToken, result: pushResult(b.id) });
    await sleep(150);
    const resumed = await h.claim({ kinds: ["build"] });
    expect(resumed?.run.id).toBe(runA?.run.id);
    expect(resumed?.job.attempts).toBe(1);
  });

  it("mehrfache limitHit-Ereignisse erzeugen nur einen neuen Job", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const resetsAt = new Date(Date.now() + 100).toISOString();
    await h.sendEvents(claim, [limit(resetsAt), limit(resetsAt)]);
    await h.sendEvents(claim, limit(resetsAt));
    await sleep(150);
    expect((await h.claim())?.run.id).toBe(claim?.run.id);
    expect(await h.claim()).toBeUndefined();
  });

  it("Abbruch einer pausierten Aufgabe verwirft den wartenden Job", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    await h.sendEvents(claim, limit(new Date(Date.now() + 100).toISOString()));
    await h.api("POST", `/api/tasks/${t.id}/cancel`);
    await sleep(150);
    expect(await h.claim()).toBeUndefined();
    expect((await h.getRun(claim?.run.id ?? "")).status).toBe("cancelled");
  });
});

describe("Scheduler: isExternallyBlocked (Entscheidung 0020)", () => {
  it("verhindert build, erlaubt plan; nach Aufheben wird die Aufgabe vergeben", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 4 });
    const blocked = await h.task(p.id, { title: "blockiert" });
    await h.queued(blocked.id);
    const free = await h.task(p.id, { title: "frei" });
    const asked: string[] = [];
    let blockedNow = true;
    h.quine.scheduler.setExternalBlocker((id, { task, project }) => {
      asked.push(id);
      expect(task.id).toBe(id);
      expect(project.id).toBe(p.id);
      return id === blocked.id && blockedNow;
    });

    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(asked).toEqual([blocked.id]); // nur für build gefragt
    const plan = await h.claim({ kinds: ["plan"] });
    expect(plan?.task.id).toBe(free.id); // Planen bleibt erlaubt

    blockedNow = false;
    const build = await h.claim({ kinds: ["build"] });
    expect(build?.task.id).toBe(blocked.id);
  });

  it("eine asynchrone Abfrage wird abgewartet; ohne Abfrage ist nichts blockiert", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    await h.queued(t.id);
    h.quine.scheduler.setExternalBlocker(async () => {
      await sleep(5);
      return true;
    });
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    h.quine.scheduler.setExternalBlocker(undefined);
    expect((await h.claim({ kinds: ["build"] }))?.task.id).toBe(t.id);
  });

  it("eine blockierte Aufgabe hält andere nicht auf", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 4 });
    const first = await h.task(p.id, { title: "wichtig", priority: 0 });
    await h.queued(first.id);
    const second = await h.task(p.id, { title: "danach", priority: 2 });
    await h.queued(second.id);
    h.quine.scheduler.setExternalBlocker((id) => id === first.id);
    expect((await h.claim({ kinds: ["build"] }))?.task.id).toBe(second.id);
  });
});

describe("Scheduler: zweites Projekt mit Altlasten (e2e-Reihenfolge)", () => {
  it("planen, ablehnen, neu planen, freigeben vergibt den build-Job, auch wenn andere Projekte abgebrochene, abhängige und importierte Aufgaben haben", async () => {
    // Quelle für den Import: ein Projekt mit zwei abgeschlossenen Aufgaben
    const src = await setup();
    const srcProject = await src.project({ name: "Quelle" });
    const doneIds: string[] = [];
    for (const title of ["fertig 1", "fertig 2"]) {
      const t = await src.task(srcProject.id, { title });
      await src.quine.storage.tasks.update(t.id, { status: "done" });
      doneIds.push(t.id);
    }
    const exported = await exportAll(src, { projects: [{ id: srcProject.id, tasks: true, events: true }] });

    const h = await setup();
    const preview = await upload(h, exported);
    expect(preview.status).toBe(200);
    const imported = await runImport(h, preview.json.importId, { projects: { [srcProject.id]: "uebernehmen" } });
    expect(imported.status).toBe(200);
    for (const id of doneIds) expect((await h.getTask(id)).status).toBe("done");

    // Altlast-Projekt: abgebrochene und davon abhängige Aufgabe, Archiv-Einstellung gesetzt
    const old = await h.project({ name: "Alt", automation: "semi-auto" });
    const cancelled = await h.task(old.id, { title: "abgebrochen" });
    expect((await h.api("POST", `/api/tasks/${cancelled.id}/cancel`)).status).toBe(200);
    expect((await h.getTask(cancelled.id)).status).toBe("cancelled");
    const dependent = await h.task(old.id, { title: "abhängig", dependsOn: [cancelled.id] });
    expect((await h.getTask(dependent.id)).blockedBy).toEqual([{ id: cancelled.id, status: "cancelled", ignorable: true }]);
    const patched = await h.api("PATCH", `/api/projects/${old.id}/settings`, { "board.archiveAfterDays": 0 });
    expect(patched.status, JSON.stringify(patched.json)).toBe(200);
    const read = await h.api("GET", `/api/projects/${old.id}/settings`);
    expect(JSON.stringify(read.json)).toContain("board.archiveAfterDays");

    // Das Projekt des e2e-Tests
    const p = await h.project({ name: "E2E-Projekt", automation: "semi-auto" });
    const t = await h.task(p.id, { title: "Begrüßung einbauen" });
    // Die Altlast-Aufgaben stehen vor dieser Aufgabe in der Reihe; sie dürfen sie nicht aufhalten.
    const first = await h.planned(t.id);
    expect((await h.api("POST", `/api/plans/${first.plan?.id}/reject`, { comment: "Bitte mit Test" })).status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("planning");
    const second = await h.planned(t.id);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect((await h.api("POST", `/api/plans/${second.plan?.id}/approve`, {})).status).toBe(200);
    const build = await h.claim({ kinds: ["build"] });
    expect(build?.job.kind).toBe("build");
    expect(build?.task.id).toBe(t.id);
  });
});

describe("Scheduler: Abhängigkeit erfüllt per Ticket oder ignoriert (Entscheidung 0028)", () => {
  async function waitingOnCancelled() {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    const blocker = await h.task(p.id, { title: "Blocker" });
    const waiting = await h.task(p.id, { title: "wartet", dependsOn: [blocker.id] });
    await h.api("POST", `/api/tasks/${blocker.id}/cancel`);
    return { h, blocker, waiting };
  }

  it("Blocker cancelled, Ticket „completed“ geschlossen → erfüllt, Planung startet", async () => {
    const { h, blocker, waiting } = await waitingOnCancelled();
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    h.quine.scheduler.setDependencySatisfied((taskId, dep) => taskId === waiting.id && dep === blocker.id);
    expect((await h.claim({ kinds: ["plan"] }))?.task.id).toBe(waiting.id);
  });

  it("Ticket „not planned“ geschlossen → nicht erfüllt (die Abfrage liefert dafür false)", async () => {
    const { h } = await waitingOnCancelled();
    h.quine.scheduler.setDependencySatisfied(() => false);
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
  });

  it("Blocker cancelled: Warnung, Ignorieren → Planung startet, Verlauf-Eintrag", async () => {
    const { h, blocker, waiting } = await waitingOnCancelled();
    expect((await h.getTask(waiting.id)).blockedBy).toEqual([{ id: blocker.id, status: "cancelled", ignorable: true }]);
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    const r = await h.api<TaskView>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id, by: "ada" });
    if (r.status !== 200) throw new Error(JSON.stringify(r.json));
    expect(r.status).toBe(200);
    expect(r.json.ignoredDependencies).toEqual([blocker.id]);
    expect(r.json.blockedBy).toEqual([]);
    expect(r.json.ignoredLog).toEqual([{ dependencyId: blocker.id, by: "ada", at: expect.any(String) }]);
    expect((await h.claim({ kinds: ["plan"] }))?.task.id).toBe(waiting.id);
  });
});

describe("Scheduler: Aufgabenpause", () => {
  const pause = (h: Harness, id: string) => h.api("POST", `/api/tasks/${id}/pause`);
  const resume = (h: Harness, id: string) => h.api("POST", `/api/tasks/${id}/resume`);

  it("pausierte Aufgabe bekommt keinen Plan-Job, andere im selben Projekt schon; nach dem Fortsetzen wird vergeben", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 10 });
    const a = await h.task(p.id, { title: "a", priority: 0 });
    await h.task(p.id, { title: "b", priority: 5 });
    await pause(h, a.id);
    expect((await h.claim())?.task.title).toBe("b");
    expect(await h.claim()).toBeUndefined();
    expect((await h.getTask(a.id)).status).toBe("planning");
    await resume(h, a.id);
    const claim = await h.claim();
    expect(claim?.task.id).toBe(a.id);
    expect(claim?.job.kind).toBe("plan");
  });

  it("pausierte Aufgabe bekommt keinen Build-Job, nach dem Fortsetzen schon; der Status bleibt", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    const t = await h.task(p.id, { title: "bau" });
    await finishPlan(h, await h.claim({ kinds: ["plan"] }));
    expect((await h.getTask(t.id)).status).toBe("queued");
    await pause(h, t.id);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await h.getTask(t.id)).status).toBe("queued");
    await resume(h, t.id);
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.task.id).toBe(t.id);
    expect(claim?.job.kind).toBe("build");
  });

  it("pausierte Aufgabe bekommt keinen Review-Job (Nachbesserung)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise" });
    const t = await h.task(p.id, { title: "review" });
    await finishPlan(h, await h.claim({ kinds: ["plan"] }));
    const build = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${build?.job.id}/complete`, { lockToken: build?.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: "a".repeat(40) } }) });
    await pause(h, t.id);
    const kinds = ["review"];
    expect(await h.claim({ kinds })).toBeUndefined();
    await resume(h, t.id);
    const claim = await h.claim({ kinds });
    expect(claim?.task.id).toBe(t.id);
    expect(claim?.job.kind).toBe("review");
  });

  it("ein laufender Job endet normal; Ergebnis wird verarbeitet, der Folgejob wartet bis zum Fortsetzen", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 10 });
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    await pause(h, t.id);
    expect((await h.worker(`/jobs/${claim?.job.id}/heartbeat`, { lockToken: claim?.job.lockToken })).status).toBe(200);
    const done = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: PLAN } });
    expect(done.status).toBe(200);
    expect((await h.getRun(claim?.run.id as string)).status).toBe("succeeded");
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(await h.claim()).toBeUndefined();
    await resume(h, t.id);
    expect((await h.claim())?.task.id).toBe(t.id);
  });

  it("Abhängige warten weiter auf ihren Blocker, auch wenn dieser pausiert ist", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 10 });
    const blocker = await h.task(p.id, { title: "Blocker" });
    await h.task(p.id, { title: "wartet", dependsOn: [blocker.id] });
    await pause(h, blocker.id);
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    await resume(h, blocker.id);
    expect((await h.claim({ kinds: ["plan"] }))?.task.title).toBe("Blocker");
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
  });

  it("eine pausierte Aufgabe blockiert andere Aufgaben nicht und zählt nicht gegen maxParallelRuns", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 1 });
    const a = await h.task(p.id, { title: "a" });
    await h.task(p.id, { title: "b" });
    await pause(h, a.id);
    expect((await h.claim())?.task.title).toBe("b");
  });
});
