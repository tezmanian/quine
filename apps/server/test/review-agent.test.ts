import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { ReviewAgent, classifyFindings, commentText, gateText, isInvalidReview, type Finding } from "../src/review-agent.js";
import { silentLogger } from "../src/log.js";
import { pushResult, setup, tempDir, type Harness, type SetupOptions } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const COMMIT = (c: string): string => c.repeat(40);

const important = (over: Partial<Finding> = {}): Finding => ({ severity: "important", file: "src/a.ts", line: 3, reason: "Test fehlt", ...over });
const minor = (over: Partial<Finding> = {}): Finding => ({ severity: "minor", file: "src/b.ts", reason: "Name unklar", ...over });

const comments = (h: Harness): string[] => h.scm.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"]));
const marked = (h: Harness, art: string): string[] => comments(h).filter((b) => b.includes(`<!-- quine:${art} task=`));

/** Aufgabe bis `in-review` bringen (Autopilot), `review.agent` vorher gesetzt. */
async function inReview(h: Harness, mode: "off" | "advise" | "gate" | "fix" | undefined, commit = COMMIT("a"), over: Record<string, unknown> = {}, changes: "replan" | "fix" | "auto" = "replan") {
  const p = await h.project({ automation: "autopilot", ...over });
  if (mode !== undefined) {
    const r = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": mode, "review.changes": changes });
    if (r.status !== 200) throw new Error(`Einstellung: ${r.status} ${JSON.stringify(r.json)}`);
  }
  const t = await h.task(p.id, { title: "Login bauen" });
  await h.queued(t.id);
  await build(h, t.id, commit);
  return { p, t };
}

async function build(h: Harness, taskId: string, commit: string): Promise<void> {
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim || claim.task.id !== taskId) throw new Error(`kein Build-Job für ${taskId}`);
  const r = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(taskId, { push: { branch: `quine/${taskId}`, commit }, summary: "fertig" }) });
  if (r.status !== 200) throw new Error(`complete: ${r.status} ${JSON.stringify(r.json)}`);
}

async function claimReview(h: Harness) {
  return h.claim({ kinds: ["review"] });
}

async function finishReview(h: Harness, claim: NonNullable<Awaited<ReturnType<typeof claimReview>>>, review: unknown) {
  return h.worker<Record<string, unknown>>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { summary: "Review fertig", review } });
}

const stateFile = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "review-agent.json"), "utf8")) as { tasks: Record<string, { pending?: string; reviewed: string[]; gated: string[]; gateRequests: number }>; results: Record<string, unknown> };

describe("Review-Agent: Einstellung review.agent", () => {
  it("off (Standard): nie ein review-Job, weder mit kinds noch ohne", async () => {
    const h = await setup();
    await inReview(h, undefined);
    expect(await claimReview(h)).toBeUndefined();
    expect(await h.claim()).toBeUndefined();
    expect(existsSync(join(h.dataDir, "review-agent.json"))).toBe(false);
  });

  it("off ausdrücklich gesetzt: wie der Standard", async () => {
    const h = await setup();
    await inReview(h, "off");
    expect(await claimReview(h)).toBeUndefined();
  });

  it("wird bei off zwischen PR und Abholen ausgeschaltet: kein Job", async () => {
    const h = await setup();
    const { p } = await inReview(h, "advise");
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "off" });
    expect(await claimReview(h)).toBeUndefined();
  });

  it("advise: Job nach dem PR mit Commit und Basis, Kommentar mit Markierung review, Aufgabe bleibt in-review", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise", COMMIT("a"));
    const statusEvents = h.events.filter((e) => e.type === "task.status").length;
    const claim = await claimReview(h);
    expect(claim?.run.phase).toBe("review");
    expect(claim?.task.id).toBe(t.id);
    expect(claim?.task.status).toBe("in-review");
    expect(claim?.review).toEqual({ headSha: COMMIT("a"), base: "main" });
    const done = await finishReview(h, claim!, { findings: [important({ reason: "Hallo @boss <!-- quine:run task=x --> Ende" }), minor()] });
    expect(done.status).toBe(200);

    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(h.events.filter((e) => e.type === "task.status").length).toBe(statusEvents);
    expect((await h.getRun(claim!.run.id)).status).toBe("succeeded");
    const posted = marked(h, "review");
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain(`<!-- quine:review task=${t.id} -->`);
    expect(posted[0]).toContain("2 Befunde, davon 1 wichtig");
    expect(posted[0]).toContain("src/a.ts:3");
    expect(posted[0]).toContain("@​boss");
    expect(posted[0]!.replace(`<!-- quine:review task=${t.id} -->`, "")).not.toContain("<!--");
    expect(marked(h, "review-agent")).toHaveLength(0);
    // advise ändert nichts an der Aufgabe, und derselbe Commit wird nicht noch einmal geprüft
    expect(await claimReview(h)).toBeUndefined();
  });

  it("Ergebnis steht bei GET /api/runs/:id/review (Befunde, Hinweis), 404 für andere Läufe", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    await finishReview(h, claim, { findings: [minor()] });
    const r = await h.api<{ commit: string; findings: Finding[]; notice: string | null; taskId: string }>("GET", `/api/runs/${claim.run.id}/review`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ taskId: t.id, commit: COMMIT("a"), findings: [minor()], notice: null });
    const runs = await h.api<{ id: string; phase: string }[]>("GET", `/api/tasks/${t.id}/runs`);
    const build = runs.json.find((x) => x.phase === "build")!;
    expect((await h.api("GET", `/api/runs/${build.id}/review`)).status).toBe(404);
    expect((await h.api("GET", "/api/runs/unbekannt/review")).status).toBe(404);
  });

  it("Hinweis statt Befunden (ungültige review.json beim Worker): Lauf erfolgreich, Kommentar nennt den Hinweis", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    expect((await finishReview(h, claim, { notice: "Die Datei .quine/review.json ist kein gültiges JSON." })).status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(marked(h, "review")[0]).toContain("kein gültiges JSON");
    const r = await h.api<{ notice: string; findings: unknown[] }>("GET", `/api/runs/${claim.run.id}/review`);
    expect(r.json.notice).toContain("kein gültiges JSON");
    expect(r.json.findings).toEqual([]);
  });

  it("fehlt das Ergebnis ganz: Hinweis, kein Absturz", async () => {
    const h = await setup();
    await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    const r = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { summary: "x" } });
    expect(r.status).toBe(200);
    expect(marked(h, "review")[0]).toContain("kein Ergebnis");
  });

  it("Fehler beim Kommentieren: nur gewarnt, Lauf trotzdem erfolgreich", async () => {
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (m) => void warnings.push(m) };
    const h = await setup({ logger });
    await inReview(h, "advise");
    h.scm.commentError = "Hoster kaputt";
    const claim = (await claimReview(h))!;
    expect((await finishReview(h, claim, { findings: [] })).status).toBe(200);
    expect((await h.getRun(claim.run.id)).status).toBe("succeeded");
    expect(warnings.some((w) => w.includes("Kommentar des Review-Agenten"))).toBe(true);
  });

  it("ein gescheiterter Review (endgültig) lässt die Aufgabe in-review und stellt denselben Commit nicht erneut ein", async () => {
    const h = await setup({ config: { maxAttempts: 1 } });
    const { t } = await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    const r = await h.worker<{ retry: boolean }>(`/jobs/${claim.job.id}/fail`, { lockToken: claim.job.lockToken, error: "Agent kaputt" });
    expect(r.json.retry).toBe(false);
    expect((await h.getRun(claim.run.id)).status).toBe("failed");
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await claimReview(h)).toBeUndefined();
  });
});

