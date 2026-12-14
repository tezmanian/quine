import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MISSING_GRACE_MINUTES, QualityScorecard, evaluateAll, evaluateCheck, healthOf, parseMeasures, type Measure } from "../src/quality-scorecard.js";
import { QualityStore } from "../src/quality-store.js";
import { silentLogger } from "../src/log.js";

const OPTS = { tolerance: 0, maxGrowthPercent: 5 };
const ok = (id: Measure["id"], value?: number, items?: string[]): Measure => ({ id, state: "ok", ...(value !== undefined ? { value } : {}), ...(items ? { items } : {}) });

describe("Regeln je Prüfung", () => {
  it("Abdeckung: gleich = grün, gesunken = rot, Toleranz, Bericht fehlt = übersprungen", () => {
    expect(evaluateCheck("coverage", ok("coverage", 80), ok("coverage", 80), OPTS)).toMatchObject({ status: "green", value: 80, previous: 80 });
    expect(evaluateCheck("coverage", ok("coverage", 79.5), ok("coverage", 80), OPTS)).toMatchObject({ status: "red", previous: 80, value: 79.5 });
    expect(evaluateCheck("coverage", ok("coverage", 79.5), ok("coverage", 80), { ...OPTS, tolerance: 5 }).status).toBe("green");
    expect(evaluateCheck("coverage", { id: "coverage", state: "skipped", detail: "kein Bericht" }, ok("coverage", 80), OPTS).status).toBe("skipped");
  });

  it("Lint: mehr Warnungen = rot, weniger oder gleich = grün", () => {
    expect(evaluateCheck("lint", ok("lint", 6), ok("lint", 5), OPTS)).toMatchObject({ status: "red", value: 6, previous: 5 });
    expect(evaluateCheck("lint", ok("lint", 4), ok("lint", 5), OPTS).status).toBe("green");
    expect(evaluateCheck("lint", ok("lint", 5), ok("lint", 5), OPTS).status).toBe("green");
  });

  it("Bundle: über der Schwelle = rot, darunter grün", () => {
    expect(evaluateCheck("bundle", ok("bundle", 1060), ok("bundle", 1000), OPTS).status).toBe("red");
    expect(evaluateCheck("bundle", ok("bundle", 1050), ok("bundle", 1000), OPTS).status).toBe("green");
    expect(evaluateCheck("bundle", ok("bundle", 900), ok("bundle", 1000), OPTS).status).toBe("green");
  });

  it("Audit: nur neue Befunde sind rot", () => {
    const prev = ok("audit", 1, ["lodash:GHSA-1:high"]);
    expect(evaluateCheck("audit", ok("audit", 1, ["lodash:GHSA-1:high"]), prev, OPTS).status).toBe("green");
    const red = evaluateCheck("audit", ok("audit", 2, ["lodash:GHSA-1:high", "x:GHSA-2:low"]), prev, OPTS);
    expect(red).toMatchObject({ status: "red", value: 2, previous: 1 });
    expect(red.detail).toContain("x:GHSA-2:low");
    expect(evaluateCheck("audit", ok("audit", 0, []), prev, OPTS).status).toBe("green");
  });

  it("Doku: geänderte Pakete ohne SPEC/ARCHITECTURE = rot, mit = grün, ohne Pakete (nur Tests) = übersprungen", () => {
    expect(evaluateCheck("docs", ok("docs", 0, ["apps/web"]), undefined, OPTS).status).toBe("red");
    expect(evaluateCheck("docs", ok("docs", 1, ["apps/web"]), undefined, OPTS).status).toBe("green");
    expect(evaluateCheck("docs", ok("docs", 0, []), undefined, OPTS)).toMatchObject({ status: "skipped", detail: "keine Verhaltensänderung" });
  });

  it("Doku: behaviorChange false und keine öffentliche Oberfläche = übersprungen; sonst gelb wie bisher", () => {
    const withSurface = (surface?: string[]): Measure => ({ ...ok("docs", 0, ["apps/server"]), ...(surface ? { surface } : {}) });
    expect(evaluateCheck("docs", withSurface([]), undefined, { ...OPTS, behaviorChange: false })).toMatchObject({ status: "skipped", detail: "keine Verhaltensänderung" });
    const settings = evaluateCheck("docs", withSurface(["apps/server/src/settings.ts"]), undefined, { ...OPTS, behaviorChange: false });
    expect(settings.status).toBe("red");
    expect(settings.detail).toContain("apps/server/src/settings.ts");
    expect(evaluateCheck("docs", withSurface(), undefined, { ...OPTS, behaviorChange: false }).status).toBe("red"); // alter Worker
    expect(evaluateCheck("docs", withSurface([]), undefined, { ...OPTS, behaviorChange: true }).status).toBe("red");
    expect(evaluateCheck("docs", withSurface([]), undefined, OPTS).status).toBe("red");
    expect(evaluateCheck("docs", { ...ok("docs", 1, ["apps/server"]), surface: [] }, undefined, { ...OPTS, behaviorChange: false }).status).toBe("green");
  });

  it("healthOf zählt die übersprungene Doku-Prüfung nicht mit", () => {
    expect(healthOf([{ status: "green" }, { status: "skipped" }])).toBe(100);
  });

  it("ohne Vergleichswert von main: übersprungen; Fehler der Prüfung: rot", () => {
    expect(evaluateCheck("lint", ok("lint", 3), undefined, OPTS)).toMatchObject({ status: "skipped", value: 3 });
    expect(evaluateCheck("lint", { id: "lint", state: "error", detail: "Zeitgrenze" }, ok("lint", 1), OPTS)).toMatchObject({ status: "red", detail: "Zeitgrenze" });
  });

  it("Gesundheitswert: grün / (grün + rot), übersprungene zählen nicht", () => {
    expect(healthOf([{ status: "green" }, { status: "red" }, { status: "skipped" }, { status: "green" }])).toBe(67);
    expect(healthOf([{ status: "skipped" }])).toBeUndefined();
  });

  it("evaluateAll klemmt docs auf höchstens warn; parseMeasures lässt Unbekanntes aus", () => {
    const levels = { coverage: "warn", lint: "warn", bundle: "warn", audit: "warn", docs: "block" } as const;
    expect(evaluateAll([ok("docs", 0, ["apps/x"])], undefined, levels, OPTS)[0]).toMatchObject({ id: "docs", level: "warn", status: "red" });
    expect(parseMeasures([{ id: "lint", state: "ok", value: 1 }, { id: "neu", state: "ok" }, 5, { id: "lint", state: "ok", value: 2 }])).toHaveLength(1);
    expect(parseMeasures("x")).toEqual([]);
  });
});

