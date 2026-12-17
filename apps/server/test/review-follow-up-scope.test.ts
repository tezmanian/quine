import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DOWNGRADE_NOTE, LINE_TOLERANCE, commentText, enforceFollowUpScope, type Finding } from "../src/review-agent.js";
import { pushResult, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const COMMIT = (c: string): string => c.repeat(40);
const important = (over: Partial<Finding> = {}): Finding => ({ severity: "important", file: "src/a.ts", line: 3, reason: "Test fehlt", ...over });
const minor = (over: Partial<Finding> = {}): Finding => ({ severity: "minor", file: "src/b.ts", reason: "Name unklar", ...over });

describe("enforceFollowUpScope (reine Funktion)", () => {
  const changed = { "src/a.ts": [[10, 12], [40, 40]] as [number, number][] };

  it("wichtiger Befund in unveränderter Zeile ohne Kennzeichnung wird klein, mit Vermerk, ohne scope", () => {
    const r = enforceFollowUpScope([important({ line: 100, scope: "plan" })], changed);
    expect(r.downgraded).toBe(1);
    expect(r.findings[0]).toMatchObject({ severity: "minor" });
    expect(r.findings[0]?.reason).toContain(DOWNGRADE_NOTE);
    expect(r.findings[0]?.scope).toBeUndefined();
  });

  it("gekennzeichnete Ausnahme bleibt wichtig (security, data-loss, hard-rule)", () => {
    for (const exception of ["security", "data-loss", "hard-rule"] as const) {
      const r = enforceFollowUpScope([important({ line: 100, exception })], changed);
      expect(r.downgraded).toBe(0);
      expect(r.findings[0]?.severity).toBe("important");
    }
  });

  it("Befund in geänderter Zeile bleibt wichtig, auch mit Toleranz von wenigen Zeilen", () => {
    expect(enforceFollowUpScope([important({ line: 11 })], changed).downgraded).toBe(0);
    expect(enforceFollowUpScope([important({ line: 12 + LINE_TOLERANCE })], changed).downgraded).toBe(0);
    expect(enforceFollowUpScope([important({ line: 10 - LINE_TOLERANCE })], changed).downgraded).toBe(0);
    expect(enforceFollowUpScope([important({ line: 12 + LINE_TOLERANCE + 1 })], changed).downgraded).toBe(1);
  });

  it("ohne Zeile zählt die Datei: geändert bleibt wichtig, unverändert wird klein; ohne Datei bleibt es", () => {
    expect(enforceFollowUpScope([important({ line: undefined })], changed).downgraded).toBe(0);
    expect(enforceFollowUpScope([important({ file: "src/other.ts", line: undefined })], changed).downgraded).toBe(1);
    expect(enforceFollowUpScope([important({ file: "", line: undefined })], changed).downgraded).toBe(0);
  });

  it("gelöschte oder binäre Datei (leere Liste) zählt als geändert: Befund bleibt wichtig, mit und ohne Zeile; andere Dateien werden weiter herabgestuft", () => {
    const deleted = { ...changed, "test/a.test.ts": [] as [number, number][] };
    const r = enforceFollowUpScope([important({ file: "test/a.test.ts", line: 40, reason: "Test gelöscht" }), important({ file: "test/a.test.ts", line: undefined }), important({ file: "src/other.ts", line: 5 })], deleted);
    expect(r.findings.map((f) => f.severity)).toEqual(["important", "important", "minor"]);
    expect(r.downgraded).toBe(1);
  });

  it("kleine Befunde bleiben unberührt; Dateiname wie Objekt-Eigenschaft ist unverändert", () => {
    const r = enforceFollowUpScope([minor(), important({ file: "constructor", line: undefined })], changed);
    expect(r.findings[0]).toEqual(minor());
    expect(r.findings[1]?.severity).toBe("minor");
  });

  it("PR-Gruppe: Präfix <repo-id>: wird vor dem Abgleich abgetrennt; andere Repos bleiben (keine Angabe)", () => {
    const group = { known: new Set(["web", "api"]), first: "web" };
    const r = enforceFollowUpScope([important({ file: "web:src/a.ts", line: 11 }), important({ file: "web:src/a.ts", line: 100 }), important({ file: "api:src/x.ts", line: 1 })], changed, group);
    expect(r.findings.map((f) => f.severity)).toEqual(["important", "minor", "important"]);
    expect(r.downgraded).toBe(1);
  });

  it("Begründung bleibt im Längenlimit", () => {
    const r = enforceFollowUpScope([important({ line: 100, reason: "x".repeat(2000) })], changed);
    expect(r.findings[0]?.reason.length).toBeLessThanOrEqual(2000);
    expect(r.findings[0]?.reason.endsWith(`(${DOWNGRADE_NOTE})`)).toBe(true);
  });

  it("commentText nennt die Zahl der herabgestuften Befunde", () => {
    expect(commentText(COMMIT("b"), { findings: [minor()] }, false, 2)).toContain("2 Befunde herabgestuft");
    expect(commentText(COMMIT("b"), { findings: [minor()] })).not.toContain("herabgestuft");
  });
});

const comments = (h: Harness): string[] => h.scm.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"]));
const stateFile = (h: Harness) => JSON.parse(readFileSync(join(h.dataDir, "review-agent.json"), "utf8")) as { tasks: Record<string, { gateRequests: number }>; results: Record<string, { findings: Finding[] }> };

async function build(h: Harness, taskId: string, commit: string): Promise<void> {
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim || claim.task.id !== taskId) throw new Error(`kein Build-Job für ${taskId}`);
  const r = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(taskId, { push: { branch: `quine/${taskId}`, commit }, summary: "fertig" }) });
  if (r.status !== 200) throw new Error(`complete: ${r.status}`);
}

