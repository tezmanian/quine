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

function make(over: { enabled?: boolean; cap?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "quine-automations-"));
  dirs.push(dir);
  const clock = { t: Date.parse("2026-12-16T10:00:00Z") };
  const flags = { enabled: over.enabled ?? true, cap: over.cap ?? 10 };
  const audits: { action: string; result: string; detail?: string | undefined }[] = [];
  const store = new AutomationStore({ dataDir: dir, log: silent });
  const service = new Automations({
    store,
    storage: { projects: { get: async (id: string) => (id === PROJECT ? ({ id } as never) : undefined) } } as never,
    systemTask: async () => ({}) as never,
    audit: { record: async (e: { action: string; result: string; detail?: string }) => void audits.push({ action: e.action, result: e.result, detail: e.detail }) } as never,
    enabled: () => flags.enabled,
    maxTimeoutMinutes: () => flags.cap,
    redact,
    now: () => new Date(clock.t),
    log: silent,
  });
  return { dir, clock, flags, audits, store, service };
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
    const fresh = new Automations({ ...(t.service as never as { deps: never }).deps });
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
  const evaluate = (r: Record<string, unknown>) => AUTOMATION_TYPES["audit"]!.evaluate(rawResultSchema.parse(r), { redact });

  it("Exit-Code ≠ 0 mit Ausgabe ist normal; ohne Ausgabe ein Fehler; Zeitlimit und Netz sind nicht ausgeführt, nie ok", () => {
    expect(evaluate(raw({ exitCode: 1, output: '{"vulnerabilities":3}' })).status).toBe("ok");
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