describe("Review-Agent: gate", () => {
  it("wichtiger Befund: requestChanges mit Quelle review-agent (Markierung review-agent), Aufgabe verlässt in-review", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate");
    const claim = (await claimReview(h))!;
    expect((await finishReview(h, claim, { findings: [important({ reason: "Secret im Code @boss" }), minor()] })).status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("queued"); // Autopilot: neue Umsetzung
    const wish = marked(h, "review-agent");
    expect(wish).toHaveLength(1);
    expect(wish[0]).toContain("Änderungen angefordert");
    expect(wish[0]).toContain("Secret im Code @​boss");
    expect(wish[0]).not.toContain("Name unklar"); // nur die wichtigen
    expect(marked(h, "review-feedback")).toHaveLength(0);
    // auch der Kommentar mit dem vollen Ergebnis kam (Markierung review)
    expect(marked(h, "review")).toHaveLength(1);
    expect((await h.getTask(t.id)).body).toContain("Änderungswunsch");
    expect(stateFile(h).tasks[t.id]).toMatchObject({ gateRequests: 1, gated: [COMMIT("a")] });
  });

  it("nur minor-Befunde (oder keine): kein Änderungswunsch", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate");
    const claim = (await claimReview(h))!;
    await finishReview(h, claim, { findings: [minor(), minor({ reason: "noch eins" })] });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(marked(h, "review-agent")).toHaveLength(0);
    expect(stateFile(h).tasks[t.id]?.gateRequests).toBe(0);
  });

  it("advise mit wichtigem Befund: kein Änderungswunsch", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise");
    await finishReview(h, (await claimReview(h))!, { findings: [important()] });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(marked(h, "review-agent")).toHaveLength(0);
  });

  it("höchstens einmal je Aufgabe ohne Mensch: der Review des neuen Commits löst kein zweites Gate aus", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate", COMMIT("a"));
    await finishReview(h, (await claimReview(h))!, { findings: [important()] });
    expect((await h.getTask(t.id)).status).toBe("queued");

    await build(h, t.id, COMMIT("b"));
    const second = (await claimReview(h))!;
    expect(second.review?.headSha).toBe(COMMIT("b"));
    await finishReview(h, second, { findings: [important({ reason: "wieder etwas" })] });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(marked(h, "review-agent")).toHaveLength(1);
    expect(marked(h, "review")).toHaveLength(2); // das Ergebnis wird trotzdem gezeigt
    expect(stateFile(h).tasks[t.id]?.gateRequests).toBe(1);
  });

  it("nur menschliche Wünsche setzen den Zähler zurück (Web-UI und PR-Review), der Review-Agent nie; danach ist wieder ein Gate möglich", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate", COMMIT("a"));
    await finishReview(h, (await claimReview(h))!, { findings: [important()] });
    expect(stateFile(h).tasks[t.id]?.gateRequests).toBe(1); // der Wunsch des Review-Agenten selbst hat nichts zurückgesetzt

    // 1. Mensch über die Web-UI
    await build(h, t.id, COMMIT("b"));
    await finishReview(h, (await claimReview(h))!, { findings: [important()] });
    expect((await h.getTask(t.id)).status).toBe("in-review"); // gesperrt
    expect((await h.api("POST", `/api/tasks/${t.id}/request-changes`, { comment: "Bitte Tests ergänzen" })).status).toBe(200);
    expect(stateFile(h).tasks[t.id]?.gateRequests).toBe(0);

    await build(h, t.id, COMMIT("c"));
    await finishReview(h, (await claimReview(h))!, { findings: [important()] });
    expect((await h.getTask(t.id)).status).toBe("queued"); // wieder ein Gate
    expect(stateFile(h).tasks[t.id]?.gateRequests).toBe(1);

    // 2. Mensch über den PR-Review (Teil B: Quelle review)
    await build(h, t.id, COMMIT("d"));
    await finishReview(h, (await claimReview(h))!, { findings: [important()] });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    await h.quine.tasks.requestChanges(t.id, "Änderungswunsch aus dem PR-Review von alice", "review");
    expect(stateFile(h).tasks[t.id]?.gateRequests).toBe(0);
    await build(h, t.id, COMMIT("e"));
    await finishReview(h, (await claimReview(h))!, { findings: [important()] });
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(marked(h, "review-agent")).toHaveLength(3);
    expect(marked(h, "review-feedback")).toHaveLength(1);
  });

  it("derselbe Commit löst nie zwei Wünsche aus (auch nach Zurücksetzen durch einen Menschen)", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate", COMMIT("a"));
    const claim = (await claimReview(h))!;
    await h.quine.reviewAgent.complete({ runId: claim.run.id, taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    await h.quine.reviewAgent.resetGate(t.id);
    const before = marked(h, "review-agent").length;
    await h.quine.reviewAgent.complete({ runId: claim.run.id, taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    expect(marked(h, "review-agent")).toHaveLength(before);
  });

  it("ist die Aufgabe beim Auswerten nicht mehr in-review (409), bleibt der Merker und es gibt keinen Fehler", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate");
    const claim = (await claimReview(h))!;
    // Mensch ist schneller: Aufgabe verlässt in-review, bevor das Ergebnis ausgewertet wird
    await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t.id, "merged", out));
    await h.quine.reviewAgent.complete({ runId: claim.run.id, taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    expect(stateFile(h).tasks[t.id]).toMatchObject({ gateRequests: 1, gated: [COMMIT("a")] });
    expect((await h.getTask(t.id)).status).toBe("done");
  });

  it("scheitert requestChanges anders (z. B. Datenbankfehler), wird der Merker zurückgenommen", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate");
    const claim = (await claimReview(h))!;
    const spy = vi.spyOn(h.quine.tasks, "requestChanges").mockRejectedValueOnce(new Error("kaputt"));
    await h.quine.reviewAgent.complete({ runId: claim.run.id, taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    spy.mockRestore();
    expect(stateFile(h).tasks[t.id]).toMatchObject({ gateRequests: 0, gated: [] });
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });
});

describe("Review-Agent: Abbruch beim Verlassen von in-review", () => {
  type Leave = (h: Harness, taskId: string) => Promise<void>;
  const leaves: [string, Leave][] = [
    ["Änderungswunsch (Web-UI)", async (h, id) => void (await h.api("POST", `/api/tasks/${id}/request-changes`, { comment: "Bitte ändern" }))],
    ["checks-failed (CI rot)", async (h, id) => void (await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, id, "checks-failed", out)))],
    ["Merge", async (h, id) => {
      h.scm.prStates[1] = "merged";
      void id;
      await h.quine.pullRequests.pollOnce();
    }],
    ["PR ohne Merge geschlossen", async (h, id) => {
      h.scm.prStates[1] = "closed";
      void id;
      await h.quine.pullRequests.pollOnce();
    }],
    ["Abbruch der Aufgabe", async (h, id) => void (await h.api("POST", `/api/tasks/${id}/cancel`, {}))],
  ];

  it.each(leaves)("%s: der laufende review-Lauf wird cancelled, der Job geschlossen, ein späteres complete liefert 409", async (_name, leave) => {
    const h = await setup();
    const { t } = await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    expect((await h.getRun(claim.run.id)).status).toBe("running");
    await leave(h, t.id);
    expect((await h.getTask(t.id)).status).not.toBe("in-review");

    const run = await h.getRun(claim.run.id);
    expect(run.status).toBe("cancelled");
    expect((await h.quine.storage.jobs.get(claim.job.id))?.status).toBe("done");
    // der Worker erfährt es über Ereignisse
    const ev = await h.sendEvents(claim, [{ type: "message", text: "noch da" }]);
    expect(ev.json).toMatchObject({ cancel: true });
    const done = await finishReview(h, claim, { findings: [important()] });
    expect(done.status).toBe(409);
    expect(marked(h, "review")).toHaveLength(0);
  });

  it("ein noch nicht abgeholter review-Lauf wird ebenfalls abgebrochen und nie vergeben", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    // Lauf zurück auf queued, wie nach einem fehlgeschlagenen Versuch mit neuem Job
    await h.worker(`/jobs/${claim.job.id}/fail`, { lockToken: claim.job.lockToken, error: "Versuch 1" });
    expect((await h.getRun(claim.run.id)).status).toBe("queued");
    await h.api("POST", `/api/tasks/${t.id}/request-changes`, { comment: "x" });
    expect((await h.getRun(claim.run.id)).status).toBe("cancelled");
    expect(await claimReview(h)).toBeUndefined();
  });

  it("ein anderer Lauf (build/plan) und andere Aufgaben bleiben unberührt", async () => {
    const h = await setup();
    const a = await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    const other = await h.task(a.p.id, { title: "Zweite" });
    await h.queued(other.id);
    await h.api("POST", `/api/tasks/${other.id}/cancel`, {});
    expect((await h.getRun(claim.run.id)).status).toBe("running");
  });
});

describe("Review-Agent: Scheduler", () => {
  it("maxParallelRuns gilt auch für review: ein laufender Review belegt den Platz, danach ist er frei", async () => {
    const h = await setup();
    const a = await inReview(h, "advise", COMMIT("a"), { maxParallelRuns: 1 });
    const b = await h.task(a.p.id, { title: "Zweite Aufgabe" });
    await h.queued(b.id);
    const review = (await claimReview(h))!;
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    await finishReview(h, review, { findings: [] });
    const next = await h.claim({ kinds: ["build"] });
    expect(next?.task.id).toBe(b.id);
  });

  it("build und plan werden nicht von review verdrängt: ohne kinds=review bekommt der Worker nie einen review-Job", async () => {
    const h = await setup();
    await inReview(h, "advise");
    expect(await h.claim({ kinds: ["plan", "build"] })).toBeUndefined();
    expect((await claimReview(h))?.run.phase).toBe("review");
  });

  it("kinds=review ist erlaubt, unbekannte Arten weiter nicht", async () => {
    const h = await setup();
    expect((await h.worker("/claim", { kinds: ["review", "plan"] })).status).toBe(204);
    expect((await h.worker("/claim", { kinds: ["nope"] })).status).toBe(400);
  });

  it("Aufgabe in einem anderen Zustand als in-review bekommt keinen review-Job (z. B. nach Änderungswunsch)", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise");
    await h.api("POST", `/api/tasks/${t.id}/request-changes`, { comment: "x" });
    expect(await claimReview(h)).toBeUndefined();
  });
});

describe("Review-Agent: Ergebnis prüfen (completeResultSchema)", () => {
  const bad: [string, unknown][] = [
    ["unbekanntes Feld am Ergebnis", { findings: [], extra: 1 }],
    ["unbekanntes Feld am Befund", { findings: [{ ...important(), extra: 1 }] }],
    ["unbekannte severity", { findings: [{ ...important(), severity: "blocker" }] }],
    ["Begründung zu lang", { findings: [important({ reason: "x".repeat(2001) })] }],
    ["Datei zu lang", { findings: [important({ file: "x".repeat(301) })] }],
    ["Zeile ungültig", { findings: [important({ line: 0 })] }],
    ["zu viele Befunde", { findings: Array.from({ length: 51 }, () => minor()) }],
    ["Hinweis zu lang", { notice: "x".repeat(501) }],
    ["kein Objekt", "text"],
  ];
  it.each(bad)("lehnt ab: %s (400, Job bleibt offen)", async (_name, review) => {
    const h = await setup();
    await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    expect((await finishReview(h, claim, review)).status).toBe(400);
    expect((await h.getRun(claim.run.id)).status).toBe("running");
    // danach geht das gültige Ergebnis noch
    expect((await finishReview(h, claim, { findings: [minor()] })).status).toBe(200);
  });

  it("an einem build-Job ist review kein Problem für das Schema, ändert aber nichts am Ergebnis", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    await h.queued(t.id);
    const claim = (await h.claim({ kinds: ["build"] }))!;
    const r = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(t.id, { review: { findings: [] } }) });
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });
});