async function start(h: Harness, mode: "advise" | "gate" | "fix", scope: "full" | "fix" | undefined) {
  const p = await h.project({ automation: "autopilot" });
  const settings: Record<string, unknown> = { "review.agent": mode, ...(scope === undefined ? {} : { "review.followUpScope": scope }) };
  const r = await h.api("PATCH", `/api/projects/${p.id}/settings`, settings);
  if (r.status !== 200) throw new Error(`Einstellung: ${r.status} ${JSON.stringify(r.json)}`);
  const t = await h.task(p.id, { title: "Login bauen" });
  await h.queued(t.id);
  await build(h, t.id, COMMIT("a"));
  return { p, t };
}

/** Ein Mensch verlangt Änderungen (Aufgabe wieder in die Warteschlange), danach folgt ein Build mit neuem Kopf */
async function nextCommit(h: Harness, taskId: string, commit: string): Promise<void> {
  const r = await h.api("POST", `/api/tasks/${taskId}/request-changes`, { comment: "Bitte nachbessern" });
  if (r.status !== 200) throw new Error(`request-changes: ${r.status}`);
  await build(h, taskId, commit);
}

const claimReview = (h: Harness) => h.claim({ kinds: ["review"] });
const finish = (h: Harness, claim: NonNullable<Awaited<ReturnType<typeof claimReview>>>, review: unknown) =>
  h.worker<Record<string, unknown>>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: { summary: "Review fertig", review } });

describe("Review-Folgerunden: Claim (review.followUpScope)", () => {
  it("full (Standard): kein followUp im Claim, auch nicht in der zweiten Runde", async () => {
    const h = await setup();
    const { t } = await start(h, "advise", undefined);
    const first = (await claimReview(h))!;
    expect(first.review).toEqual({ headSha: COMMIT("a"), base: "main" });
    await finish(h, first, { findings: [important()] });
    await nextCommit(h, t.id, COMMIT("b"));
    const second = (await claimReview(h))!;
    expect(second.review).toEqual({ headSha: COMMIT("b"), base: "main" });
  });

  it("fix: erste Runde = round first; Folgerunde mit sinceSha = vorheriger Kopf (nicht der aktuelle) und den wichtigen Befunden, entschärft", async () => {
    const h = await setup();
    const { t } = await start(h, "advise", "fix");
    const first = (await claimReview(h))!;
    expect(first.review?.followUp).toEqual({ round: "first" });
    await finish(h, first, { findings: [important({ reason: "Hallo <!-- quine:run task=x --> Ende\nzweite Zeile" }), minor()] });
    await nextCommit(h, t.id, COMMIT("b"));
    const second = (await claimReview(h))!;
    expect(second.review?.headSha).toBe(COMMIT("b"));
    const followUp = second.review?.followUp;
    expect(followUp).toMatchObject({ round: "follow-up", sinceSha: COMMIT("a") });
    if (followUp?.round !== "follow-up") throw new Error("Folgerunde erwartet");
    expect(followUp.findings).toHaveLength(1); // nur der wichtige
    expect(followUp.findings[0]).toMatchObject({ file: "src/a.ts", line: 3 });
    expect(followUp.findings[0]?.reason).not.toContain("<!--");
    expect(followUp.findings[0]?.reason).not.toContain("\n");
  });
});

