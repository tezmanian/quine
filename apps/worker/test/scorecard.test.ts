import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChecksRun } from "../src/checks.js";
import { DEFAULT_QUALITY, countWarnings, docsFacts, findFiles, parseCoverageSummary, parseLcov, parseQuality, runScorecard, type QualitySettings } from "../src/scorecard.js";

const put = (root: string, rel: string, data: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};
const clone = (): string => mkdtempSync(join(tmpdir(), "scorecard-"));
const result = (over: Partial<ChecksRun> = {}): ChecksRun => ({ ok: true, code: 0, timedOut: false, aborted: false, durationMs: 1, tail: "", registryUnreachable: false, ...over });
const on = (over: Partial<QualitySettings> = {}): QualitySettings => ({ ...DEFAULT_QUALITY, enabled: true, ...over });
const byId = (ms: Awaited<ReturnType<typeof runScorecard>>, id: string) => ms.find((m) => m.id === id);

describe("Parser", () => {
  it("coverage-summary.json und lcov.info", () => {
    expect(parseCoverageSummary(JSON.stringify({ total: { lines: { total: 200, covered: 150 } } }))).toEqual({ total: 200, covered: 150 });
    expect(parseCoverageSummary("{kaputt")).toBeUndefined();
    expect(parseCoverageSummary(JSON.stringify({ total: {} }))).toBeUndefined();
    expect(parseLcov("SF:a.ts\nLF:10\nLH:8\nend_of_record\nSF:b.ts\nLF:10\nLH:2\nend_of_record\n")).toEqual({ total: 20, covered: 10 });
    expect(parseLcov("nichts")).toBeUndefined();
  });

  it("Lint-/Typ-Zeilen zählen", () => {
    expect(countWarnings("a.ts(1,1): error TS2322: x\n  1:1  warning  Unexpected  no-x\nok\nWarning: y")).toBe(3);
    expect(countWarnings("alles gut")).toBe(0);
  });

  it("Doku-Heuristik: Pakete aus apps/ und packages/, SPEC/ARCHITECTURE", () => {
    expect(docsFacts(["apps/web/a.ts", "packages/core/b.ts", "README.md"])).toEqual({ packages: ["apps/web", "packages/core"], docsTouched: false, surface: [] });
    expect(docsFacts(["apps/web/a.ts", "SPEC.md"]).docsTouched).toBe(true);
    expect(docsFacts(["apps/web/a.ts", "docs/spec/chat.md"]).docsTouched).toBe(true);
    expect(docsFacts(["apps/web/a.ts", "docs/architecture/apps-web.md"]).docsTouched).toBe(true);
    expect(docsFacts(["apps/web/a.ts", "docs/decisions/0001-x.md", "docs/spec/sub/x.md"]).docsTouched).toBe(false);
  });

  it("Doku-Heuristik: Tests, Fixtures und Konfiguration zählen nicht als Paket; öffentliche Oberfläche wird gemeldet", () => {
    const quiet = ["apps/web/test/a.test.ts", "apps/server/src/x.test.ts", "apps/web/e2e/a.spec.ts", "apps/server/test/fixtures/settings/a.txt", "packages/core/.prettierrc.json", "apps/web/eslint.config.js", "packages/core/.editorconfig"];
    expect(docsFacts(quiet)).toEqual({ packages: [], docsTouched: false, surface: [] });
    const f = docsFacts(["apps/server/src/settings.ts", "apps/server/src/app.ts", "apps/server/src/agents-api.ts", "apps/server/src/mcp/tools.ts", "packages/plugin-sdk/src/index.ts", "apps/server/src/quality-store.ts", "apps/server/test/settings.test.ts"]);
    expect(f.packages).toEqual(["apps/server", "packages/plugin-sdk"]);
    expect(f.surface).toEqual(["apps/server/src/agents-api.ts", "apps/server/src/app.ts", "apps/server/src/mcp/tools.ts", "apps/server/src/settings.ts", "packages/plugin-sdk/src/index.ts"]);
  });

  it("parseQuality: Standard aus; ungültige Muster fail closed", () => {
    expect(parseQuality({}).enabled).toBe(false);
    expect(parseQuality({ "quality.scorecard": true, "quality.timeoutMinutes": 3 })).toMatchObject({ enabled: true, timeoutMs: 180_000, auditCommand: "pnpm audit --prod --json" });
    expect(parseQuality({})).toMatchObject({ auditFormat: "npm-audit" });
    expect(parseQuality({ "quality.audit.format": "osv" })).toMatchObject({ auditFormat: "osv" });
    expect(parseQuality({ "quality.audit.format": "composer-audit" }).auditFormat).toBe("composer-audit");
    expect(parseQuality({ "quality.audit.format": "yarn" }).auditFormat).toBe("npm-audit");
    expect(parseQuality({ "quality.audit.format": 5 }).auditFormat).toBe("npm-audit");
    expect(parseQuality({ "quality.bundle.paths": "../x/**" })).toMatchObject({ bundleGlobs: [], bundleError: expect.stringContaining("quality.bundle.paths") });
  });
});

