import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTOMATION_TYPES,
  AutomationStore,
  Automations,
  MAX_ATTEMPTS,
  MAX_OUTPUT_CHARS,
  RETRY_DELAY_MS,
  automationInputSchema,
  clipOutput,
  rawResultSchema,
  shortCommand,
  type AutomationJob,
} from "../src/automations.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
/** Beispiel-Token nur zur Laufzeit zusammengesetzt (kein Secret im Quelltext) */
const ghToken = (): string => ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const redact = (t: string): string => t.replaceAll(ghToken(), "[geschwärzt]");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PROJECT = "p1";

function make(over: { enabled?: boolean; cap?: number; tickets?: { apply: (input: never) => Promise<unknown>; forget: (p: string, a: string) => Promise<void> } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "quine-automations-"));
  dirs.push(dir);
  const clock = { t: Date.parse("2026-12-16T10:00:00Z") };
  const flags = { enabled: over.enabled ?? true, cap: over.cap ?? 10 };
  const audits: { action: string; result: string; detail?: string | undefined }[] = [];
  const store = new AutomationStore({ dataDir: dir, log: silent });
  const deps = {
    store,
    storage: { projects: { get: async (id: string) => (id === PROJECT ? ({ id } as never) : undefined) } } as never,
    systemTask: async () => ({}) as never,
    audit: { record: async (e: { action: string; result: string; detail?: string }) => void audits.push({ action: e.action, result: e.result, detail: e.detail }) } as never,
    enabled: () => flags.enabled,
    maxTimeoutMinutes: () => flags.cap,
    redact,
    now: () => new Date(clock.t),
    log: silent,
    ...(over.tickets ? { tickets: over.tickets, auditSettings: () => ({ createTickets: true, minSeverity: "high", maxNewTickets: 5, grouping: "finding", labels: [], milestone: "", quineLabel: false }) } : {}),
  };
  const service = new Automations(deps as never);
  return { dir, clock, flags, audits, store, service, deps };
}

const input = (over: Record<string, unknown> = {}) => automationInputSchema.parse({ name: "Audit", type: "audit", trigger: { kind: "schedule", every: "daily" }, command: "pnpm audit --json", format: "npm-audit", ...over });
const raw = (over: Record<string, unknown> = {}) => ({ output: '{"advisories":{}}', exitCode: 0, durationMs: 1200, hints: [], ...over });