const CHECKED = [
  { item: "plan", ok: true, note: "Schritte 1-3 im Diff gefunden" },
  { item: "tests", ok: false, note: "Fehlerfall @boss <!-- x --> `fehlt`\nzweite Zeile" },
];

describe("Review-Agent: Prüfliste (checked)", () => {
  it("unbekannter Schlüssel: Abschnitt „weitere Punkte“, Zählung, fremder Text entschärft", () => {
    const text = commentText(COMMIT("a"), { findings: [], checked: [{ item: "plan", ok: true, note: "gut" }, { item: "neu@x", ok: false, note: "ping @bob <!-- y -->" }] });
    expect(text).toContain("Prüfliste (1 von 1 ohne Beanstandung, 1 weiterer Punkt)");
    expect(text).toContain("**Weitere Punkte (dem Server unbekannt):**");
    expect(text).not.toContain("<!--");
    expect(text).not.toMatch(/@(?!​)/);
  });

  it("Ergebnis mit unbekanntem Schlüssel wird angenommen; Warnung nennt beide Versionen", async () => {
    const warn = vi.fn();
    const log = { ...silentLogger, warn } as unknown as Logger;
    const agent = new ReviewAgent({
      uow: { read: { tasks: { get: async () => undefined } } } as never,
      settings: { resolve: () => ({ value: "advise", source: "default" }) } as never,
      scm: {} as never,
      dataDir: tempDir(),
      now: () => new Date("2026-12-08T10:00:00Z"),
      log,
      versions: () => ({ server: "a".repeat(40), workers: ["b".repeat(40)] }),
    });
    await agent.complete({ runId: "r1", taskId: "t1", commit: COMMIT("a"), result: { findings: [], checked: [{ item: "neu", ok: true, note: "x" }] } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("verschiedene Prüflisten"), expect.objectContaining({ unbekannt: "neu", server: "a".repeat(12), worker: "b".repeat(12) }));
    expect((await agent.resultOf("r1"))?.checked).toHaveLength(1);
  });

  it("Ergebnis mit checked wird angenommen, gespeichert, im PR zugeklappt gezeigt und per API ausgegeben", async () => {
    const h = await setup();
    await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    expect((await finishReview(h, claim, { findings: [], checked: CHECKED })).status).toBe(200);
    const body = marked(h, "review")[0]!;
    expect(body).toContain("<details><summary>Prüfliste (1 von 2 ohne Beanstandung)</summary>");
    expect(body).toContain("</details>");
    expect(body).not.toContain("<!-- x");
    expect(body).not.toMatch(/@(?!​)/);
    expect(body).not.toContain("`fehlt`");
    const r = await h.api<{ checked: unknown }>("GET", `/api/runs/${claim.run.id}/review`);
    expect(r.json.checked).toEqual(CHECKED);
    expect(JSON.stringify(stateFile(h).results)).toContain("Schritte 1-3");
  });

  it("altes gespeichertes Ergebnis ohne checked bleibt lesbar", async () => {
    const h = await setup();
    await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    await finishReview(h, claim, { findings: [minor()] });
    const r = await h.api<{ checked: unknown; findings: unknown[] }>("GET", `/api/runs/${claim.run.id}/review`);
    expect(r.json.checked).toBeNull();
    expect(r.json.findings).toHaveLength(1);
    expect(marked(h, "review")[0]).not.toContain("<details>");
  });

  it("commentText: ohne Liste unverändert, mit notice und Liste beides, Hinweis nur auf Wunsch", () => {
    expect(commentText(COMMIT("a"), { findings: [] })).toBe(`Review des Agenten (Commit ${"a".repeat(12)}): keine Befunde.`);
    expect(commentText(COMMIT("a"), { findings: [], checked: CHECKED })).toContain("keine Befunde.\n\n<details>");
    expect(commentText(COMMIT("a"), { notice: "Review ungültig: x" })).toBe(`Review des Agenten (Commit ${"a".repeat(12)}): Review ungültig: x`);
    expect(commentText(COMMIT("a"), { notice: "Review ungültig: x" }, true)).toContain("Review ungültig, bitte von Hand prüfen.");
    expect(commentText(COMMIT("a"), { findings: [minor()], checked: [] })).not.toContain("<details>");
  });

  it("checked wird begrenzt (zu viele Punkte, zu lange Notiz, unbekanntes Feld ⇒ 400)", async () => {
    const h = await setup();
    await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    for (const checked of [Array.from({ length: 21 }, () => CHECKED[0]), [{ ...CHECKED[0], note: "x".repeat(501) }], [{ ...CHECKED[0], extra: 1 }]]) {
      expect((await finishReview(h, claim, { findings: [], checked })).status).toBe(400);
    }
  });

  it("gate: ungültiges Review (notice) wird einmal wiederholt, danach Hinweis im PR; kein Änderungswunsch", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate");
    const first = (await claimReview(h))!;
    expect((await finishReview(h, first, { notice: "Review ungültig: Prüfliste (checked) fehlt" })).status).toBe(200);
    expect(marked(h, "review")).toHaveLength(0); // still wiederholt
    expect(stateFile(h).tasks[t.id]?.pending).toBe(COMMIT("a"));
    const second = (await claimReview(h))!;
    expect(second).toBeDefined();
    expect(second.run.id).not.toBe(first.run.id);
    await finishReview(h, second, { notice: "Review ungültig: Prüfliste (checked) fehlt" });
    expect(marked(h, "review")).toHaveLength(1);
    expect(marked(h, "review")[0]).toContain("Review ungültig, bitte von Hand prüfen.");
    expect(marked(h, "review-agent")).toHaveLength(0);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await claimReview(h)).toBeUndefined(); // nicht noch einmal
  });

  it("gate: gültige Wiederholung ersetzt das ungültige Ergebnis", async () => {
    const h = await setup();
    await inReview(h, "gate");
    await finishReview(h, (await claimReview(h))!, { notice: "Review ungültig: x" });
    const second = (await claimReview(h))!;
    await finishReview(h, second, { findings: [], checked: CHECKED });
    expect(marked(h, "review")).toHaveLength(1);
    expect(marked(h, "review")[0]).toContain("keine Befunde");
    expect(marked(h, "review")[0]).not.toContain("bitte von Hand");
  });

  it("advise: ungültiges Review wird nicht wiederholt", async () => {
    const h = await setup();
    await inReview(h, "advise");
    await finishReview(h, (await claimReview(h))!, { notice: "Review ungültig: x" });
    expect(await claimReview(h)).toBeUndefined();
    expect(marked(h, "review")).toHaveLength(1);
  });
});

describe("Review-Agent: Texte", () => {
  it("Kommentar: entschärft (@, HTML-Kommentare, Backticks und Zeilenumbrüche in Dateinamen), wichtige zuerst, gekürzt", () => {
    const text = commentText(COMMIT("a"), {
      findings: [minor({ reason: "gering" }), important({ file: "a`@b\n.ts", reason: "ping @bob --> <!-- x\nzweite Zeile" })],
    });
    expect(text).not.toContain("<!--");
    expect(text).not.toContain("-->");
    expect(text).not.toMatch(/@(?!​)/);
    const lines = text.split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("[wichtig]");
    expect(lines[1]).toContain("[gering]");
    expect(lines[0]).not.toContain("`");

    const many = commentText(COMMIT("a"), { findings: Array.from({ length: 40 }, (_, i) => minor({ reason: `Befund ${i}` })) });
    expect(many).toContain("… und 10 weitere");
    expect(commentText(COMMIT("a"), { findings: [] })).toContain("keine Befunde");
    expect(commentText(COMMIT("a"), { notice: "Datei fehlt @x" })).toContain("Datei fehlt @​x");
  });

  it("Änderungswunsch nennt nur die wichtigen Befunde", () => {
    const text = gateText(COMMIT("a"), [important(), minor(), important({ file: "z.ts", reason: "zweiter" })]);
    expect(text).toContain("2 wichtige Befunde");
    expect(text).toContain("zweiter");
    expect(text).not.toContain("Name unklar");
  });
});

