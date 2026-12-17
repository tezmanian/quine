import { mkdtemp } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parseAudit } from "../src/audit-parsers.js";
import { QualityScorecard, evaluateCheck, parseMeasures, resolveAudit, type Measure } from "../src/quality-scorecard.js";
import { QualityStore } from "../src/quality-store.js";
import { silentLogger } from "../src/log.js";

// Scorecard und Audit-Parser (Entscheidung 0047, Baustein D): Rohausgabe vom Worker, der Server parst mit den gemeinsamen Parsern
const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "audit");
const fixture = (name: string): string => readFileSync(join(dir, name), "utf8");
const OPTS = { tolerance: 0, maxGrowthPercent: 5 };
const raw = (output: string | undefined, extra: Partial<Measure> = {}): Measure => ({ id: "audit", state: "ok", format: "npm-audit", code: 1, ...(output !== undefined ? { output } : {}), ...extra });

async function setup(values: Record<string, unknown> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "quality-audit-"));
  const store = new QualityStore({ dataDir, log: silentLogger, now: () => new Date("2026-12-17T10:00:00Z") });
  const settings = { resolve: (d: { key: string; default: unknown }) => ({ value: d.key in values ? values[d.key] : d.default }) };
  const q = new QualityScorecard({ store, settings: settings as never, scm: { get: () => ({ scm: { comment: vi.fn() } as never }) }, now: () => new Date("2026-12-17T10:00:00Z"), log: silentLogger });
  return { q, store };
}
const info = { taskId: "t1", projectId: "p1" };
const ON = { "quality.scorecard": true };
const auditOf = async (q: QualityScorecard, task = "t1") => (await q.viewOf(task, "p1"))?.checks.find((c) => c.id === "audit");

describe("resolveAudit: Rohausgabe je Format", () => {
  it.each([
    ["npm-audit", "npm-audit.json"],
    ["npm-audit", "pnpm-audit.json"],
    ["composer-audit", "composer-audit.json"],
    ["osv", "osv.json"],
  ] as const)("Format %s, Fixture %s: Schlüssel <paket>:<id>:<schwere>, Exit-Code ≠ 0 ist normal", (format, file) => {
    const output = fixture(file);
    const parsed = parseAudit(format, output);
    if (!parsed.ok) throw new Error(parsed.reason);
    const m = resolveAudit(raw(output, { format, code: 1 }), format);
    expect(m).toMatchObject({ state: "ok", format, value: parsed.findings.length + parsed.dropped });
    expect(m.items?.length).toBeGreaterThan(0);
    for (const key of m.items ?? []) expect(key).toMatch(/^.+:.+:(low|moderate|high|critical)$/);
    expect(m.output).toBeUndefined(); // Rohausgabe wird nie weitergereicht
    expect(m.code).toBeUndefined();
  });

  it("kaputtes JSON, leere Ausgabe, falsches Format und Fehlerbericht: übersprungen mit Grund, nie 0 Befunde", () => {
    for (const output of ["{kaputt", "", "   ", "kein json", fixture("osv.json"), JSON.stringify({ error: { code: "ENOTFOUND" } })]) {
      const m = resolveAudit(raw(output), "npm-audit");
      expect(m.state).toBe("skipped");
      expect(m.value).toBeUndefined();
      expect(m.items).toBeUndefined();
      expect(m.detail).toContain("nicht ausgeführt");
    }
    expect(resolveAudit(raw(fixture("npm-audit.json")), "composer-audit").state).toBe("skipped");
  });

  it("abgeschnittene Ausgabe ist nie eine Befundliste", () => {
    const m = resolveAudit(raw(fixture("npm-audit.json"), { truncated: true }), "npm-audit");
    expect(m).toMatchObject({ state: "skipped" });
    expect(m.detail).toContain("abgeschnitten");
  });

  it("gültiger Bericht ohne Befunde ist 0 Befunde (ok); Alt-Worker nur mit items bleibt unverändert", () => {
    expect(resolveAudit(raw(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} })), "npm-audit")).toMatchObject({ state: "ok", value: 0, items: [] });
    const old: Measure = { id: "audit", state: "ok", value: 1, items: ["x:7:low"] };
    expect(resolveAudit(old, "osv")).toEqual(old);
    expect(resolveAudit({ id: "audit", state: "skipped", detail: "Registry nicht erreichbar" }, "npm-audit")).toEqual({ id: "audit", state: "skipped", detail: "Registry nicht erreichbar" });
    expect(resolveAudit({ id: "lint", state: "ok", value: 3, output: "x" }, "osv")).toEqual({ id: "lint", state: "ok", value: 3 });
  });

  it("mehr als 500 Befunde: Zahl bleibt vollständig, Vermerk im Detail, items höchstens 500", () => {
    const advisories = Object.fromEntries(Array.from({ length: 520 }, (_, i) => [String(i), { id: i, github_advisory_id: `GHSA-${i}`, module_name: `p${i}`, severity: "low", title: `t${i}`, vulnerable_versions: "<1", findings: [{ version: "0.1.0", paths: ["a"] }] }]));
    const m = resolveAudit(raw(JSON.stringify({ advisories })), "npm-audit");
    expect(m.state).toBe("ok");
    expect(m.value).toBe(520);
    expect(m.items).toHaveLength(500);
    expect(m.detail).toContain("20 weitere");
  });
});