describe("Registry und Validierung", () => {
  it("kennt nur den Typ audit mit den Auslösern Zeitplan und nach Merge; kein eingebauter Befehl", () => {
    expect(Object.keys(AUTOMATION_TYPES)).toEqual(["audit"]);
    expect(AUTOMATION_TYPES["audit"]?.triggers).toEqual(["schedule", "after-merge"]);
    expect(AUTOMATION_TYPES["audit"]?.step.env).toBe("none");
    expect(JSON.stringify(AUTOMATION_TYPES)).not.toMatch(/pnpm|composer|pip-audit|osv-scanner/);
    // ohne Befehl ist die Automatisierung ungültig (kein Standardwert)
    expect(automationInputSchema.safeParse({ name: "A", type: "audit", trigger: { kind: "after-merge" }, format: "osv" }).success).toBe(false);
    expect(automationInputSchema.safeParse({ name: "A", type: "audit", trigger: { kind: "after-merge" }, format: "osv", command: "   " }).success).toBe(false);
  });

  it("prüft Namen, Befehl, Zeitlimit, Typ und Auslöser; Standard ist aus", () => {
    expect(input().enabled).toBe(false);
    const bad = (over: Record<string, unknown>): boolean => automationInputSchema.safeParse({ name: "A", type: "audit", trigger: { kind: "after-merge" }, command: "x", format: "osv", ...over }).success;
    expect(bad({})).toBe(true);
    expect(bad({ name: "" })).toBe(false);
    expect(bad({ name: "x".repeat(81) })).toBe(false);
    expect(bad({ command: "x".repeat(1001) })).toBe(false);
    expect(bad({ timeoutMinutes: 0 })).toBe(false);
    expect(bad({ timeoutMinutes: 121 })).toBe(false);
    expect(bad({ type: "licenses" })).toBe(false);
    expect(bad({ trigger: { kind: "schedule", every: "hourly" } })).toBe(false);
    expect(bad({ trigger: { kind: "webhook" } })).toBe(false);
    expect(bad({ format: "freitext" })).toBe(false);
    expect(bad({ extra: 1 })).toBe(false);
  });

  it("lehnt einen Befehl mit Token ab und schwärzt ihn im Audit-Text", async () => {
    const t = make();
    await expect(t.service.create(PROJECT, input({ command: `curl -H "Authorization: ${ghToken()}" x` }), "u1")).rejects.toMatchObject({ status: 400 });
    const created = await t.service.create(PROJECT, input(), "u1");
    await expect(t.service.update(PROJECT, created.id, { command: ghToken() })).rejects.toMatchObject({ status: 400 });
    expect(shortCommand(`run ${ghToken()} ${"y".repeat(200)}`, redact)).not.toContain(ghToken());
    expect(shortCommand("a".repeat(200), redact).length).toBeLessThanOrEqual(81);
  });

  it("404 ohne Projekt, 409 bei doppeltem Namen und bei zu vielen", async () => {
    const t = make();
    await expect(t.service.create("fremd", input(), "u")).rejects.toMatchObject({ status: 404 });
    await t.service.create(PROJECT, input(), "u");
    await expect(t.service.create(PROJECT, input(), "u")).rejects.toMatchObject({ status: 409 });
    for (let i = 0; i < 19; i++) await t.service.create(PROJECT, input({ name: `A${i}` }), "u");
    await expect(t.service.create(PROJECT, input({ name: "zu viel" }), "u")).rejects.toMatchObject({ code: "too_many_automations" });
    // unsichere Projekt-ID erreicht nie das Dateisystem
    await expect(t.store.definitions("../x")).rejects.toMatchObject({ status: 404 });
  });
});

describe("Speicher", () => {
  it("Roundtrip: Definitionen und Läufe liegen in zwei Dateien je Projekt, eine kaputte Datei gilt als leer", async () => {
    const t = make();
    const created = await t.service.create(PROJECT, input({ enabled: true, timeoutMinutes: 7 }), "u1");
    expect(created).toMatchObject({ enabled: true, timeoutMinutes: 7, createdBy: "u1", format: "npm-audit" });
    expect(existsSync(join(t.dir, "projects", PROJECT, "automations.json"))).toBe(true);
    expect(await t.service.list(PROJECT)).toEqual([created]);
    const fresh = new Automations(t.deps as never);
    expect(await fresh.list(PROJECT)).toEqual([created]);
    writeFileSync(join(t.dir, "projects", PROJECT, "automations.json"), "{kaputt");
    expect(await t.service.list(PROJECT)).toEqual([]);
  });

  it("Standard bei Zeitlimit: Wert des Typs; Löschen entfernt Definition, Läufe und Zustand", async () => {
    const t = make();
    const a = await t.service.create(PROJECT, input({ enabled: true }), "u");
    expect(a.timeoutMinutes).toBe(AUTOMATION_TYPES["audit"]?.step.defaultTimeoutMinutes);
    await t.service.requestRun(PROJECT, a.id, "u");
    await t.service.markClaimed(PROJECT, { kind: "automation", automationId: a.id, trigger: "manual" });
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw() });
    expect(await t.service.runs(PROJECT, a.id)).toHaveLength(1);
    await t.service.remove(PROJECT, a.id);
    await expect(t.service.get(PROJECT, a.id)).rejects.toMatchObject({ status: 404 });
    const file = JSON.parse(readFileSync(join(t.dir, "projects", PROJECT, "automation-runs.json"), "utf8")) as { runs: unknown[]; state: Record<string, unknown> };
    expect(file.runs).toEqual([]);
    expect(file.state).toEqual({});
  });
});