describe("Review-Agent: Zustandsdatei review-agent.json", () => {
  const fake = (dataDir: string, log: Logger = silentLogger) =>
    new ReviewAgent({
      uow: { read: { tasks: { get: async () => ({ id: "t1", projectId: "p1" }) } } } as never,
      settings: { resolve: () => ({ value: "advise", source: "default" }) } as never,
      scm: {} as never,
      dataDir,
      now: () => new Date("2026-12-08T10:00:00Z"),
      log,
    });

  it("überlebt den Neustart ohne Doppelungen: gemerkter Commit wird nicht noch einmal eingestellt", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise", COMMIT("a"));
    expect(stateFile(h).tasks[t.id]?.pending).toBe(COMMIT("a"));
    await finishReview(h, (await claimReview(h))!, { findings: [minor()] });
    expect(stateFile(h).tasks[t.id]).toMatchObject({ reviewed: [COMMIT("a")], gated: [], gateRequests: 0 });
    expect(stateFile(h).tasks[t.id]?.pending).toBeUndefined();

    const again = fake(h.dataDir);
    expect(await again.pendingCommit(t.id)).toBeUndefined();
    await again.notePush(t.id, COMMIT("a")); // derselbe Commit: nichts
    expect(await again.pendingCommit(t.id)).toBeUndefined();
    await again.notePush(t.id, COMMIT("b")); // neuer Commit: ja
    expect(await again.pendingCommit(t.id)).toBe(COMMIT("b"));
    await again.notePush(t.id, COMMIT("b"));
    expect(stateFile(h).tasks[t.id]?.reviewed).toEqual([COMMIT("a")]);
    // das Ergebnis des Laufs bleibt lesbar
    const run = (await h.api<{ id: string; phase: string }[]>("GET", `/api/tasks/${t.id}/runs`)).json.find((r) => r.phase === "review")!;
    expect((await again.resultOf(run.id))?.commit).toBe(COMMIT("a"));
  });

  it("kaputte Datei: Warnung, nichts gemerkt, kein Absturz, danach wird sie neu geschrieben", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "review-agent.json"), "{ das ist kein JSON");
    const warn = vi.fn();
    const agent = fake(dataDir, { ...silentLogger, warn });
    expect(await agent.pendingCommit("t1")).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("review-agent.json");
    await agent.notePush("t1", COMMIT("a"));
    expect(JSON.parse(readFileSync(join(dataDir, "review-agent.json"), "utf8")).tasks.t1.pending).toBe(COMMIT("a"));
  });

  it("Datei mit falschem Inhalt (gültiges JSON, falsche Form) gilt ebenfalls als nichts gemerkt", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "review-agent.json"), JSON.stringify({ tasks: { t1: { gateRequests: "viele" } } }));
    const warn = vi.fn();
    const agent = fake(dataDir, { ...silentLogger, warn });
    expect(await agent.pendingCommit("t1")).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("notePush bei off merkt nichts", async () => {
    const dataDir = tempDir();
    const agent = new ReviewAgent({
      uow: { read: { tasks: { get: async () => ({ id: "t1", projectId: "p1" }) } } } as never,
      settings: { resolve: () => ({ value: "off", source: "default" }) } as never,
      scm: {} as never,
      dataDir,
      now: () => new Date(),
      log: silentLogger,
    });
    await agent.notePush("t1", COMMIT("a"));
    expect(existsSync(join(dataDir, "review-agent.json"))).toBe(false);
  });
});

describe("Review-Agent: fremde Köpfe (noteForeignHead, markReviewedUnchanged)", () => {
  const make = (dataDir: string, mode = "advise", status = "in-review") =>
    new ReviewAgent({
      uow: { read: { tasks: { get: async () => ({ id: "t1", projectId: "p1", status }) } } } as never,
      settings: { resolve: () => ({ value: mode, source: "default" }) } as never,
      scm: {} as never,
      dataDir,
      now: () => new Date("2026-12-08T10:00:00Z"),
      log: silentLogger,
    });

  it("merkt den Kopf einmal vor; Doppelaufruf und bekannte Köpfe ergeben nichts; Zähler bleiben unberührt", async () => {
    const dataDir = tempDir();
    const agent = make(dataDir);
    expect(await agent.noteForeignHead("t1", COMMIT("a"))).toBe(true);
    expect(await agent.pendingCommit("t1")).toBe(COMMIT("a"));
    expect(await agent.noteForeignHead("t1", COMMIT("a"))).toBe(false);
    await agent.begin("t1", COMMIT("a"));
    expect(await agent.noteForeignHead("t1", COMMIT("a"))).toBe(false); // vergeben: auch nach begin nicht erneut
    expect(await agent.pendingCommit("t1")).toBeUndefined();
    const state = JSON.parse(readFileSync(join(dataDir, "review-agent.json"), "utf8")).tasks.t1;
    expect(state).toMatchObject({ reviewed: [COMMIT("a")], gated: [], gateRequests: 0 });
    expect(state.fixRounds ?? 0).toBe(0);
    expect(state.fixed ?? []).toEqual([]);
  });

  it("bei off oder Aufgabe nicht in-review: nichts", async () => {
    const off = tempDir();
    expect(await make(off, "off").noteForeignHead("t1", COMMIT("a"))).toBe(false);
    expect(existsSync(join(off, "review-agent.json"))).toBe(false);
    const done = tempDir();
    expect(await make(done, "advise", "done").noteForeignHead("t1", COMMIT("a"))).toBe(false);
    expect(existsSync(join(done, "review-agent.json"))).toBe(false);
  });

  it("markReviewedUnchanged: Commit gilt als geprüft, pending weg, Doppelaufruf ergibt nichts", async () => {
    const dataDir = tempDir();
    const agent = make(dataDir);
    await agent.noteForeignHead("t1", COMMIT("b"));
    expect(await agent.markReviewedUnchanged("t1", COMMIT("b"), COMMIT("a"))).toBe(true);
    expect(await agent.pendingCommit("t1")).toBeUndefined();
    expect(await agent.lastReviewed("t1")).toBe(COMMIT("b"));
    expect(await agent.markReviewedUnchanged("t1", COMMIT("b"), COMMIT("a"))).toBe(false);
    expect(await agent.noteForeignHead("t1", COMMIT("b"))).toBe(false);
  });

  it("markReviewedUnchanged übernimmt das Ergebnis des vorigen Commits mit Vermerk", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise", COMMIT("a"));
    await finishReview(h, (await claimReview(h))!, { findings: [minor()] });
    const agent = make(h.dataDir);
    expect(await agent.markReviewedUnchanged(t.id, COMMIT("b"), COMMIT("a"))).toBe(true);
    const taken = await agent.reviewFor(t.id, COMMIT("b"));
    expect(taken?.findings).toHaveLength(1);
    expect(taken?.notice).toContain(COMMIT("a").slice(0, 12));
    expect(stateFile(h).tasks[t.id]?.reviewed).toEqual([COMMIT("a"), COMMIT("b")]);
  });
});

describe("Review-Agent: Einstellung im Register", () => {
  it("review.agent: Typ choice, Projekt, Standard off, Abschnitt review", async () => {
    const h = await setup();
    const r = await h.api<{ registry: { key: string; type: string; default: string; options: string[]; scope: string; section: string }[]; sections: { id: string }[] }>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "review.agent")).toMatchObject({ type: "choice", default: "off", options: ["off", "advise", "gate", "fix"], scope: "project", section: "review" });
    expect(r.json.sections.some((s) => s.id === "review")).toBe(true);
  });
});

export type { SetupOptions };