async function setup(values: Record<string, unknown> = {}, approvedPlanId?: (taskId: string) => Promise<string | undefined>) {
  const dataDir = await mkdtemp(join(tmpdir(), "quality-"));
  let now = new Date("2026-12-12T10:00:00Z");
  const store = new QualityStore({ dataDir, log: silentLogger, now: () => now });
  const comment = vi.fn(async () => undefined);
  const settings = { resolve: (d: { key: string; default: unknown }) => ({ value: d.key in values ? values[d.key] : d.default }) };
  const q = new QualityScorecard({ store, settings: settings as never, scm: { get: () => ({ scm: { comment } as never }) }, now: () => now, log: silentLogger, ...(approvedPlanId ? { approvedPlanId } : {}) });
  return { q, store, comment, advance: (ms: number) => (now = new Date(now.getTime() + ms)), dataDir };
}
const info = { taskId: "t1", projectId: "p1" };
const task = { id: "t1" } as never;
const project = { id: "p1", scmPlugin: "x", repoUrl: "u" } as never;

describe("QualityScorecard", () => {
  it("aus (Standard): nimmt nichts an, blockiert nie, schreibt keine Datei", async () => {
    const { q, store } = await setup();
    expect(await q.accept(info, { headSha: "a1", checks: [ok("lint", 1)] })).toEqual({ accepted: 0 });
    expect(await q.blockerFor("t1", "p1", "a1")).toBeUndefined();
    expect(await q.viewOf("t1", "p1")).toBeUndefined();
    expect(await store.result("t1", "a1")).toBeUndefined();
  });

  it("vergleicht gegen den Stand von main (Merge bucht die Basis) und blockiert bei Stufe block", async () => {
    const { q } = await setup({ "quality.scorecard": true, "quality.lint.level": "block" });
    await q.accept(info, { headSha: "h0", checks: [ok("lint", 5)] });
    expect((await q.viewOf("t1", "p1"))?.checks[0]).toMatchObject({ status: "skipped" }); // noch kein main-Stand
    await q.onMerged("t1", "p1", "h0");
    await q.accept({ taskId: "t2", projectId: "p1" }, { headSha: "h1", checks: [ok("lint", 7)] });
    expect((await q.viewOf("t2", "p1"))?.checks[0]).toMatchObject({ status: "red", value: 7, previous: 5, level: "block" });
    expect(await q.blockerFor("t2", "p1", "h1")).toMatchObject({ code: "quality-block" });
    await q.accept({ taskId: "t3", projectId: "p1" }, { headSha: "h2", checks: [ok("lint", 5)] });
    expect(await q.blockerFor("t3", "p1", "h2")).toBeUndefined();
  });

  it("onMerged bucht nur die Werte des genannten Kopfs; ohne Kopf das jüngste Ergebnis der Aufgabe", async () => {
    const { q, store } = await setup({ "quality.scorecard": true });
    await q.accept(info, { headSha: "h0", checks: [ok("lint", 5)] });
    await q.accept(info, { headSha: "h1", checks: [ok("lint", 9)] });
    await q.onMerged("t1", "p1", "hX"); // kein Ergebnis für diesen Kopf
    expect(await store.latestBaseline("p1")).toBeUndefined();
    await q.onMerged("t1", "p1", "h0"); // nicht der jüngste, aber der gemergte
    expect((await store.latestBaseline("p1"))?.sha).toBe("h0");
    await q.onMerged("t1", "p1"); // beobachteter Merge: Kopf unbekannt ⇒ jüngstes Ergebnis
    expect((await store.latestBaseline("p1"))?.sha).toBe("h1");
  });

  it("onMerged ohne Kopf und ohne Ergebnis lässt den Stand leer", async () => {
    const { q, store } = await setup({ "quality.scorecard": true });
    await q.onMerged("t1", "p1");
    expect(await store.latestBaseline("p1")).toBeUndefined();
  });

  it("Basis vom Worker: nur ohne Stand von main, und der Vergleich nutzt sie", async () => {
    const { q, store } = await setup({ "quality.scorecard": true });
    expect(await q.baselineNeeded("p1")).toBe(true);
    await q.accept(info, { headSha: "h1", checks: [ok("lint", 7)], baseline: { sha: "b0", checks: [ok("lint", 5)] } });
    expect((await store.latestBaseline("p1"))?.sha).toBe("b0");
    expect((await q.viewOf("t1", "p1"))?.checks[0]).toMatchObject({ status: "red", value: 7, previous: 5 });
    expect(await q.baselineNeeded("p1")).toBe(false);
    await q.accept({ taskId: "t2", projectId: "p1" }, { headSha: "h2", checks: [ok("lint", 7)], baseline: { sha: "b1", checks: [ok("lint", 99)] } });
    expect((await store.latestBaseline("p1"))?.sha).toBe("b0");
  });

  it("warn und info blockieren nie", async () => {
    const { q } = await setup({ "quality.scorecard": true, "quality.lint.level": "warn", "quality.coverage.level": "info" });
    await q.accept(info, { headSha: "h0", checks: [ok("lint", 5), ok("coverage", 90)] });
    await q.onMerged("t1", "p1", "h0");
    await q.accept({ taskId: "t2", projectId: "p1" }, { headSha: "h1", checks: [ok("lint", 9), ok("coverage", 10)] });
    expect((await q.viewOf("t2", "p1"))?.checks.map((c) => c.status)).toEqual(["red", "red"]);
    expect(await q.blockerFor("t2", "p1", "h1")).toBeUndefined();
  });

  it("fehlendes Ergebnis: quality-missing, nach Zeitgrenze plus Puffer nicht mehr blockierend", async () => {
    const { q, advance } = await setup({ "quality.scorecard": true, "quality.timeoutMinutes": 5 });
    expect(await q.blockerFor("t1", "p1", "h9")).toMatchObject({ code: "quality-missing" });
    advance((5 + MISSING_GRACE_MINUTES) * 60_000 - 1000);
    expect(await q.blockerFor("t1", "p1", "h9")).toMatchObject({ code: "quality-missing" });
    advance(2000);
    expect(await q.blockerFor("t1", "p1", "h9")).toBeUndefined();
  });

  it("kommentiert je Kopf einmal; Fehler beim Kommentieren wirft nicht", async () => {
    const { q, comment } = await setup({ "quality.scorecard": true });
    await q.accept(info, { headSha: "h0abcdef012345", checks: [ok("lint", 1)] });
    await q.comment(task, project, 7);
    await q.comment(task, project, 7);
    expect(comment).toHaveBeenCalledTimes(1);
    expect(String((comment.mock.calls[0] as unknown[])[2])).toContain("<!-- quine:quality task=t1 -->");
    await q.accept(info, { headSha: "h1abcdef012345", checks: [ok("lint", 1)] });
    comment.mockRejectedValueOnce(new Error("boom"));
    await expect(q.comment(task, project, 7)).resolves.toBeUndefined();
  });

  it("Doku: das Flag des freigegebenen Plans gilt (Speicher je Plan-ID, fehlend = bisheriges Verhalten)", async () => {
    const { q, store } = await setup({ "quality.scorecard": true }, async (t) => (t === "t1" ? "plan-b" : undefined));
    const measure = (surface: string[]): Measure => ({ ...ok("docs", 0, ["apps/server"]), surface });
    const docs = async (head: string, surface: string[]) => (await q.accept(info, { headSha: head, checks: [measure(surface)] }), (await store.result("t1", head))?.checks[0]);
    expect(await docs("h0", [])).toMatchObject({ status: "red" }); // kein Flag
    await q.recordPlanFlag("t1", "plan-a", true);
    await q.recordPlanFlag("t1", "plan-b", false);
    await q.recordPlanFlag("t1", "plan-c", undefined);
    expect(await store.planFlag("plan-c")).toBeUndefined();
    expect(await docs("h1", [])).toMatchObject({ status: "skipped", detail: "keine Verhaltensänderung", level: "warn" });
    expect(await docs("h2", ["apps/server/src/settings.ts"])).toMatchObject({ status: "red", level: "warn" });
    // anderer Plan freigegeben: dessen Flag zählt
    const other = await setup({ "quality.scorecard": true }, async () => "plan-a");
    await other.q.recordPlanFlag("t1", "plan-a", true);
    await other.q.accept(info, { headSha: "h3", checks: [measure([])] });
    expect((await other.store.result("t1", "h3"))?.checks[0]).toMatchObject({ status: "red" });
  });

  it("Plan-Flags: je Aufgabe begrenzt, nach dem Merge vergessen", async () => {
    const { q, store } = await setup({ "quality.scorecard": true });
    for (let i = 0; i < 12; i++) await store.setPlanFlag(`p${i}`, "t1", false);
    expect(await store.planFlag("p0")).toBeUndefined();
    expect(await store.planFlag("p11")).toBe(false);
    await q.accept(info, { headSha: "h0", checks: [ok("lint", 1)] });
    await q.onMerged("t1", "p1", "h0");
    expect(await store.planFlag("p11")).toBeUndefined();
  });

  it("Plan-Flags: onMerged räumt auch bei ausgeschalteter Scorecard und ohne Ergebnis auf; forgetTask nur die genannte Aufgabe", async () => {
    const { q, store } = await setup({});
    await store.setPlanFlag("a1", "t1", false);
    await store.setPlanFlag("b1", "t2", true);
    await q.onMerged("t1", "p1", "h0");
    expect(await store.planFlag("a1")).toBeUndefined();
    expect(await store.planFlag("b1")).toBe(true);
    await q.forgetTask("t2");
    expect(await store.planFlag("b1")).toBeUndefined();
  });

  it("Plan-Flags: Gesamtgrenze verwirft die ältesten", async () => {
    const { store } = await setup({ "quality.scorecard": true });
    for (let i = 0; i < 205; i++) await store.setPlanFlag(`p${i}`, `t${i}`, false);
    expect(await store.planFlag("p0")).toBeUndefined();
    expect(await store.planFlag("p4")).toBeUndefined();
    expect(await store.planFlag("p5")).toBe(false);
    expect(await store.planFlag("p204")).toBe(false);
  });

  it("Verlauf: Punkt je Tag mit Gesundheitswert", async () => {
    const { q } = await setup({ "quality.scorecard": true });
    await q.accept(info, { headSha: "h0", checks: [ok("lint", 1), ok("docs", 0, ["apps/x"])] });
    await q.onMerged("t1", "p1", "h0");
    await q.accept({ taskId: "t2", projectId: "p1" }, { headSha: "h1", checks: [ok("lint", 1), ok("docs", 1, ["apps/x"])] });
    const h = await q.projectHistory("p1");
    expect(h.enabled).toBe(true);
    expect(h.days).toHaveLength(1);
    expect(h.current).toBe(h.days[0]?.health);
  });
});