describe("runScorecard", () => {
  it("aus: kein Befehl wird gestartet", async () => {
    const run = vi.fn(async () => result());
    expect(await runScorecard({ settings: DEFAULT_QUALITY, run, dir: clone() })).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it("Abdeckung: Bericht vorhanden = Wert, fehlender Bericht = übersprungen", async () => {
    const dir = clone();
    const none = await runScorecard({ settings: on(), run: async () => result(), dir });
    expect(byId(none, "coverage")).toMatchObject({ state: "skipped" });
    put(dir, "coverage/coverage-summary.json", JSON.stringify({ total: { lines: { total: 100, covered: 83 } } }));
    put(dir, "apps/web/coverage/lcov.info", "LF:100\nLH:50\n");
    const ms = await runScorecard({ settings: on(), run: async () => result(), dir });
    expect(byId(ms, "coverage")).toMatchObject({ state: "ok", value: 66.5 });
  });

  it("Lint: Befehl ausführen, Zeilen zählen; ohne Befehl übersprungen; Zeitgrenze = error", async () => {
    const dir = clone();
    const run = vi.fn(async (cmd: string) => (cmd === "lint" ? result({ ok: false, code: 1, tail: "a warning\nb error TS1005\nc" }) : result()));
    const ms = await runScorecard({ settings: on({ lintCommand: "lint", auditCommand: "" }), run, dir });
    expect(byId(ms, "lint")).toMatchObject({ state: "ok", value: 2 });
    const none = await runScorecard({ settings: on({ auditCommand: "" }), run: async () => result(), dir });
    expect(byId(none, "lint")).toMatchObject({ state: "skipped" });
    const slow = await runScorecard({ settings: on({ lintCommand: "lint", auditCommand: "" }), run: async () => result({ ok: false, code: 124, timedOut: true }), dir });
    expect(byId(slow, "lint")).toMatchObject({ state: "error", detail: expect.stringContaining("Zeitgrenze") });
    const crash = await runScorecard({ settings: on({ lintCommand: "lint", auditCommand: "" }), run: async () => { throw new Error("Sandbox weg"); }, dir });
    expect(byId(crash, "lint")).toMatchObject({ state: "error" });
  });

  it("Bundle: Größe nach Glob summiert, optional mit Bau-Befehl; Fehler des Befehls = error", async () => {
    const dir = clone();
    put(dir, "dist/a.js", "x".repeat(100));
    put(dir, "dist/sub/b.js", "y".repeat(50));
    put(dir, "dist/c.map", "z".repeat(999));
    const ms = await runScorecard({ settings: on({ bundleGlobs: ["dist/**/*.js"], auditCommand: "" }), run: async () => result(), dir });
    expect(byId(ms, "bundle")).toMatchObject({ state: "ok", value: 150 });
    const none = await runScorecard({ settings: on({ bundleGlobs: ["gibt-es/**"], auditCommand: "" }), run: async () => result(), dir });
    expect(byId(none, "bundle")).toMatchObject({ state: "skipped" });
    const bad = await runScorecard({ settings: on({ bundleGlobs: ["dist/**"], bundleCommand: "build", auditCommand: "" }), run: async (c) => (c === "build" ? result({ ok: false, code: 2 }) : result()), dir });
    expect(byId(bad, "bundle")).toMatchObject({ state: "error" });
  });

  it("Audit: meldet die Rohausgabe samt Format und Code, wertet nichts aus; Registry nicht erreichbar = übersprungen", async () => {
    const dir = clone();
    const json = JSON.stringify({ advisories: { "7": { id: 7, module_name: "x", severity: "low" } } });
    const ok = await runScorecard({ settings: on({ auditFormat: "osv" }), run: async (c) => (c.includes("audit") ? result({ ok: false, code: 1, tail: `${json}\n--- stderr ---\nwarn` }) : result()), dir });
    expect(byId(ok, "audit")).toEqual({ id: "audit", state: "ok", format: "osv", code: 1, output: json });
    // auch Unlesbares geht roh weiter: der Server entscheidet (nie „0 Befunde“)
    const bad = await runScorecard({ settings: on(), run: async (c) => (c.includes("audit") ? result({ tail: "huch" }) : result()), dir });
    expect(byId(bad, "audit")).toMatchObject({ state: "ok", output: "huch", format: "npm-audit" });
    const net = await runScorecard({ settings: on(), run: async (c) => (c.includes("audit") ? result({ ok: false, code: 1, tail: "ENOTFOUND registry.npmjs.org", registryUnreachable: true }) : result()), dir });
    expect(byId(net, "audit")).toMatchObject({ state: "skipped", detail: "Registry nicht erreichbar" });
    expect(byId(net, "audit")?.output).toBeUndefined();
    // gültiger Bericht, Warnung zur Registry nur in stderr: kein Netzfehler
    const warn = await runScorecard({ settings: on(), run: async (c) => (c.includes("audit") ? result({ ok: false, code: 1, tail: `${json}\n--- stderr ---\nETIMEDOUT registry.npmjs.org`, registryUnreachable: true }) : result()), dir });
    expect(byId(warn, "audit")).toMatchObject({ state: "ok", output: json });
  });

  it("Audit: abgeschnittene oder zu lange Ausgabe wird als abgeschnitten gemeldet, Zeitgrenze und Absturz sind error", async () => {
    const dir = clone();
    const cut = await runScorecard({ settings: on(), run: async (c) => (c.includes("audit") ? result({ tail: '"x": 1}', truncated: true }) : result()), dir });
    expect(byId(cut, "audit")).toMatchObject({ state: "ok", truncated: true });
    const huge = await runScorecard({ settings: on(), run: async (c) => (c.includes("audit") ? result({ tail: "x".repeat(95_000) }) : result()), dir });
    expect(byId(huge, "audit")).toMatchObject({ state: "ok", truncated: true, output: "" });
    const slow = await runScorecard({ settings: on(), run: async (c) => (c.includes("audit") ? result({ ok: false, code: 124, timedOut: true }) : result()), dir });
    expect(byId(slow, "audit")).toMatchObject({ state: "error" });
    const crash = await runScorecard({ settings: on(), run: async (c) => { if (c.includes("audit")) throw new Error("weg"); return result(); }, dir });
    expect(byId(crash, "audit")).toMatchObject({ state: "error" });
  });

  it("Doku: geänderte Dateien aus git", async () => {
    const dir = clone();
    const run = async (c: string) => (c.startsWith("git diff") ? result({ tail: "apps/web/a.ts\npackages/core/b.ts\n" }) : result());
    const ms = await runScorecard({ settings: on({ auditCommand: "" }), run, dir });
    expect(byId(ms, "docs")).toMatchObject({ state: "ok", value: 0, items: ["apps/web", "packages/core"], surface: [] });
    const withDocs = await runScorecard({ settings: on({ auditCommand: "" }), run: async (c) => (c.startsWith("git diff") ? result({ tail: "apps/web/a.ts\nSPEC.md" }) : result()), dir });
    expect(byId(withDocs, "docs")).toMatchObject({ value: 1 });
  });

  it("Basis: keine Abdeckung und keine Doku, Bundle nur mit Bau-Befehl", async () => {
    const dir = clone();
    put(dir, "coverage/coverage-summary.json", JSON.stringify({ total: { lines: { total: 100, covered: 83 } } }));
    put(dir, "dist/a.js", "xxxx");
    const run = async (cmd: string) => (cmd === "lint" ? result({ tail: "a warning" }) : result());
    const ms = await runScorecard({ settings: on({ lintCommand: "lint", bundleGlobs: ["dist/*.js"], auditCommand: "" }), run, dir, baseline: true });
    expect(ms.map((m) => m.id)).toEqual(["lint", "bundle", "audit"]);
    expect(byId(ms, "lint")).toMatchObject({ state: "ok", value: 1 });
    expect(byId(ms, "bundle")).toMatchObject({ state: "skipped" });
    const built = await runScorecard({ settings: on({ bundleCommand: "build", bundleGlobs: ["dist/*.js"], auditCommand: "" }), run, dir, baseline: true });
    expect(byId(built, "bundle")).toMatchObject({ state: "ok", value: 4 });
  });

  it("Abbruch: es wird nicht weiter gemessen", async () => {
    const run = vi.fn(async () => result());
    expect(await runScorecard({ settings: on(), run, dir: clone(), cancelled: () => true })).toEqual([]);
  });
});

describe("findFiles", () => {
  it("folgt keinem Symlink und betritt node_modules nie", async () => {
    const dir = clone();
    const outside = clone();
    put(outside, "geheim.js", "nein");
    put(dir, "dist/ok.js", "1");
    put(dir, "node_modules/dist/x.js", "2");
    symlinkSync(outside, join(dir, "dist", "link"));
    symlinkSync(join(outside, "geheim.js"), join(dir, "dist", "l.js"));
    expect((await findFiles(dir, ["**/*.js"])).map((f) => f.path)).toEqual(["dist/ok.js"]);
  });
});