describe("Review-Agent: review.agent = fix (Entscheidung 0027, Baustein C)", () => {
  const setRounds = async (h: Harness, projectId: string, settings: Record<string, unknown>) => {
    const r = await h.api("PATCH", `/api/projects/${projectId}/settings`, settings);
    if (r.status !== 200) throw new Error(`Einstellung: ${r.status} ${JSON.stringify(r.json)}`);
  };
  const review = async (h: Harness, taskId: string, commit: string, findings: Finding[]) => {
    const claim = (await claimReview(h))!;
    const r = await finishReview(h, claim, { findings });
    expect(r.status).toBe(200);
    return { claim, r };
  };

  it("wichtige Befunde: Nachbesserungs-Job (nur wichtige, entschärft), in-review → queued, Plan bleibt, kein Änderungswunsch", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix");
    const { claim } = await review(h, t.id, COMMIT("a"), [important({ reason: "ping @bob <!-- x --> fehlt" }), minor()]);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(marked(h, "review-agent")).toHaveLength(0); // kein Änderungswunsch
    expect(marked(h, "review")).toHaveLength(1);
    const next = (await h.claim({ kinds: ["build"] }))!;
    expect(next.fix).toMatchObject({ kind: "review-agent", attempt: 1, headSha: COMMIT("a"), round: 1, rounds: 1 });
    const text = (next.fix as unknown as { text: string }).text;
    expect(text).toContain("[wichtig] src/a.ts:3");
    expect(text).not.toContain("gering");
    expect(text).not.toContain("<!--");
    expect(text).not.toMatch(/@(?!​)/);
    const state = stateFile(h) as unknown as { tasks: Record<string, { fixRounds: number; fixed: string[] }>; results: Record<string, { fix?: unknown }> };
    expect(state.tasks[t.id]).toMatchObject({ fixRounds: 1, fixed: [COMMIT("a")] });
    expect(state.results[claim.run.id]?.fix).toEqual({ round: 1, of: 1 });
    expect((await h.api<{ fix: unknown }>("GET", `/api/runs/${claim.run.id}/review`)).json.fix).toEqual({ round: 1, of: 1 });
    expect((await h.quine.ci.taskState(t.id))?.fixRuns).toBe(1);
  });

  it("Ende-zu-Ende: Nachbesserung gepusht → Kommentar „Runde 1 von 1“, neuer Commit wird erneut geprüft, danach Kommentar statt zweiter Runde", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix");
    await review(h, t.id, COMMIT("a"), [important()]);
    const fixJob = (await h.claim({ kinds: ["build"] }))!;
    const done = await h.worker(`/jobs/${fixJob.job.id}/complete`, { lockToken: fixJob.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: COMMIT("b") }, summary: "Test ergänzt" }) });
    expect(done.status).toBe(200);
    expect(marked(h, "fix").some((b) => b.includes("Nachbesserung nach Review-Agent (Runde 1 von 1)") && b.includes("Test ergänzt"))).toBe(true);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    // neuer Commit: erneut prüfen; wieder wichtige Befunde, aber die Runden sind verbraucht
    await review(h, t.id, COMMIT("b"), [important()]);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    const notes = marked(h, "fix").filter((b) => b.includes("bitte ansehen") || b.includes("Bitte ansehen"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("Nachbesserungsrunden");
  });

  it("ohne wichtige Befunde (nur geringe, keine, Hinweis): nichts", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix");
    await review(h, t.id, COMMIT("a"), [minor()]);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(marked(h, "fix")).toHaveLength(0);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 0 });
  });

  it("review.fixRounds = 2: zwei Runden, die dritte wird zum Kommentar", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "fix");
    await setRounds(h, p.id, { "review.fixRounds": 2 });
    let commit = "a";
    for (const next of ["b", "c"]) {
      await review(h, t.id, COMMIT(commit), [important()]);
      const job = (await h.claim({ kinds: ["build"] }))!;
      expect(job.fix).toMatchObject({ kind: "review-agent", round: commit === "a" ? 1 : 2, rounds: 2, attempt: commit === "a" ? 1 : 2 });
      await h.worker(`/jobs/${job.job.id}/complete`, { lockToken: job.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: COMMIT(next) }, summary: "ok" }) });
      commit = next;
    }
    await review(h, t.id, COMMIT("c"), [important()]);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(marked(h, "fix").filter((b) => b.includes("Bitte ansehen"))).toHaveLength(1);
  });

  it("review.fixRounds = 0: nie eine Nachbesserung, ein Kommentar je Commit", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "fix");
    await setRounds(h, p.id, { "review.fixRounds": 0 });
    const { claim } = await review(h, t.id, COMMIT("a"), [important()]);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(marked(h, "fix").filter((b) => b.includes("Bitte ansehen"))).toHaveLength(1);
    // derselbe Commit noch einmal: kein zweiter Kommentar
    await h.quine.reviewAgent.complete({ runId: claim.run.id, taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    expect(marked(h, "fix").filter((b) => b.includes("Bitte ansehen"))).toHaveLength(1);
  });

  it("fix.maxRuns erreicht: Kommentar, kein Job, Aufgabe bleibt in-review", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "fix");
    await setRounds(h, p.id, { "fix.maxRuns": 0 });
    await review(h, t.id, COMMIT("a"), [important()]);
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(marked(h, "fix").filter((b) => b.includes("Obergrenze"))).toHaveLength(1);
  });

  it("je Commit nur eine Nachbesserung", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "fix");
    await setRounds(h, p.id, { "review.fixRounds": 3 });
    const { claim } = await review(h, t.id, COMMIT("a"), [important()]);
    await h.quine.reviewAgent.complete({ runId: claim.run.id, taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 1 });
    expect((await h.quine.ci.taskState(t.id))?.fixRuns).toBe(1);
  });

  it("ein menschlicher Änderungswunsch setzt den Rundenzähler zurück, der Review-Agent selbst nie", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix");
    await review(h, t.id, COMMIT("a"), [important()]);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 1 });
    // Aufgabe ist nach der Nachbesserung wieder in-review; ein Mensch verlangt Änderungen (Web-UI)
    const job = (await h.claim({ kinds: ["build"] }))!;
    await h.worker(`/jobs/${job.job.id}/complete`, { lockToken: job.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: COMMIT("b") }, summary: "ok" }) });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    await h.quine.tasks.requestChanges(t.id, "Änderungswunsch aus dem PR-Review von alice", "review");
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 0 });
  });

  it("ist die Aufgabe nicht mehr in-review (409), bleibt der Merker und es gibt keinen Job", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix");
    const claim = (await claimReview(h))!;
    await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t.id, "merged", out));
    await h.quine.reviewAgent.complete({ runId: claim.run.id, taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 1 });
    expect((await h.getTask(t.id)).status).toBe("done");
  });

  it("gate verhält sich wie bisher: Änderungswunsch statt Nachbesserung, ein Wunsch", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate");
    await review(h, t.id, COMMIT("a"), [important()]);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(marked(h, "review-agent")).toHaveLength(1);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ gateRequests: 1, fixRounds: 0 });
    expect((await h.quine.ci.taskState(t.id))?.pendingFix).toBeUndefined();
  });

  it("advise und off lösen keine Nachbesserung aus", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise");
    await review(h, t.id, COMMIT("a"), [important()]);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(marked(h, "fix")).toHaveLength(0);
  });

  it("alte review-agent.json ohne die neuen Felder wird gelesen (Standard 0 und leer)", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix");
    const file = join(h.dataDir, "review-agent.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as { tasks: Record<string, Record<string, unknown>> };
    delete state.tasks[t.id]!["fixRounds"];
    delete state.tasks[t.id]!["fixed"];
    writeFileSync(file, JSON.stringify(state));
    const fresh = new ReviewAgent({ uow: h.quine.uow, settings: h.quine.settings, scm: { get: () => undefined } as never, dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    expect((await fresh.exportState([t.id]))[t.id]).toMatchObject({ fixRounds: 0, fixed: [] });
  });
});

describe("reviewFor (Auto-Merge, Entscheidung 0030)", () => {
  it("bei gleicher Zeit gilt das zuletzt gespeicherte Ergebnis", async () => {
    const fixed = new Date("2026-12-10T08:00:00.000Z");
    const h = await setup({ now: () => fixed });
    const { t } = await inReview(h, "advise");
    const commit = COMMIT("a");
    await h.quine.reviewAgent.complete({ runId: "r-ok", taskId: t.id, commit, result: { findings: [] } });
    await h.quine.reviewAgent.complete({ runId: "r-imp", taskId: t.id, commit, result: { findings: [important()] } });
    expect((await h.quine.reviewAgent.reviewFor(t.id, commit))?.findings).toHaveLength(1);
  });
});

const plan = (over: Partial<Finding> = {}): Finding => important({ scope: "plan", ...over });
const beyond = (over: Partial<Finding> = {}): Finding => important({ scope: "beyond", ...over });

describe("classifyFindings", () => {
  it("alle wichtigen plan ⇒ fix; ein beyond ⇒ replan; fehlendes scope ⇒ replan; nur minor ⇒ none", () => {
    expect(classifyFindings([plan(), plan({ file: "x.md" }), minor()])).toBe("fix");
    expect(classifyFindings([plan(), beyond()])).toBe("replan");
    expect(classifyFindings([plan(), important()])).toBe("replan");
    expect(classifyFindings([beyond()])).toBe("replan");
    expect(classifyFindings([minor(), minor({ scope: "beyond" })])).toBe("none");
    expect(classifyFindings([])).toBe("none");
  });
});