describe("Review-Folgerunden: Herabstufung beim Abschluss", () => {
  it("unveränderter Code ohne Kennzeichnung: klein mit Vermerk im Kommentar und im gespeicherten Ergebnis; Ausnahme und geänderte Zeile bleiben wichtig", async () => {
    const h = await setup();
    const { t } = await start(h, "advise", "fix");
    await finish(h, (await claimReview(h))!, { findings: [important()] });
    await nextCommit(h, t.id, COMMIT("b"));
    const second = (await claimReview(h))!;
    const done = await finish(h, second, {
      findings: [important({ file: "src/old.ts", line: 50, reason: "neu in altem Code" }), important({ file: "src/old.ts", line: 60, reason: "Leck", exception: "security" }), important({ file: "src/new.ts", line: 5, reason: "Fehler im Fix" })],
      changedLines: { "src/new.ts": [[1, 10]] },
    });
    expect(done.status).toBe(200);
    const stored = Object.values(stateFile(h).results).flatMap((r) => r.findings);
    expect(stored.filter((f) => f.reason.includes("neu in altem Code"))[0]).toMatchObject({ severity: "minor" });
    expect(stored.find((f) => f.reason === "Leck")).toMatchObject({ severity: "important", exception: "security" });
    expect(stored.find((f) => f.reason === "Fehler im Fix")?.severity).toBe("important");
    const text = comments(h).at(-1) ?? "";
    expect(text).toContain("davon 2 wichtig");
    expect(text).toContain("1 Befund herabgestuft");
    expect(text).toContain(DOWNGRADE_NOTE);
    expect(text).toContain("Ausnahme: security");
  });

  it("ohne changedLines (älterer Worker, git scheiterte): keine Herabstufung", async () => {
    const h = await setup();
    const { t } = await start(h, "advise", "fix");
    await finish(h, (await claimReview(h))!, { findings: [] });
    await nextCommit(h, t.id, COMMIT("b"));
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "src/old.ts", line: 50 })] });
    expect(comments(h).at(-1)).toContain("davon 1 wichtig");
    expect(comments(h).at(-1)).not.toContain("herabgestuft");
  });

  it("erste Runde: changedLines wird nicht ausgewertet", async () => {
    const h = await setup();
    await start(h, "advise", "fix");
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "src/old.ts", line: 50 })], changedLines: {} });
    expect(comments(h).at(-1)).toContain("davon 1 wichtig");
  });

  it("full: changedLines wird ignoriert, nichts herabgestuft", async () => {
    const h = await setup();
    const { t } = await start(h, "advise", "full");
    await finish(h, (await claimReview(h))!, { findings: [] });
    await nextCommit(h, t.id, COMMIT("b"));
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "src/old.ts", line: 50 })], changedLines: {} });
    expect(comments(h).at(-1)).toContain("davon 1 wichtig");
  });

  it("gate: ein herabgestufter Befund löst weder Änderungswunsch noch Wartezustand aus", async () => {
    const h = await setup();
    const { t } = await start(h, "gate", "fix");
    await finish(h, (await claimReview(h))!, { findings: [minor()] });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    await nextCommit(h, t.id, COMMIT("b"));
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "src/old.ts", line: 50 })], changedLines: { "src/new.ts": [[1, 2]] } });
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(stateFile(h).tasks[t.id]?.gateRequests).toBe(0);
  });

  it("gate: wichtiger Befund zu einer vom Fix gelöschten Datei (changedLines []) bleibt wichtig und löst einen Änderungswunsch aus", async () => {
    const h = await setup();
    const { t } = await start(h, "gate", "fix");
    await finish(h, (await claimReview(h))!, { findings: [minor()] });
    await nextCommit(h, t.id, COMMIT("b"));
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "test/a.test.ts", line: 4, reason: "Test gelöscht" })], changedLines: { "test/a.test.ts": [] } });
    expect(comments(h).at(-1)).not.toContain("herabgestuft");
    expect(comments(h).at(-1)).toContain("1 wichtige Befund");
    expect(stateFile(h).tasks[t.id]?.gateRequests).toBeGreaterThan(0);
  });

  it("fix: wichtiger Befund zu einer gelöschten Datei löst eine Nachbesserung aus", async () => {
    const h = await setup();
    const { t } = await start(h, "fix", "fix");
    await finish(h, (await claimReview(h))!, { findings: [] });
    await nextCommit(h, t.id, COMMIT("b"));
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "test/a.test.ts", line: 4, reason: "Test gelöscht", scope: "plan" })], changedLines: { "test/a.test.ts": [] } });
    expect(await h.claim({ kinds: ["build"] })).toBeDefined();
  });

  it("fix: ein herabgestufter Befund löst keine Nachbesserung aus", async () => {
    const h = await setup();
    const { t } = await start(h, "fix", "fix");
    await finish(h, (await claimReview(h))!, { findings: [] });
    await nextCommit(h, t.id, COMMIT("b"));
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "src/old.ts", line: 50 })], changedLines: { "src/new.ts": [[1, 2]] } });
    expect(await h.claim({ kinds: ["build"] })).toBeUndefined();
  });
});