describe("Vergleich mit main", () => {
  const items = (...i: string[]): Measure => ({ id: "audit", state: "ok", format: "npm-audit", value: i.length, items: i });

  it("neue Befunde = rot, gleiche = grün, weniger = grün", () => {
    const prev = items("a:G1:high");
    expect(evaluateCheck("audit", items("a:G1:high"), prev, OPTS).status).toBe("green");
    expect(evaluateCheck("audit", items("a:G1:high", "b:G2:low"), prev, OPTS)).toMatchObject({ status: "red", value: 2, previous: 1 });
    expect(evaluateCheck("audit", items(), prev, OPTS).status).toBe("green");
  });

  it("Stand im alten Schlüsselformat (ohne format) oder anderes Format: Neuaufnahme, nicht rot, mit Vermerk", () => {
    const old: Measure = { id: "audit", state: "ok", value: 1, items: ["lodash:1234:high"] };
    const r = evaluateCheck("audit", items("lodash:GHSA-aaaa:high"), old, OPTS);
    expect(r.status).toBe("skipped");
    expect(r.detail).toContain("Schlüsselformat");
    expect(evaluateCheck("audit", { ...items("x:1:low"), format: "osv" }, items("y:2:low"), OPTS).status).toBe("skipped");
    // Alt-Worker gegen alten Stand: wie bisher
    expect(evaluateCheck("audit", old, old, OPTS).status).toBe("green");
    expect(evaluateCheck("audit", { ...old, items: ["lodash:1:high", "n:2:low"] }, old, OPTS).status).toBe("red");
  });

  it("Vermerk zu nicht verglichenen Befunden bleibt im Detail, auch bei grün", () => {
    const r = evaluateCheck("audit", { ...items("a:G1:high"), detail: "20 weitere Befunde nicht einzeln verglichen" }, items("a:G1:high"), OPTS);
    expect(r).toMatchObject({ status: "green", detail: "20 weitere Befunde nicht einzeln verglichen" });
  });
});