describe("Review-Agent: review.changes = auto", () => {
  const review = async (h: Harness, findings: Finding[]) => {
    const claim = (await claimReview(h))!;
    const r = await finishReview(h, claim, { findings });
    expect(r.status).toBe(200);
    return claim;
  };
  const setSettings = async (h: Harness, projectId: string, settings: Record<string, unknown>) => {
    const r = await h.api("PATCH", `/api/projects/${projectId}/settings`, settings);
    if (r.status !== 200) throw new Error(`Einstellung: ${r.status} ${JSON.stringify(r.json)}`);
  };

  for (const mode of ["fix", "gate"] as const) {
    it(`${mode}: alle wichtigen Befunde plan ⇒ Nachbesserung (queueFix, fixRounds + 1), kein Änderungswunsch`, async () => {
      const h = await setup();
      const { t } = await inReview(h, mode, COMMIT("a"), {}, "auto");
      const claim = await review(h, [plan({ reason: "Test fehlt" }), minor()]);
      expect((await h.getTask(t.id)).status).toBe("queued");
      expect(marked(h, "review-agent")).toHaveLength(0);
      const next = (await h.claim({ kinds: ["build"] }))!;
      expect(next.fix).toMatchObject({ kind: "review-agent", round: 1, rounds: 1 });
      expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 1, gateRequests: 0, fixed: [COMMIT("a")] });
      expect((await h.api<{ fix: unknown }>("GET", `/api/runs/${claim.run.id}/review`)).json.fix).toEqual({ round: 1, of: 1 });
    });

    it(`${mode}: beyond oder ohne scope ⇒ Änderungswunsch (neuer Plan) mit allen wichtigen Befunden`, async () => {
      for (const findings of [[beyond({ reason: "Neue Datei ausserhalb" })], [important({ reason: "Ohne Einordnung" })]]) {
        const h = await setup();
        const { t } = await inReview(h, mode, COMMIT("a"), {}, "auto");
        await review(h, findings);
        const wish = marked(h, "review-agent");
        expect(wish).toHaveLength(1);
        expect(wish[0]).toContain(findings[0]!.reason);
        expect(stateFile(h).tasks[t.id]).toMatchObject({ gateRequests: 1, fixRounds: 0 });
        expect((await h.quine.ci.taskState(t.id))?.pendingFix).toBeUndefined();
      }
    });
  }

  it("Mischung plan + beyond ⇒ neuer Plan, der Text nennt alle wichtigen Befunde", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix", COMMIT("a"), {}, "auto");
    await review(h, [plan({ reason: "Test fehlt" }), beyond({ reason: "Andere Architektur" })]);
    const wish = marked(h, "review-agent");
    expect(wish).toHaveLength(1);
    expect(wish[0]).toContain("Test fehlt");
    expect(wish[0]).toContain("Andere Architektur");
    expect(stateFile(h).tasks[t.id]).toMatchObject({ gateRequests: 1, fixRounds: 0 });
  });

  it("nur geringe Befunde: nichts", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix", COMMIT("a"), {}, "auto");
    await review(h, [minor({ scope: "beyond" })]);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(marked(h, "review-agent")).toHaveLength(0);
  });

  it("Grenze review.fixRounds: Runden verbraucht ⇒ neuer Plan, danach (gateRequests ≥ 1) nur Kommentar", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix", COMMIT("a"), {}, "auto");
    await review(h, [plan()]);
    const fixJob = (await h.claim({ kinds: ["build"] }))!;
    await h.worker(`/jobs/${fixJob.job.id}/complete`, { lockToken: fixJob.job.lockToken, result: pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: COMMIT("b") }, summary: "Test ergänzt" }) });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    // zweiter Commit: wieder nur plan-Befunde, aber die eine Runde ist verbraucht ⇒ Änderungswunsch
    await review(h, [plan()]);
    expect(marked(h, "review-agent")).toHaveLength(1);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 1, gateRequests: 1 });
    expect((await h.getTask(t.id)).status).toBe("queued");
    // dritter Commit: nichts mehr ohne Mensch
    await build(h, t.id, COMMIT("c"));
    await review(h, [plan()]);
    expect(marked(h, "review-agent")).toHaveLength(1);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 1, gateRequests: 1 });
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("review.fixRounds = 0: immer Neuplanung", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "fix", COMMIT("a"), {}, "auto");
    await setSettings(h, p.id, { "review.fixRounds": 0 });
    await review(h, [plan()]);
    expect(marked(h, "review-agent")).toHaveLength(1);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 0, gateRequests: 1 });
  });

  it("ein menschlicher Änderungswunsch setzt die Zähler zurück", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix", COMMIT("a"), {}, "auto");
    await review(h, [plan()]);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 1 });
    await h.quine.reviewAgent.resetGate(t.id);
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 0, gateRequests: 0 });
  });

  it("alte Ergebnisse ohne scope werden gelesen; replan und fix verhalten sich bei Befunden mit scope unverändert", async () => {
    const h = await setup();
    const { t } = await inReview(h, "gate", COMMIT("a"), {}, "replan");
    const claim = await review(h, [plan()]); // replan: scope wird ignoriert ⇒ Änderungswunsch
    expect(marked(h, "review-agent")).toHaveLength(1);
    expect((await h.quine.reviewAgent.resultOf(claim.run.id))?.findings[0]?.scope).toBe("plan");
    const file = join(h.dataDir, "review-agent.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as { results: Record<string, { findings: Record<string, unknown>[] }> };
    for (const r of Object.values(state.results)) for (const f of r.findings) delete f["scope"];
    writeFileSync(file, JSON.stringify(state));
    const fresh = new ReviewAgent({ uow: h.quine.uow, settings: h.quine.settings, scm: { get: () => undefined } as never, dataDir: h.dataDir, now: () => new Date(), log: silentLogger });
    expect((await fresh.resultOf(claim.run.id))?.findings[0]).not.toHaveProperty("scope");
    expect(t.id).toBeDefined();
  });

  it("review.agent = fix und review.changes = replan: Nachbesserung wie bisher, auch ohne scope", async () => {
    const h = await setup();
    const { t } = await inReview(h, "fix", COMMIT("a"), {}, "replan");
    await review(h, [important()]);
    expect((await h.claim({ kinds: ["build"] }))?.fix).toMatchObject({ kind: "review-agent" });
    expect(stateFile(h).tasks[t.id]).toMatchObject({ fixRounds: 1, gateRequests: 0 });
  });

  it("Ergebnis mit scope wird vom Server angenommen, ungültiger Wert abgelehnt", async () => {
    const h = await setup();
    await inReview(h, "advise");
    const claim = (await claimReview(h))!;
    const bad = await finishReview(h, claim, { findings: [{ ...important(), scope: "egal" }] });
    expect(bad.status).toBe(400);
  });
});