describe("Auswertung (Registry) und Kürzung", () => {
  const evaluate = (r: Record<string, unknown>) => AUTOMATION_TYPES["audit"]!.evaluate(rawResultSchema.parse(r), { redact, format: "npm-audit" });

  it("Exit-Code ≠ 0 mit Ausgabe ist normal; ohne Ausgabe ein Fehler; Zeitlimit und Netz sind nicht ausgeführt, nie ok", () => {
    expect(evaluate(raw({ exitCode: 1, output: '{"vulnerabilities":{}}' })).status).toBe("ok");
    expect(evaluate(raw({ exitCode: 2, output: "" }))).toMatchObject({ status: "error" });
    expect(evaluate(raw({ exitCode: null, hints: ["timeout"], output: "teilweise" }))).toMatchObject({ status: "not-run", reason: expect.stringContaining("Zeitlimit") });
    expect(evaluate(raw({ exitCode: 1, hints: ["network"] }))).toMatchObject({ status: "not-run", reason: expect.stringContaining("Netz") });
    expect(evaluate(raw({ exitCode: null }))).toMatchObject({ status: "not-run" });
  });

  it("schwärzt Secrets vor dem Kürzen und kürzt auf das Limit; der Worker-Hinweis truncated bleibt", () => {
    const clipped = clipOutput(`${"x".repeat(MAX_OUTPUT_CHARS - 10)}${ghToken()}${"y".repeat(5000)}`, redact);
    expect(clipped.truncated).toBe(true);
    expect(clipped.text.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS + 20);
    expect(clipped.text).not.toContain(ghToken());
    expect(clipped.text).not.toContain(ghToken().slice(0, 12));
    expect(evaluate(raw({ output: `Fund ${ghToken()}` })).output).not.toContain(ghToken());
    expect(evaluate(raw({ truncated: true })).outputTruncated).toBe(true);
    expect(rawResultSchema.safeParse(raw({ output: "x".repeat(200_001) })).success).toBe(false);
    expect(rawResultSchema.safeParse({ ...raw(), extra: 1 }).success).toBe(false);
  });
});

describe("Ergebnis annehmen", () => {
  async function claimed(t: ReturnType<typeof make>, over: Record<string, unknown> = {}) {
    const a = await t.service.create(PROJECT, input({ enabled: true, ...over }), "u");
    const job = (await t.service.next(PROJECT)) as AutomationJob;
    return { a, job };
  }

  it("Wiederholung desselben Laufs legt keinen zweiten Eintrag an und zählt nicht doppelt", async () => {
    const t = make();
    const a = await t.service.create(PROJECT, input({ enabled: true }), "u");
    await t.service.requestRun(PROJECT, a.id, "u");
    await t.service.markClaimed(PROJECT, { kind: "automation", automationId: a.id, trigger: "manual" });
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw() });
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ exitCode: 9 }) });
    const runs = await t.service.runs(PROJECT, a.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: "r1", status: "ok", trigger: "manual", exitCode: 0 });
    expect(t.audits.filter((x) => x.action === "automation.result")).toHaveLength(1);
  });

  it("unbrauchbare Meldung ist ein Fehlschlag, kein Lauf mit 0 Befunden", async () => {
    const t = make();
    const { a, job } = await claimed(t);
    t.clock.t += 25 * 3_600_000;
    await t.service.markClaimed(PROJECT, (await t.service.next(PROJECT)) ?? job);
    expect(await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: { output: 5 } })).toBeUndefined();
    expect(await t.service.runs(PROJECT, a.id)).toEqual([]);
    expect(t.audits.map((x) => x.action)).toContain("automation.failed");
  });

  it("speichert nie die rohe Ausgabe im Audit-Log", async () => {
    const t = make();
    const a = await t.service.create(PROJECT, input({ enabled: true }), "u");
    await t.service.requestRun(PROJECT, a.id, "u");
    await t.service.markClaimed(PROJECT, { kind: "automation", automationId: a.id, trigger: "manual" });
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ output: `GEHEIMER-AUSGABETEXT ${ghToken()}` }) });
    expect(JSON.stringify(t.audits)).not.toContain("GEHEIMER-AUSGABETEXT");
    expect(JSON.stringify(t.audits)).not.toContain(ghToken());
  });

  it("erfolglose Versuche (nicht ausgeführt) wiederholen zeitbasiert und sind nach MAX_ATTEMPTS abgearbeitet", async () => {
    const t = make();
    const a = await t.service.create(PROJECT, input({ enabled: true, trigger: { kind: "after-merge" } }), "u");
    await t.service.noteMerge(PROJECT);
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const job = (await t.service.next(PROJECT)) as AutomationJob;
      expect(job, `Versuch ${i}`).toMatchObject({ automationId: a.id, trigger: "after-merge" });
      await t.service.markClaimed(PROJECT, job);
      await t.service.complete({ projectId: PROJECT, runId: `r${i}`, automationId: a.id, raw: raw({ exitCode: null, hints: ["network"] }) });
      if (i < MAX_ATTEMPTS) {
        expect(await t.service.next(PROJECT), "wartet").toBeUndefined();
        t.clock.t += RETRY_DELAY_MS;
      }
    }
    expect(await t.service.next(PROJECT)).toBeUndefined();
    t.clock.t += RETRY_DELAY_MS * 10;
    expect(await t.service.next(PROJECT), "abgearbeitet, kein Endlos-Wiederholen").toBeUndefined();
    expect((await t.service.runs(PROJECT, a.id)).map((r) => r.status)).toEqual(["not-run", "not-run", "not-run"]);
  });
});