describe("QualityScorecard.accept mit Rohausgabe", () => {
  it("liest mit dem Format der Einstellung, bewertet gegen den Stand von main und speichert keine Rohausgabe", async () => {
    const { q, store } = await setup({ ...ON, "quality.audit.format": "composer-audit" });
    const out = fixture("composer-audit.json");
    await q.accept(info, { headSha: "h0", checks: [raw(out, { format: "composer-audit" })] });
    expect(await auditOf(q)).toMatchObject({ status: "skipped", detail: "Kein Vergleichswert von main" });
    await q.onMerged("t1", "p1", "h0");
    const stored = (await store.latestBaseline("p1"))?.measures[0];
    expect(stored).toMatchObject({ format: "composer-audit", state: "ok" });
    expect(JSON.stringify(stored)).not.toContain('"output"');
    await q.accept({ taskId: "t2", projectId: "p1" }, { headSha: "h1", checks: [raw(out, { format: "composer-audit" })] });
    expect(await auditOf(q, "t2")).toMatchObject({ status: "green" });
    const withNew = JSON.parse(out) as { advisories: Record<string, unknown> };
    withNew.advisories["neu/paket"] = [{ advisoryId: "PKSA-neu", packageName: "neu/paket", affectedVersions: "<1", title: "neu", cve: null, severity: "high", sources: [] }];
    await q.accept({ taskId: "t3", projectId: "p1" }, { headSha: "h2", checks: [raw(JSON.stringify(withNew), { format: "composer-audit" })] });
    expect(await auditOf(q, "t3")).toMatchObject({ status: "red", detail: expect.stringContaining("neu/paket:PKSA-neu:high") });
  });

  it("unlesbare Ausgabe ist übersprungen, nie grün und nie 0 Befunde (Standardformat npm-audit)", async () => {
    const { q } = await setup(ON);
    await q.accept(info, { headSha: "h0", checks: [{ id: "audit", state: "ok", output: "{kaputt", code: 1 }] });
    const c = await auditOf(q);
    expect(c).toMatchObject({ status: "skipped" });
    expect(c?.value).toBeUndefined();
    expect(await q.blockerFor("t1", "p1", "h0")).toBeUndefined();
  });

  it("Stand von main aus der Zeit vor quality.audit.format (altes Schlüsselformat) färbt nicht alles rot", async () => {
    const { q, store } = await setup({ ...ON, "quality.audit.level": "block" });
    await store.addBaseline("p1", { sha: "b0", at: "2026-12-01T00:00:00Z", measures: parseMeasures([{ id: "audit", state: "ok", value: 1, items: ["lodash:1234:high"] }]) });
    await q.accept(info, { headSha: "h0", checks: [raw(fixture("pnpm-audit.json"))] });
    const c = await auditOf(q);
    expect(c).toMatchObject({ status: "skipped", level: "block" });
    expect(c?.detail).toContain("Schlüsselformat");
    expect(await q.blockerFor("t1", "p1", "h0")).toBeUndefined();
    // nach dem Merge steht der Stand im neuen Format; danach wird verglichen
    await q.onMerged("t1", "p1", "h0");
    await q.accept({ taskId: "t2", projectId: "p1" }, { headSha: "h1", checks: [raw(fixture("pnpm-audit.json"))] });
    expect(await auditOf(q, "t2")).toMatchObject({ status: "green" });
  });

  it("Alt-Worker nur mit items wird weiter angenommen und verglichen", async () => {
    const { q } = await setup(ON);
    await q.accept(info, { headSha: "h0", checks: [{ id: "audit", state: "ok", value: 1, items: ["x:7:low"] }], baseline: { sha: "b0", checks: [{ id: "audit", state: "ok", value: 0, items: [] }] } });
    expect(await auditOf(q)).toMatchObject({ status: "red", value: 1, previous: 0 });
  });

  it("Baseline vom Worker mit Rohausgabe wird gelesen und ohne Rohausgabe gespeichert", async () => {
    const { q, store } = await setup(ON);
    const out = fixture("npm-audit.json");
    await q.accept(info, { headSha: "h0", checks: [raw(out)], baseline: { sha: "b0", checks: [raw(out)] } });
    expect(await auditOf(q)).toMatchObject({ status: "green" });
    expect(JSON.stringify(await store.latestBaseline("p1"))).not.toContain("output");
  });
});