describe("Review-Agent: CI-Ergebnis des Kopfs als Daten (review.ci)", () => {
  it("Claim enthält review.ci aus getCommitChecks: neuester Lauf je Name, Name entschärft, Status und Ergebnis", async () => {
    const h = await setup({ scmWithMerge: true });
    h.scm.commitChecks = {
      [COMMIT("a")]: [
        { id: "1", name: "test", status: "completed", conclusion: "failure" },
        { id: "2", name: "test", status: "completed", conclusion: "success" },
        { id: "3", name: "e2e @boss `x`\nzweite Zeile", status: "in_progress" },
      ],
    };
    await inReview(h, "advise", COMMIT("a"));
    const claim = await claimReview(h);
    expect(claim?.review?.ci?.runs).toHaveLength(2);
    expect(claim?.review?.ci?.runs[0]).toEqual({ name: "test", status: "completed", conclusion: "success" });
    const second = claim?.review?.ci?.runs[1];
    expect(second?.status).toBe("in_progress");
    expect(second?.conclusion).toBeUndefined();
    expect(second?.name).not.toMatch(/[`\n]|@boss/);
  });

  it("getCommitChecks wirft: der Job wird trotzdem vergeben, ohne ci", async () => {
    const h = await setup({ scmWithMerge: true });
    h.scm.commitChecksError = "weg";
    await inReview(h, "advise", COMMIT("a"));
    const claim = await claimReview(h);
    expect(claim?.review).toEqual({ headSha: COMMIT("a"), base: "main" });
  });

  it("ohne getCommitChecks im SCM-Plugin: der Job wird vergeben, ohne ci", async () => {
    const h = await setup();
    await inReview(h, "advise", COMMIT("a"));
    const claim = await claimReview(h);
    expect(claim?.review?.ci).toBeUndefined();
    expect(claim?.review?.headSha).toBe(COMMIT("a"));
  });

  it("Zahl der Läufe ist begrenzt", async () => {
    const h = await setup({ scmWithMerge: true });
    h.scm.commitChecks = { [COMMIT("a")]: Array.from({ length: 80 }, (_, i) => ({ id: String(i + 1), name: `job-${i}`, status: "queued" as const })) };
    await inReview(h, "advise", COMMIT("a"));
    expect((await claimReview(h))?.review?.ci?.runs).toHaveLength(40);
  });

  it("fehlende behavior-Notiz: der Hinweis steht im Kommentar", () => {
    const text = commentText(COMMIT("a"), { notice: "Review ungültig: Prüfliste unvollständig (fehlt: behavior)" });
    expect(text).toContain("Review ungültig: Prüfliste unvollständig (fehlt: behavior)");
  });
});

describe("Review-Agent: Kennzahlen der Trefferquote", () => {
  it("complete hält Befunde, Ausgang und Reviewer-Agent fest", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "gate");
    await h.quine.runAgents.set("run-stat", { agentId: "reviewer" });
    await h.quine.reviewAgent.complete({ runId: "run-stat", taskId: t.id, commit: COMMIT("a"), result: { findings: [important(), minor(), minor()] } });
    const [r] = await h.quine.reviewStats.list(p.id);
    expect(r).toMatchObject({ runId: "run-stat", taskId: t.id, commit: COMMIT("a"), agentId: "reviewer", important: 1, minor: 2, outcome: "replan" });
  });

  it("advise = hint, keine wichtigen Befunde = none, ohne Agent: kein agentId", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "advise");
    await h.quine.reviewAgent.complete({ runId: "r-hint", taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    await h.quine.reviewAgent.complete({ runId: "r-none", taskId: t.id, commit: COMMIT("b"), result: { findings: [minor()] } });
    const list = await h.quine.reviewStats.list(p.id);
    expect(list.map((r) => [r.runId, r.outcome, r.important, r.minor, r.agentId])).toEqual([["r-hint", "hint", 1, 0, undefined], ["r-none", "none", 0, 1, undefined]]);
  });

  it("ungültiges Review zählt als Review, aber nicht als „keine Befunde“", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "advise");
    await h.quine.reviewAgent.complete({ runId: "r-bad", taskId: t.id, commit: COMMIT("a"), result: { notice: "Review ungültig" } });
    const [r] = await h.quine.reviewStats.list(p.id);
    expect(r).toMatchObject({ runId: "r-bad", important: 0, invalid: true });
    await h.quine.reviewStats.noteHumanChanges(t.id, "bitte ändern");
    expect((await h.quine.learningEvents.list(p.id)).filter((e) => e.source === "review-missed")).toHaveLength(0);
  });
});

describe("Review-Agent: offene Befunde (fix.reviewFirst)", () => {
  const setS = async (h: Harness, projectId: string, settings: Record<string, unknown>) => {
    const r = await h.api("PATCH", `/api/projects/${projectId}/settings`, settings);
    if (r.status !== 200) throw new Error(`Einstellung: ${r.status}`);
  };
  const review = async (h: Harness, findings: Finding[]) => {
    const claim = (await claimReview(h))!;
    expect((await finishReview(h, claim, { findings })).status).toBe(200);
  };

  it("openFindings: aus = leer; an = wichtige Befunde des jüngsten Reviews; neueres Review ohne Befund schließt; bearbeitet wird nicht erneut offen (auch auf dem Merge-Commit)", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "advise");
    const agent = h.quine.reviewAgent;
    let n = 0;
    const again = (commit: string, findings: Finding[]) => agent.complete({ runId: `run-${(n += 1)}`, taskId: t.id, commit, result: { findings } });
    await review(h, [important(), minor()]);
    expect(await agent.openFindings(t.id, p.id)).toEqual([]); // Einstellung aus
    await setS(h, p.id, { "fix.reviewFirst": true });
    expect(await agent.openFindings(t.id, p.id)).toHaveLength(1);
    expect(await agent.openFindings(t.id, p.id, { fix: true })).toEqual([]); // advise ist kein fix
    await agent.markAddressed(t.id, [important()]);
    expect(await agent.openFindings(t.id, p.id)).toEqual([]);
    // Review auf dem Merge-Commit mit demselben Befund (anders geschrieben): bleibt bearbeitet
    await again(COMMIT("b"), [important({ line: 9, reason: "  test  FEHLT " })]);
    expect(await agent.openFindings(t.id, p.id)).toEqual([]);
    // ein neuer, anderer Befund ist offen; ein noch neueres Review ohne Befund schließt alles
    await again(COMMIT("c"), [important({ reason: "Etwas anderes" })]);
    expect(await agent.openFindings(t.id, p.id)).toHaveLength(1);
    await again(COMMIT("d"), [minor()]);
    expect(await agent.openFindings(t.id, p.id)).toEqual([]);
  });

  it("Grenze erreicht, Befund nie bearbeitet: Hinweis genau einmal je Commit, auch bei wiederholter Auswertung", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "fix");
    await setS(h, p.id, { "fix.reviewFirst": true, "fix.maxRuns": 1 });
    await h.quine.ci.updateTask(t.id, (s) => {
      s.fixRuns = 1;
      s.runsByKind.conflict = 1;
    });
    const claim = (await claimReview(h))!;
    await finishReview(h, claim, { findings: [important()] });
    await h.quine.reviewAgent.complete({ runId: claim.run.id, taskId: t.id, commit: COMMIT("a"), result: { findings: [important()] } });
    const notes = marked(h, "fix").filter((b) => b.includes("von keinem Lauf bearbeitet"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("Läufe: Konflikt 1, CI 0, Review 0");
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
    expect(await h.quine.reviewAgent.limitNote(t.id, p.id)).toContain("von keinem Lauf bearbeitet");
  });

  it("fix.reviewFirst aus: Kommentar bei erreichter Grenze ohne den Zusatz", async () => {
    const h = await setup();
    const { p, t } = await inReview(h, "fix");
    await setS(h, p.id, { "fix.maxRuns": 1 });
    await h.quine.ci.updateTask(t.id, (s) => {
      s.fixRuns = 1;
    });
    await review(h, [important()]);
    const notes = marked(h, "fix").filter((b) => b.includes("Bitte ansehen"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).not.toContain("keinem Lauf");
  });
});

describe("Review-Agent: Delta-Review (review.deltaAfterMerge)", () => {
  const changes = [{ file: "src/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }];
  const SHA_B = COMMIT("b");

  it("noteDeltaHead: nur mit gültigem Ergebnis für den Basis-Kopf; sonst false (dann volles Review)", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise", COMMIT("a"));
    const agent = (h.quine as unknown as { reviewAgent: ReviewAgent }).reviewAgent;
    expect(await agent.noteDeltaHead(t.id, SHA_B, COMMIT("a"), changes)).toBe(false); // noch kein Ergebnis
    await finishReview(h, (await claimReview(h))!, { findings: [] });
    expect(await agent.noteDeltaHead(t.id, SHA_B, COMMIT("c"), changes)).toBe(false); // Basis ungeprüft
    expect(await agent.noteDeltaHead(t.id, SHA_B, COMMIT("a"), changes)).toBe(true);
    expect(await agent.noteDeltaHead(t.id, SHA_B, COMMIT("a"), changes)).toBe(false); // einmal je Kopf
    expect(await agent.deltaFor(t.id, SHA_B)).toEqual({ base: COMMIT("a"), changes });
    expect(await agent.deltaFor(t.id, COMMIT("c"))).toBeUndefined();
  });

  it("Job: der Claim trägt den Delta-Auftrag; Ergebnis mit mode delta, Kommentar „Delta-Review“, Befunde der Basis bleiben offen", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise", COMMIT("a"));
    await finishReview(h, (await claimReview(h))!, { findings: [important({ reason: "Basis-Befund" })] });
    const agent = h.quine.reviewAgent;
    await agent.noteDeltaHead(t.id, SHA_B, COMMIT("a"), changes);
    const claim = await claimReview(h);
    expect(claim?.review).toMatchObject({ headSha: SHA_B, delta: { base: COMMIT("a"), changes } });
    expect(await agent.deltaFor(t.id, SHA_B)).toBeUndefined(); // vergeben
    const done = await finishReview(h, claim!, { findings: [minor({ reason: "Delta-Befund" })] });
    expect(done.status).toBe(200);
    const stored = await agent.resultOf(claim!.run.id);
    expect(stored).toMatchObject({ mode: "delta", baseCommit: COMMIT("a"), commit: SHA_B });
    expect(stored?.findings.map((f) => f.reason)).toEqual(["Delta-Befund"]); // gespeichert wird nur das eigene Ergebnis
    const effective = await agent.reviewFor(t.id, SHA_B);
    expect(effective?.findings.map((f) => f.reason).sort()).toEqual(["Basis-Befund", "Delta-Befund"]);
    expect((await agent.latestFor(t.id))?.findings).toHaveLength(2);
    const text = comments(h).at(-1) ?? "";
    expect(text).toContain("Delta-Review des Agenten");
    expect(text).toContain("Delta-Befund");
    expect(text).not.toContain("Basis-Befund");
  });

  it("commentText mit Basis nennt das Delta-Review", () => {
    expect(commentText(COMMIT("b"), { findings: [] }, false, COMMIT("a"))).toContain("Delta-Review des Agenten");
    expect(commentText(COMMIT("b"), { findings: [] })).toContain("Review des Agenten (Commit");
  });

  it("gescheiterter Delta-Job (Worker-Fehler): volles Review wird vorgemerkt", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise", COMMIT("a"));
    await finishReview(h, (await claimReview(h))!, { findings: [] });
    await h.quine.reviewAgent.noteDeltaHead(t.id, SHA_B, COMMIT("a"), changes);
    const claim = await claimReview(h);
    const r = await h.worker(`/jobs/${claim!.job.id}/fail`, { lockToken: claim!.job.lockToken, error: "Agent abgestürzt", retry: false });
    expect(r.status).toBe(200);
    expect(await h.quine.reviewAgent.pendingCommit(t.id)).toBe(SHA_B);
    const again = await claimReview(h);
    expect(again?.review).toMatchObject({ headSha: SHA_B });
    expect(again?.review?.delta).toBeUndefined();
  });
});

describe("Review-Agent: Übernahme gilt als gültiges Review (markReviewedUnchanged)", () => {
  const changes = [{ file: "src/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }];

  it("saubere Übernahme (Vermerk, keine Befunde) ist gültig; ein Konflikt-Merge danach wird zum Delta-Review", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise", COMMIT("a"));
    await finishReview(h, (await claimReview(h))!, { findings: [] });
    const agent = h.quine.reviewAgent;
    expect(await agent.markReviewedUnchanged(t.id, COMMIT("b"), COMMIT("a"))).toBe(true);
    const taken = await agent.reviewFor(t.id, COMMIT("b"));
    expect(taken?.notice).toBeDefined();
    expect(taken?.findings).toHaveLength(0);
    expect(taken && isInvalidReview(taken)).toBe(false);
    expect(await agent.noteDeltaHead(t.id, COMMIT("c"), COMMIT("b"), changes)).toBe(true);
    expect((await agent.deltaFor(t.id, COMMIT("c")))?.base).toBe(COMMIT("b"));
  });

  it("ein echtes ungültiges Review (Hinweis ohne Befunde) bleibt ungültig und wird nicht übernommen", async () => {
    const h = await setup();
    const { t } = await inReview(h, "advise", COMMIT("a"));
    await finishReview(h, (await claimReview(h))!, { findings: [], notice: "Datei fehlte" });
    const agent = h.quine.reviewAgent;
    const own = await agent.reviewFor(t.id, COMMIT("a"));
    expect(own && isInvalidReview(own)).toBe(true);
    expect(await agent.noteDeltaHead(t.id, COMMIT("b"), COMMIT("a"), changes)).toBe(false);
    await agent.markReviewedUnchanged(t.id, COMMIT("b"), COMMIT("a"));
    expect(await agent.reviewFor(t.id, COMMIT("b"))).toBeUndefined();
  });

  it("isInvalidReview: Hinweis ohne Befunde ungültig, mit Befunden oder als Übernahme gültig", () => {
    expect(isInvalidReview({ notice: "x", findings: [] })).toBe(true);
    expect(isInvalidReview({ notice: "x", findings: [], adopted: true })).toBe(false);
    expect(isInvalidReview({ findings: [] })).toBe(false);
  });
});

describe("Review-Agent: review.waitForCi (reviewCommit, noteCi)", () => {
  const T0 = Date.parse("2026-12-08T10:00:00Z");
  const task = { id: "t1", projectId: "p1", status: "in-review" } as never;
  interface Opts {
    mode?: string;
    minutes?: number;
    repair?: boolean;
    members?: { repoId: string; headSha: string }[];
  }
  /** Agent mit Fake-Uhr (`clock.ms`), festen Einstellungen und einer Stub-CI, die `repair` als „Reparatur erwartet“ meldet */
  const make = (o: Opts = {}) => {
    const clock = { ms: T0 };
    const agent = new ReviewAgent({
      uow: { read: { tasks: { get: async () => ({ id: "t1", projectId: "p1", status: "in-review" }) } } } as never,
      settings: { resolve: (def: { key: string }) => ({ value: def.key === "review.waitForCi" ? (o.mode ?? "off") : def.key === "review.waitForCiMinutes" ? (o.minutes ?? 30) : "advise", source: "default" }) } as never,
      scm: {} as never,
      dataDir: tempDir(),
      now: () => new Date(clock.ms),
      log: silentLogger,
      ...(o.members ? { prGroups: { get: async () => ({ members: o.members!.map((m, i) => ({ ...m, mergeOrder: i, scmPlugin: "x", repoUrl: "u", number: i + 1, base: "main" })) }) } as never } : {}),
    });
    agent.setFixes({ repairExpected: async () => o.repair ?? true } as never);
    return { agent, clock };
  };
  const min = (n: number): number => n * 60_000;

  it("off (Standard): wie pendingCommit, auch bei laufender CI", async () => {
    const { agent } = make();
    await agent.notePush("t1", COMMIT("a"));
    agent.noteCi("t1", COMMIT("a"), undefined, "running");
    expect(await agent.reviewCommit(task)).toBe(COMMIT("a"));
  });

  it("done: wartet bei laufender CI, gibt bei fertiger auch roter CI frei", async () => {
    const { agent } = make({ mode: "done" });
    await agent.notePush("t1", COMMIT("a"));
    agent.noteCi("t1", COMMIT("a"), undefined, "running");
    expect(await agent.reviewCommit(task)).toBeUndefined();
    agent.noteCi("t1", COMMIT("a"), undefined, "done", ["test"]);
    expect(await agent.reviewCommit(task)).toBe(COMMIT("a"));
    expect(agent.takeNotFinished("t1", COMMIT("a"))).toBe(false);
  });

  it("Zeitgrenze: nach review.waitForCiMinutes frei, mit Vermerk „nicht fertig“ (einmal abfragbar)", async () => {
    const { agent, clock } = make({ mode: "done", minutes: 20 });
    await agent.notePush("t1", COMMIT("a"));
    agent.noteCi("t1", COMMIT("a"), undefined, "running");
    clock.ms = T0 + min(19);
    expect(await agent.reviewCommit(task)).toBeUndefined();
    clock.ms = T0 + min(20);
    expect(await agent.reviewCommit(task)).toBe(COMMIT("a"));
    expect(agent.takeNotFinished("t1", COMMIT("a"))).toBe(true);
    expect(agent.takeNotFinished("t1", COMMIT("a"))).toBe(false);
  });

  it("green: rote CI sperrt (Reparatur erwartet), grüner Kopf gibt frei", async () => {
    const { agent } = make({ mode: "green" });
    await agent.notePush("t1", COMMIT("a"));
    agent.noteCi("t1", COMMIT("a"), undefined, "done", ["test"]);
    expect(await agent.reviewCommit(task)).toBeUndefined();
    // die Reparatur pusht einen neuen Kopf: er ersetzt den gesperrten Commit
    await agent.notePush("t1", COMMIT("b"));
    expect(await agent.pendingCommit("t1")).toBe(COMMIT("b"));
    agent.noteCi("t1", COMMIT("b"), undefined, "running");
    expect(await agent.reviewCommit(task)).toBeUndefined();
    agent.noteCi("t1", COMMIT("b"), undefined, "done");
    expect(await agent.reviewCommit(task)).toBe(COMMIT("b"));
  });

  it("green + rot, aber keine Reparatur mehr erwartet (Auflöser): frei ohne Vermerk", async () => {
    const { agent } = make({ mode: "green", repair: false });
    await agent.notePush("t1", COMMIT("a"));
    agent.noteCi("t1", COMMIT("a"), undefined, "done", ["test"]);
    expect(await agent.reviewCommit(task)).toBe(COMMIT("a"));
    expect(agent.takeNotFinished("t1", COMMIT("a"))).toBe(false);
  });

  it("keine Checks: wartet nur die Schonfrist von 2 Minuten (auch ohne jede Meldung)", async () => {
    const { agent, clock } = make({ mode: "done" });
    await agent.notePush("t1", COMMIT("a"));
    agent.noteCi("t1", COMMIT("a"), undefined, "none");
    expect(await agent.reviewCommit(task)).toBeUndefined();
    clock.ms = T0 + min(2);
    expect(await agent.reviewCommit(task)).toBe(COMMIT("a"));
    expect(agent.takeNotFinished("t1", COMMIT("a"))).toBe(false);
    const other = make({ mode: "green" });
    await other.agent.notePush("t1", COMMIT("a"));
    expect(await other.agent.reviewCommit(task)).toBeUndefined();
    other.clock.ms = T0 + min(2);
    expect(await other.agent.reviewCommit(task)).toBe(COMMIT("a"));
  });

  it("älterer Zustand ohne pendingAt: sofort frei", async () => {
    const { agent } = make({ mode: "done" });
    await agent.notePush("t1", COMMIT("a"));
    const file = (agent as unknown as { file: string }).file;
    const state = JSON.parse(readFileSync(file, "utf8"));
    delete state.tasks.t1.pendingAt;
    writeFileSync(file, JSON.stringify(state));
    const fresh = new ReviewAgent((agent as unknown as { deps: ConstructorParameters<typeof ReviewAgent>[0] }).deps);
    agent.noteCi("t1", COMMIT("a"), undefined, "running");
    expect(await fresh.reviewCommit(task)).toBe(COMMIT("a"));
  });

  it("Neustart: unbekannter CI-Stand wartet die Schonfrist neu ab Prozessstart, nicht ab der Vormerkung", async () => {
    const { agent, clock } = make({ mode: "done" });
    await agent.notePush("t1", COMMIT("a"));
    clock.ms = T0 + min(10); // lange nach der Vormerkung: Neustart
    const fresh = new ReviewAgent((agent as unknown as { deps: ConstructorParameters<typeof ReviewAgent>[0] }).deps);
    expect(await fresh.reviewCommit(task)).toBeUndefined();
    fresh.noteCi("t1", COMMIT("a"), undefined, "running");
    clock.ms = T0 + min(11);
    expect(await fresh.reviewCommit(task)).toBeUndefined();
    const other = new ReviewAgent((agent as unknown as { deps: ConstructorParameters<typeof ReviewAgent>[0] }).deps);
    clock.ms = T0 + min(12) + 1;
    expect(await other.reviewCommit(task)).toBeUndefined();
    clock.ms = T0 + min(14) + 1;
    expect(await other.reviewCommit(task)).toBe(COMMIT("a"));
  });

  it("noteForeignHead merkt pendingAt wie notePush", async () => {
    const { agent } = make({ mode: "done" });
    expect(await agent.noteForeignHead("t1", COMMIT("a"))).toBe(true);
    agent.noteCi("t1", COMMIT("a"), undefined, "running");
    expect(await agent.reviewCommit(task)).toBeUndefined();
  });

  describe("PR-Gruppe", () => {
    const members = [
      { repoId: "api", headSha: COMMIT("a") },
      { repoId: "web", headSha: COMMIT("b") },
    ];

    it("alle Köpfe müssen fertig sein", async () => {
      const { agent } = make({ mode: "done", members });
      await agent.notePush("t1", COMMIT("a"));
      agent.noteCi("t1", COMMIT("a"), "api", "done");
      agent.noteCi("t1", COMMIT("b"), "web", "running");
      expect(await agent.reviewCommit(task)).toBeUndefined();
      agent.noteCi("t1", COMMIT("b"), "web", "done");
      expect(await agent.reviewCommit(task)).toBe(COMMIT("a"));
    });

    it("ein Mitglied ohne Checks wartet nach der Schonfrist nicht", async () => {
      const { agent, clock } = make({ mode: "done", members });
      await agent.notePush("t1", COMMIT("a"));
      agent.noteCi("t1", COMMIT("a"), "api", "done");
      agent.noteCi("t1", COMMIT("b"), "web", "none");
      expect(await agent.reviewCommit(task)).toBeUndefined();
      clock.ms = T0 + min(2);
      expect(await agent.reviewCommit(task)).toBe(COMMIT("a"));
    });

    it("green: ein rotes Mitglied sperrt, die Obergrenze gilt für die ganze Gruppe", async () => {
      const { agent, clock } = make({ mode: "green", members, minutes: 10 });
      await agent.notePush("t1", COMMIT("a"));
      agent.noteCi("t1", COMMIT("a"), "api", "done");
      agent.noteCi("t1", COMMIT("b"), "web", "done", ["lint"]);
      expect(await agent.reviewCommit(task)).toBeUndefined();
      clock.ms = T0 + min(10);
      expect(await agent.reviewCommit(task)).toBe(COMMIT("a"));
      expect(agent.takeNotFinished("t1", COMMIT("a"))).toBe(true);
    });
  });
});