describe("Typ audit: Befunde und Tickets (Baustein B)", () => {
  const report = (...ids: [string, string][]): string => JSON.stringify({ advisories: Object.fromEntries(ids.map(([id, severity], i) => [String(i), { id: i, module_name: `pkg${i}`, severity, title: "t".repeat(60), github_advisory_id: id, findings: [{ version: "1.0.0", paths: ["a>b"] }] }])) });
  function spy(result: Record<string, unknown> = { created: 1, updated: 0, resolved: 0, overCap: 0, belowMin: 0, notes: [] }) {
    const calls: { findings: { advisoryId: string }[]; dropped: number; runId: string }[] = [];
    const tickets = { apply: async (i: never) => { calls.push(i as never); return result; }, forget: async () => undefined };
    return { calls, tickets };
  }
  async function start(t: ReturnType<typeof make>) {
    const a = await t.service.create(PROJECT, input({ enabled: true }), "u");
    await t.service.requestRun(PROJECT, a.id, "u");
    await t.service.markClaimed(PROJECT, { kind: "automation", automationId: a.id, trigger: "manual" });
    return a;
  }

  it("Exit-Code ≠ 0 mit gültigem Bericht ist ok: Befunde nach Schweregrad, Tickets, Liste im Lauf; Audit nur mit Zahlen", async () => {
    const s = spy({ created: 2, updated: 1, resolved: 0, overCap: 1, belowMin: 3, notes: ["Vermerk"] });
    const t = make({ tickets: s.tickets });
    const a = await start(t);
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ exitCode: 1, output: report(["GHSA-1111-2222-3333", "critical"], ["GHSA-4444-5555-6666", "low"]) }) });
    const [run] = await t.service.runs(PROJECT, a.id);
    expect(run).toMatchObject({ status: "ok", exitCode: 1, ticketsCreated: 2, ticketsUpdated: 1, ticketsResolved: 0, skipped: { overCap: 1, belowMin: 3 }, notes: ["Vermerk"] });
    expect(run?.findingCounts).toEqual({ total: 2, bySeverity: { low: 1, moderate: 0, high: 0, critical: 1 } });
    expect(run?.findings?.map((f) => f.advisoryId)).toEqual(["GHSA-1111-2222-3333", "GHSA-4444-5555-6666"]); // höchster Schweregrad zuerst
    expect(s.calls).toHaveLength(1);
    const entry = t.audits.find((x) => x.action === "automation.tickets");
    expect(entry?.detail).toBe("findings=2; created=2; updated=1; resolved=0; overCap=1; belowMin=3");
  });

  it("die Befunde stammen aus der ungekürzten Ausgabe, nicht aus dem gespeicherten, gekürzten Text", async () => {
    const s = spy();
    const t = make({ tickets: s.tickets });
    const a = await start(t);
    const many = report(...Array.from({ length: 200 }, (_, i): [string, string] => [`GHSA-aaaa-bbbb-${String(i).padStart(4, "0")}`, "high"]));
    expect(many.length).toBeGreaterThan(MAX_OUTPUT_CHARS);
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ output: many }) });
    expect(s.calls[0]?.findings).toHaveLength(200);
    const [run] = await t.service.runs(PROJECT, a.id);
    expect(run?.outputTruncated).toBe(true);
    expect(run?.findingCounts?.total).toBe(200);
    expect(run?.findings).toHaveLength(50);
  });

  it("findings ist eine Liste (Vertrag mit AutomationRunView der Web-UI), die Zahlen stehen in findingCounts", async () => {
    const t = make({ tickets: spy().tickets });
    const a = await start(t);
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ output: report(["GHSA-1111-2222-3333", "low"], ["GHSA-4444-5555-6666", "critical"]) }) });
    const [run] = await t.service.runs(PROJECT, a.id);
    expect(Array.isArray(run?.findings)).toBe(true);
    const sorted = [...(run?.findings ?? [])]; // wie sortFindings der Web-UI: Spread darf nicht werfen
    expect(sorted.map((f) => f.severity)).toEqual(["critical", "low"]);
    for (const f of sorted) expect(Object.keys(f)).toEqual(expect.arrayContaining(["package", "version", "severity", "advisoryId"]));
    expect(run?.findingCounts).toMatchObject({ total: 2 });
  });

  it("ältere gespeicherte Läufe (findings als Zahlen-Objekt, findingList) bleiben lesbar und werden abgebildet", async () => {
    const t = make();
    const a = await t.service.create(PROJECT, input(), "u");
    const finding = { package: "x", version: "1.0.0", severity: "high", advisoryId: "GHSA-1111-2222-3333" };
    const base = { automationId: a.id, trigger: "manual", status: "ok", exitCode: 0, durationMs: 1, output: "", outputTruncated: false, finishedAt: "2026-12-16T10:00:00.000Z" };
    const counts = { total: 1, bySeverity: { low: 0, moderate: 0, high: 1, critical: 0 } };
    const runs = [
      { id: "old1", ...base, findings: counts, findingList: [finding] },
      { id: "old2", ...base, findings: counts },
      { id: "old3", ...base },
    ];
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(t.dir, "projects", PROJECT), { recursive: true });
    writeFileSync(join(t.dir, "projects", PROJECT, "automation-runs.json"), JSON.stringify({ version: 1, runs, state: {} }));
    const read = await t.service.runs(PROJECT, a.id);
    expect(read).toHaveLength(3);
    const byId = Object.fromEntries(read.map((r) => [r.id, r]));
    expect(byId["old1"]?.findings).toEqual([finding]);
    expect(byId["old1"]?.findingCounts).toEqual(counts);
    expect(byId["old2"]?.findings).toBeUndefined();
    expect(byId["old2"]?.findingCounts).toEqual(counts);
    expect(byId["old3"]?.findings).toBeUndefined();
  });

  it.each([
    ["kaputtes JSON", { output: "{" }],
    ["Text statt Bericht", { output: "Keine Befunde" }],
    ["falsches Format", { output: '{"results":[]}' }],
    ["abgeschnittene Ausgabe", { truncated: true }],
    ["Exit-Code ohne Ausgabe", { exitCode: 2, output: "" }],
  ])("%s: Fehler, nie 0 Befunde; keine Tickets und kein „behoben“", async (_name, over) => {
    const s = spy();
    const t = make({ tickets: s.tickets });
    const a = await start(t);
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw(over) });
    const [run] = await t.service.runs(PROJECT, a.id);
    expect(run?.status).toBe("error");
    expect(run?.reason).toBeTruthy();
    expect(run?.findings).toBeUndefined();
    expect(s.calls).toEqual([]);
    expect(t.audits.some((x) => x.action === "automation.tickets")).toBe(false);
  });

  it("nicht ausgeführt (Netz, Zeitlimit): keine Tickets und kein „behoben“", async () => {
    const s = spy();
    const t = make({ tickets: s.tickets });
    const a = await start(t);
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ exitCode: 1, hints: ["network"], output: report(["GHSA-1111-2222-3333", "high"]) }) });
    expect((await t.service.runs(PROJECT, a.id))[0]?.status).toBe("not-run");
    expect(s.calls).toEqual([]);
  });

  it("Wiederholung derselben Meldung wirkt nur einmal", async () => {
    const s = spy();
    const t = make({ tickets: s.tickets });
    const a = await start(t);
    const input = { projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ output: report(["GHSA-1111-2222-3333", "high"]) }) };
    await t.service.complete(input);
    await t.service.complete(input);
    expect(s.calls).toHaveLength(1);
    expect(await t.service.runs(PROJECT, a.id)).toHaveLength(1);
  });

  it("scheitert das Anlegen, geht der Fehler an den Aufrufer: kein Lauf gespeichert, der Auslöser bleibt stehen (Versuch gezählt)", async () => {
    const t = make({ tickets: { apply: async () => { throw new Error("Tracker nicht erreichbar"); }, forget: async () => undefined } });
    const a = await start(t);
    await expect(t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ output: report(["GHSA-1111-2222-3333", "high"]) }) })).rejects.toThrow("Tracker nicht erreichbar");
    expect(await t.service.runs(PROJECT, a.id)).toEqual([]);
    const file = await t.store.runsFile(PROJECT);
    expect(file.state[a.id]?.claimed).toBeUndefined();
    expect(file.state[a.id]?.attempts).toBe(1);
    expect(t.audits.map((x) => x.action)).toContain("automation.failed");
    expect(t.audits.some((x) => x.action === "automation.tickets")).toBe(false);
  });

  it("ohne verdrahtete Tickets: Befunde im Lauf, Vermerk, kein Fehler", async () => {
    const t = make();
    const a = await start(t);
    await t.service.complete({ projectId: PROJECT, runId: "r1", automationId: a.id, raw: raw({ output: report(["GHSA-1111-2222-3333", "high"]) }) });
    const [run] = await t.service.runs(PROJECT, a.id);
    expect(run).toMatchObject({ status: "ok", findingCounts: { total: 1 }, ticketsCreated: 0 });
    expect(run?.notes?.[0]).toContain("nicht verdrahtet");
  });

  it("Läufe aus Baustein A (ohne die neuen Felder) bleiben lesbar", async () => {
    const t = make();
    const a = await t.service.create(PROJECT, input({ enabled: true }), "u");
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(join(t.dir, "projects", PROJECT), { recursive: true });
    writeFileSync(join(t.dir, "projects", PROJECT, "automation-runs.json"), JSON.stringify({ version: 1, runs: [{ id: "alt", automationId: a.id, trigger: "manual", status: "ok", exitCode: 0, durationMs: 5, output: "x", outputTruncated: false, finishedAt: "2026-12-16T10:00:00Z" }], state: {} }));
    expect(await t.service.runs(PROJECT, a.id)).toHaveLength(1);
  });

  it("Löschen der Automatisierung räumt die Zuordnung der Tickets auf", async () => {
    const forgotten: string[] = [];
    const t = make({ tickets: { apply: async () => ({}), forget: async (_p, id) => void forgotten.push(id) } });
    const a = await t.service.create(PROJECT, input(), "u");
    await t.service.remove(PROJECT, a.id);
    expect(forgotten).toEqual([a.id]);
  });
});