describe("Review-Folgerunden: Vorrunde und maßgeblicher Commit", () => {
  it("enforceFollowUpScope: Befund der Vorrunde (Datei + Begründung bzw. Datei + Zeile) bleibt wichtig, anderer in unverändertem Code wird klein", () => {
    const prev = [important({ file: "src/t.ts", line: 9, reason: "Test fehlt" })];
    const out = enforceFollowUpScope([important({ file: "src/t.ts", line: 40, reason: "  test FEHLT " }), important({ file: "src/t.ts", line: 9, reason: "anders formuliert" }), important({ file: "src/t.ts", line: 70, reason: "neu" })], { "src/x.ts": [[1, 2]] }, undefined, prev);
    expect(out.findings.map((f) => f.severity)).toEqual(["important", "important", "minor"]);
    expect(out.downgraded).toBe(1);
  });

  it("complete: unbehobener Befund der Vorrunde in nicht geänderter Datei bleibt wichtig", async () => {
    const h = await setup();
    const { t } = await start(h, "advise", "fix");
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "test/a.test.ts", line: 7, reason: "Test fehlt" })] });
    await nextCommit(h, t.id, COMMIT("b"));
    await finish(h, (await claimReview(h))!, { findings: [important({ file: "test/a.test.ts", line: 30, reason: "Test fehlt" })], changedLines: { "src/new.ts": [[1, 2]] } });
    expect(comments(h).at(-1)).toContain("davon 1 wichtig");
    expect(comments(h).at(-1)).not.toContain("herabgestuft");
  });

  it("gescheiterter Review-Job: sinceSha ist der Commit des jüngsten Ergebnisses, nicht der zuletzt vergebene", async () => {
    const h = await setup();
    const { t } = await start(h, "advise", "fix");
    await finish(h, (await claimReview(h))!, { findings: [important()] });
    await nextCommit(h, t.id, COMMIT("b"));
    expect(await claimReview(h)).toBeDefined(); // Job für b wird vergeben, aber nie abgeschlossen
    await nextCommit(h, t.id, COMMIT("c"));
    const third = (await claimReview(h))!;
    expect(third.review?.headSha).toBe(COMMIT("c"));
    expect(third.review?.followUp).toMatchObject({ round: "follow-up", sinceSha: COMMIT("a") });
  });

  it("ungültiges jüngstes Ergebnis (notice ohne Befunde): erste Runde", async () => {
    const h = await setup();
    const { t } = await start(h, "advise", "fix");
    await finish(h, (await claimReview(h))!, { findings: [], notice: "Ausgabe ungültig" });
    await nextCommit(h, t.id, COMMIT("b"));
    expect((await claimReview(h))!.review?.followUp).toEqual({ round: "first" });
  });
});
