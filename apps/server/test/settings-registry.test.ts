import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTRY, SettingsService, intSetting, validateRepoPath, type ProjectSettingEntry, type SettingsView } from "../src/settings.js";
import { silentLogger } from "../src/log.js";
import { setup, tempDir } from "./helpers.js";

type ErrorReply = { error: { code: string; message: string } };
type ProjectSettings = {
  projectId: string;
  project: { name: string; automation: string; intakeLabel: string; trackerPlugin: string | null; maxParallelRuns: number };
  settings: ProjectSettingEntry[];
};

/** Eine neue Einstellung nur als Registereintrag: kein weiterer Code. */
const TEST_ENTRY = intSetting({
  key: "test.retries",
  scope: "both",
  min: 2,
  max: 5,
  default: 3,
  label: "Wiederholungen",
  description: "Nur für den Test",
  unit: "count",
  section: "worker",
});
const ONLY_PROJECT = intSetting({ key: "test.budget", scope: "project", min: 0, default: 7, label: "Budget", description: "Nur je Projekt", unit: "minutes", section: "worker" });
const registry = [...REGISTRY, TEST_ENTRY, ONLY_PROJECT];

describe("Register: neue Einstellung nur per Eintrag", () => {
  it("erscheint in GET /api/settings mit Typ, Grenzen und ohne Schema", async () => {
    const h = await setup({ settingsRegistry: registry });
    const r = await h.api<SettingsView>("GET", "/api/settings");
    const entry = r.json.registry.find((e) => e.key === "test.retries");
    expect(entry).toMatchObject({ scope: "both", type: "int", min: 2, max: 5, default: 3, label: "Wiederholungen", unit: "count", section: "worker" });
    expect(entry).not.toHaveProperty("schema");
    expect(r.json.global["test.retries"]).toEqual({ ui: null, default: 3 });
    expect(r.json.global).not.toHaveProperty("test.budget"); // nur je Projekt
    expect(r.json.sections.map((s) => s.id)).toEqual(["worker", "snapshot", "runs", "audit", "checks", "quality", "sandbox", "artifacts", "preview", "ci", "security", "deps", "decisions", "tickets", "review", "usage", "planning", "models", "prompts", "skills", "learning", "owners", "merge", "workers", "schedule", "board", "mcp", "scm"]);
  });

  it("erscheint in GET /api/projects/:id/settings, PATCH prüft Grenzen und setzt mit null zurück", async () => {
    const h = await setup({ settingsRegistry: registry });
    const p = await h.project();
    const get = await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`);
    expect(get.json.settings.map((s) => s.key)).toEqual(["snapshot.intervalMs", "snapshot.retentionDays", "snapshot.retentionDaysFailed", "snapshot.cleanup", "runs.retentionDays", "runs.retentionDaysFailed", "checks.mode", "checks.command", "checks.maxRounds", "checks.timeoutMinutes", "quality.scorecard", "quality.coverage.level", "quality.coverage.tolerance", "quality.lint.level", "quality.lint.command", "quality.bundle.level", "quality.bundle.command", "quality.bundle.paths", "quality.bundle.maxGrowthPercent", "quality.audit.level", "quality.audit.command", "quality.docs.level", "quality.timeoutMinutes", "sandbox.setupCommand", "sandbox.setupTimeoutMinutes", "sandbox.setupFor", "scheduler.reserveForPrWork", "ci.maxFixAttempts", "ci.noChecksWaitMinutes", "ci.foreignRerun", "ci.packageDirs", "fix.maxRuns", "conflicts.autoResolve", "secrets.patterns", "project.paused", "deps.planEarly", "tickets.setType", "decisions.record", "decisions.path", "agent.model.planner", "agent.effort.planner", "agent.model.plan-critic", "agent.effort.plan-critic", "agent.model.implementer", "agent.effort.implementer", "agent.model.reviewer", "agent.effort.reviewer", "prompts.planner", "prompts.implementer", "prompts.reviewer", "prompts.plan-critic", "skills.planner", "skills.implementer", "skills.reviewer", "skills.plan-critic", "artifacts.paths", "preview.enabled", "preview.command", "preview.port", "preview.routes", "preview.timeoutMinutes", "preview.baseline", "preview.loginSecret", "skills.paths", "planning.critics", "planning.threshold", "planning.maxRounds", "planning.autoApprove.autopilot", "planning.autoApprove.semiAuto", "planning.alwaysHuman", "planning.qa.mode", "planning.qa.autoThreshold", "planning.qa.maxRounds", "planning.qa.remindAfterDays", "planning.qa.timeoutDays", "tickets.sharedAccount", "review.agent", "review.changes", "review.followUps", "review.fixRounds", "review.runTests", "review.testCommand", "review.testTimeoutMinutes", "usage.ticketSummary", "tickets.syncStatus", "learning.mode", "owners.mode", "learning.minEvents", "learning.interval", "merge.auto", "merge.updateBranch", "merge.maxPerDay", "merge.alwaysHuman", "workers.allowed", "schedule.windows", "schedule.timezone", "schedule.applyTo", "board.archiveAfterDays", "board.maxCards", "board.archive.done", "board.archive.failed", "board.archive.cancelled", "board.archive.rejected", "scm.branchTemplate", "test.retries", "test.budget"]);

    for (const [value, text] of [[1, "mindestens 2"], [6, "höchstens 5"], [2.5, "ganze Zahl"], ["3", "muss eine Zahl sein"]] as const) {
      const bad = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { "test.retries": value });
      expect(bad.status).toBe(400);
      expect(bad.json.error.message).toContain(text);
    }
    const ok = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "test.retries": 4 });
    expect(ok.json.settings.find((s) => s.key === "test.retries")).toMatchObject({ own: 4, value: 4, source: "project" });
    const back = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "test.retries": null });
    expect(back.json.settings.find((s) => s.key === "test.retries")).toMatchObject({ own: null, value: 3, source: "default" });
  });

  it("fix.maxRuns und conflicts.autoResolve: Standardwerte, Grenzen und Projektwert", async () => {
    const h = await setup();
    const p = await h.project();
    const get = async () => (await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`)).json.settings;
    expect((await get()).find((s) => s.key === "fix.maxRuns")).toMatchObject({ value: 6, source: "default", min: 0, max: 50 });
    expect((await get()).find((s) => s.key === "conflicts.autoResolve")).toMatchObject({ value: true, source: "default" });
    for (const [key, value, text] of [["fix.maxRuns", -1, "nicht negativ"], ["fix.maxRuns", 51, "höchstens 50"], ["fix.maxRuns", 1.5, "ganze Zahl"], ["conflicts.autoResolve", "ja", "true oder false"]] as const) {
      const bad = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { [key]: value });
      expect(bad.status).toBe(400);
      expect(bad.json.error.message).toContain(text);
    }
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "fix.maxRuns": 0, "conflicts.autoResolve": false });
    expect((await get()).find((s) => s.key === "fix.maxRuns")).toMatchObject({ value: 0, source: "project" });
    expect((await get()).find((s) => s.key === "conflicts.autoResolve")).toMatchObject({ value: false, source: "project" });
  });

  it("tickets.sharedAccount: Standard aus, nur true oder false, Audit-Eintrag mit Schlüssel", async () => {
    const h = await setup();
    const p = await h.project();
    const get = async () => (await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`)).json.settings;
    expect((await get()).find((s) => s.key === "tickets.sharedAccount")).toMatchObject({ value: false, source: "default" });
    const bad = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { "tickets.sharedAccount": "ja" });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toContain("true oder false");
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "tickets.sharedAccount": true });
    expect((await get()).find((s) => s.key === "tickets.sharedAccount")).toMatchObject({ value: true, source: "project" });
    const entries = (await h.quine.audit.list({}, { limit: 50 })).entries;
    expect(entries.find((e) => e.action === "project.settings")?.detail).toContain("tickets.sharedAccount");
  });

  it("mcp.*: nur global, Standard aus, nur true oder false; mcp.write ist noch ohne Wirkung", async () => {
    const h = await setup();
    const view = (await h.api<SettingsView>("GET", "/api/settings")).json;
    expect(view.global["mcp.enabled"]).toEqual({ ui: null, default: false });
    expect(view.global["mcp.write"]).toEqual({ ui: null, default: false });
    for (const key of ["mcp.enabled", "mcp.write"]) {
      expect(view.registry.find((e) => e.key === key)).toMatchObject({ scope: "global", section: "mcp", type: "bool" });
      expect((await h.api("PATCH", "/api/settings", { [key]: "ja" })).status).toBe(400);
    }
    expect(view.registry.find((e) => e.key === "mcp.write")?.notYetEffective).toBeUndefined();
    expect((await h.api<SettingsView>("PATCH", "/api/settings", { "mcp.enabled": true })).json.global["mcp.enabled"]?.ui).toBe(true);
    const p = await h.project();
    const project = (await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`)).json;
    expect(project.settings.map((s) => s.key)).not.toContain("mcp.enabled");
  });

  it("board.*: Standardwerte, Grenzen und Projektwert", async () => {
    const h = await setup();
    const p = await h.project();
    const global = (await h.api<SettingsView>("GET", "/api/settings")).json;
    expect(global.global["board.archiveAfterDays"]?.default).toBe(7);
    expect(global.global["board.maxCards"]?.default).toBe(10);
    for (const s of ["done", "failed", "cancelled", "rejected"]) expect(global.global[`board.archive.${s}`]?.default).toBe(true);
    for (const e of global.registry.filter((e) => e.key.startsWith("board."))) expect(e.section).toBe("board");

    for (const path of ["/api/settings", `/api/projects/${p.id}/settings`]) {
      for (const [key, value, text] of [
        ["board.archiveAfterDays", -1, "nicht negativ"],
        ["board.archiveAfterDays", 366, "höchstens 365"],
        ["board.maxCards", 0, "mindestens 1"],
        ["board.maxCards", 101, "höchstens 100"],
      ] as const) {
        const bad = await h.api<ErrorReply>("PATCH", path, { [key]: value });
        expect(bad.status).toBe(400);
        expect(bad.json.error.message).toContain(text);
      }
      expect((await h.api("PATCH", path, { "board.archiveAfterDays": 0 })).status).toBe(200);
      expect((await h.api("PATCH", path, { "board.maxCards": 100 })).status).toBe(200);
      expect((await h.api("PATCH", path, { "board.archiveAfterDays": 365 })).status).toBe(200);
    }
    const set = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "board.maxCards": 5, "board.archive.done": false });
    expect(set.json.settings.find((s) => s.key === "board.maxCards")).toMatchObject({ own: 5, value: 5, source: "project" });
    expect(set.json.settings.find((s) => s.key === "board.archive.done")).toMatchObject({ own: false, value: false });
    const back = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "board.maxCards": null, "board.archive.done": null });
    expect(back.json.settings.find((s) => s.key === "board.maxCards")).toMatchObject({ own: null, value: 100, source: "global" });
    expect(back.json.settings.find((s) => s.key === "board.archive.done")).toMatchObject({ own: null, value: true });
  });

  it("globales PATCH kennt nur Einstellungen mit globalem Bereich", async () => {
    const h = await setup({ settingsRegistry: registry });
    expect((await h.api("PATCH", "/api/settings", { "test.retries": 4 })).status).toBe(200);
    const r = await h.api<ErrorReply>("PATCH", "/api/settings", { "test.budget": 4 });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toContain("Unbekannte Einstellung: test.budget");
  });
});

describe("Vorrang Projekt > global > Worker > Standard", () => {
  const workerReport = { workerId: "w", effective: { "worker.concurrency": { value: 3, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } } };

  it("meldet Wert und Quelle in jeder Stufe", async () => {
    const h = await setup({ settingsRegistry: registry });
    const p = await h.project();
    const entry = async (key: string) => (await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`)).json.settings.find((s) => s.key === key);

    expect(await entry("snapshot.intervalMs")).toMatchObject({ source: "default", value: 600_000 });
    await h.api("PATCH", "/api/settings", { "snapshot.intervalMs": 300_000 });
    expect(await entry("snapshot.intervalMs")).toMatchObject({ source: "global", value: 300_000, global: 300_000, own: null });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "snapshot.intervalMs": 0 });
    expect(await entry("snapshot.intervalMs")).toMatchObject({ source: "project", value: 0, own: 0, global: 300_000 });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "snapshot.intervalMs": null });
    expect(await entry("snapshot.intervalMs")).toMatchObject({ source: "global", value: 300_000 });
  });

  it("Wert des Workers liegt zwischen globalem Wert und Standard (agent.timeoutMs)", async () => {
    const h = await setup({ settingsRegistry: registry });
    const p = await h.project();
    const service = h.quine.settings;
    await h.worker("/settings", { ...workerReport, effective: { ...workerReport.effective, "agent.timeoutMs": { value: 90_000, source: "env" } } });
    const timeout = REGISTRY.find((e) => e.key === "agent.timeoutMs")!;
    expect(service.resolve(timeout, p.id)).toEqual({ value: 90_000, source: "worker", workerSource: "env" });
    await h.api("PATCH", "/api/settings", { "agent.timeoutMs": 120_000 });
    expect(service.resolve(timeout, p.id)).toEqual({ value: 120_000, source: "global" });
    // Einstellung ohne Meldung des Workers: Standard
    expect(service.resolve(REGISTRY.find((e) => e.key === "snapshot.intervalMs")!, p.id)).toMatchObject({ source: "default" });
  });
  it("preview.loginSecret verlangt das Präfix PREVIEW_ (leer erlaubt)", () => {
    const entry = REGISTRY.find((e) => e.key === "preview.loginSecret")!;
    expect(entry.schema.safeParse("GIT_TOKEN").success).toBe(false);
    expect(entry.schema.safeParse("PREVIEW_ACC").success).toBe(true);
    expect(entry.schema.safeParse("").success).toBe(true);
  });


  it("Einstellung nur mit Bereich project ignoriert globale Werte aus der Datei", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ global: { "snapshot.intervalMs": 1 } }));
    const h = await setup({ config: { dataDir }, settingsRegistry: registry });
    const p = await h.project();
    const service = h.quine.settings;
    expect(service.resolve(ONLY_PROJECT, p.id)).toEqual({ value: 7, source: "default" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "test.budget": 9 });
    expect(service.resolve(ONLY_PROJECT, p.id)).toEqual({ value: 9, source: "project" });
    const entry = (await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`)).json.settings.find((s) => s.key === "test.budget");
    expect(entry?.global).toBeNull();
  });
});

describe("ci.maxFixAttempts (Entscheidung 0022)", () => {
  it("steht im Register: Bereich project, Standard 2, 0 = aus, Grenzen 0 bis 10", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "ci.maxFixAttempts")).toMatchObject({ scope: "project", type: "int", min: 0, max: 10, default: 2, unit: "count", section: "ci", zeroMeansOff: true });
    expect(r.json.global).not.toHaveProperty("ci.maxFixAttempts");
    expect(r.json.sections.map((s) => s.id)).toContain("ci");
  });

  it("globales PATCH lehnt den Schlüssel ab, Projekt-PATCH nimmt ihn mit Grenzen", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("PATCH", "/api/settings", { "ci.maxFixAttempts": 1 })).status).toBe(400);
    for (const bad of [-1, 11, 1.5, "2"]) expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "ci.maxFixAttempts": bad })).status).toBe(400);
    for (const ok of [0, 10, 3]) expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "ci.maxFixAttempts": ok })).status).toBe(200);
    const def = REGISTRY.find((e) => e.key === "ci.maxFixAttempts")!;
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: 3, source: "project" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "ci.maxFixAttempts": null });
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: 2, source: "default" });
  });
});

describe("deps.planEarly (Nachtrag zu Entscheidung 0020): Typ bool", () => {
  const def = REGISTRY.find((e) => e.key === "deps.planEarly")!;

  it("steht im Register: Typ bool, nur je Projekt, Standard false, ohne Einheit und Grenzen, ohne Schema in der API", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    const entry = r.json.registry.find((e) => e.key === "deps.planEarly");
    expect(entry).toMatchObject({ scope: "project", type: "bool", default: false, section: "deps" });
    expect(entry).not.toHaveProperty("schema");
    expect(entry).not.toHaveProperty("unit");
    expect(entry).not.toHaveProperty("min");
    expect(entry?.label).toMatch(/Abhängigkeiten/);
    expect(entry?.description).toMatch(/veralten/);
    expect(r.json.global).not.toHaveProperty("deps.planEarly");
    expect(r.json.sections.find((s) => s.id === "deps")?.title).toBe("Abhängigkeiten");
  });

  it("globales PATCH lehnt den Schlüssel ab (400); Projekt-PATCH nimmt nur true/false, 400 bei allem anderen, null setzt zurück", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("PATCH", "/api/settings", { "deps.planEarly": true })).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", { projects: { [p.id]: { "deps.planEarly": true } } })).status).toBe(200);
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": null });
    for (const bad of ["true", "an", 1, 0, {}, []]) {
      const r = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": bad });
      expect(r.status).toBe(400);
      expect(r.json.error.message).toContain("deps.planEarly muss true oder false sein");
    }
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: false, source: "default" });
    const on = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": true });
    expect(on.status).toBe(200);
    expect(on.json.settings.find((s) => s.key === "deps.planEarly")).toMatchObject({ own: true, value: true, source: "project", global: null });
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: true, source: "project" });
    // false ist ein gesetzter Wert (kein „nicht gesetzt“)
    const off = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": false });
    expect(off.json.settings.find((s) => s.key === "deps.planEarly")).toMatchObject({ own: false, value: false, source: "project" });
    const back = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": null });
    expect(back.json.settings.find((s) => s.key === "deps.planEarly")).toMatchObject({ own: null, value: false, source: "default" });
  });

  it("gilt nur je Projekt; die Datei bleibt gültig (alte Dateien ohne den Schlüssel, neue mit boolschem Wert)", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ global: { "board.maxCards": 2 }, projects: { a: { "snapshot.intervalMs": 0 } } }));
    const h = await setup({ config: { dataDir, dbPath: join(dataDir, "quine.db") } });
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.global["board.maxCards"]?.ui).toBe(2);
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": true });
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).projects[p.id]).toEqual({ "deps.planEarly": true });
    await h.quine.close();
    const again = await setup({ config: { dataDir, dbPath: join(dataDir, "quine.db") } });
    expect(again.quine.settings.resolve(def, p.id)).toEqual({ value: true, source: "project" });
  });

  it("die Antwort für den Worker bleibt nutzbar: Zahlen unverändert, der Schalter steht nur bei den Projektwerten", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": true, "snapshot.intervalMs": 5_000 });
    const r = await h.worker<{ values: Record<string, unknown>; projects: Record<string, Record<string, unknown>> }>("/settings", { workerId: "w", effective: { "worker.concurrency": { value: 3, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } } });
    expect(r.status).toBe(200);
    expect(r.json.values).toEqual({ "worker.concurrency": null, "agent.timeoutMs": null, "agent.model.planner": null, "agent.effort.planner": null, "agent.model.plan-critic": null, "agent.effort.plan-critic": null, "agent.model.implementer": null, "agent.effort.implementer": null, "agent.model.reviewer": null, "agent.effort.reviewer": null, "snapshot.intervalMs": null, "snapshot.retentionDays": null, "snapshot.retentionDaysFailed": null, "snapshot.cleanup": null, "runs.retentionDays": null, "runs.retentionDaysFailed": null, "runs.maxTotalMb": null, "audit.retentionDays": null, "board.archiveAfterDays": null, "board.maxCards": null, "board.archive.done": null, "board.archive.failed": null, "board.archive.cancelled": null, "board.archive.rejected": null, "mcp.enabled": null, "mcp.write": null, "scheduler.reserveForPrWork": null });
    expect(r.json.projects[p.id]).toEqual({ "snapshot.intervalMs": 5_000, "deps.planEarly": true });
  });
});

describe("GET/PATCH /api/projects/:id/settings", () => {
  it("liefert Projektfelder und Einträge mit Bereich project", async () => {
    const h = await setup();
    const p = await h.project({ name: "Alpha", automation: "autopilot", maxParallelRuns: 5, intakeLabel: "bitte" });
    const r = await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`);
    expect(r.status).toBe(200);
    expect(r.json.project).toEqual({ name: "Alpha", automation: "autopilot", intakeLabel: "bitte", trackerPlugin: null, maxParallelRuns: 5 });
    expect(r.json.settings.map((s) => s.key)).toEqual(["snapshot.intervalMs", "snapshot.retentionDays", "snapshot.retentionDaysFailed", "snapshot.cleanup", "runs.retentionDays", "runs.retentionDaysFailed", "checks.mode", "checks.command", "checks.maxRounds", "checks.timeoutMinutes", "quality.scorecard", "quality.coverage.level", "quality.coverage.tolerance", "quality.lint.level", "quality.lint.command", "quality.bundle.level", "quality.bundle.command", "quality.bundle.paths", "quality.bundle.maxGrowthPercent", "quality.audit.level", "quality.audit.command", "quality.docs.level", "quality.timeoutMinutes", "sandbox.setupCommand", "sandbox.setupTimeoutMinutes", "sandbox.setupFor", "scheduler.reserveForPrWork", "ci.maxFixAttempts", "ci.noChecksWaitMinutes", "ci.foreignRerun", "ci.packageDirs", "fix.maxRuns", "conflicts.autoResolve", "secrets.patterns", "project.paused", "deps.planEarly", "tickets.setType", "decisions.record", "decisions.path", "agent.model.planner", "agent.effort.planner", "agent.model.plan-critic", "agent.effort.plan-critic", "agent.model.implementer", "agent.effort.implementer", "agent.model.reviewer", "agent.effort.reviewer", "prompts.planner", "prompts.implementer", "prompts.reviewer", "prompts.plan-critic", "skills.planner", "skills.implementer", "skills.reviewer", "skills.plan-critic", "artifacts.paths", "preview.enabled", "preview.command", "preview.port", "preview.routes", "preview.timeoutMinutes", "preview.baseline", "preview.loginSecret", "skills.paths", "planning.critics", "planning.threshold", "planning.maxRounds", "planning.autoApprove.autopilot", "planning.autoApprove.semiAuto", "planning.alwaysHuman", "planning.qa.mode", "planning.qa.autoThreshold", "planning.qa.maxRounds", "planning.qa.remindAfterDays", "planning.qa.timeoutDays", "tickets.sharedAccount", "review.agent", "review.changes", "review.followUps", "review.fixRounds", "review.runTests", "review.testCommand", "review.testTimeoutMinutes", "usage.ticketSummary", "tickets.syncStatus", "learning.mode", "owners.mode", "learning.minEvents", "learning.interval", "merge.auto", "merge.updateBranch", "merge.maxPerDay", "merge.alwaysHuman", "workers.allowed", "schedule.windows", "schedule.timezone", "schedule.applyTo", "board.archiveAfterDays", "board.maxCards", "board.archive.done", "board.archive.failed", "board.archive.cancelled", "board.archive.rejected", "scm.branchTemplate"]); // worker.* nur global
  });

  it("ändert Projektfelder über updateProject und Registerwerte in einem Aufruf", async () => {
    const dataDir = tempDir();
    const h = await setup({ config: { dataDir } });
    const p = await h.project();
    const r = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { name: "Neu", automation: "semi-auto", maxParallelRuns: 4, "snapshot.intervalMs": 60_000 });
    expect(r.status).toBe(200);
    expect(r.json.project).toMatchObject({ name: "Neu", automation: "semi-auto", maxParallelRuns: 4 });
    expect(r.json.settings[0]).toMatchObject({ own: 60_000, source: "project" });
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"))).toEqual({ global: {}, projects: { [p.id]: { "snapshot.intervalMs": 60_000 } } });
    expect((await h.api<{ name: string }>("GET", `/api/projects/${p.id}`)).json.name).toBe("Neu");
  });

  it("Ticketsystem setzen und mit null entfernen", async () => {
    const h = await setup();
    const p = await h.project();
    const set = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { trackerPlugin: "@quine/plugin-tracker-fake" });
    expect(set.json.project.trackerPlugin).toBe("@quine/plugin-tracker-fake");
    const off = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { trackerPlugin: null });
    expect(off.json.project.trackerPlugin).toBeNull();
  });

  it("Fehler: unbekannter Schlüssel 400, unbekanntes Projekt 404, ungültiges Projektfeld 400", async () => {
    const h = await setup();
    const p = await h.project();
    const unknown = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { gibtsnicht: 1 });
    expect(unknown.status).toBe(400);
    expect(unknown.json.error.message).toContain("Unbekannte Einstellung: gibtsnicht");
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "agent.timeoutMs": 120_000 })).status).toBe(400); // nur global
    expect((await h.api("PATCH", "/api/projects/gibtsnicht/settings", { name: "x" })).status).toBe(404);
    expect((await h.api("GET", "/api/projects/gibtsnicht/settings")).status).toBe(404);
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { maxParallelRuns: 0 })).status).toBe(400);
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { name: "" })).status).toBe(400);
    const tracker = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { trackerPlugin: "@quine/plugin-gibt-es-nicht" });
    expect(tracker.status).toBe(400);
    expect(tracker.json.error.code).toBe("unknown_tracker_plugin");
  });

  it("alles oder nichts: ein Fehler in einem Teil schreibt keinen Teil", async () => {
    const dataDir = tempDir();
    const h = await setup({ config: { dataDir } });
    const p = await h.project({ name: "Alt" });
    // gültiger Registerwert + ungültiges Feld
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "snapshot.intervalMs": 5, maxParallelRuns: 0 })).status).toBe(400);
    // gültiges Feld + ungültiger Registerwert
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { name: "Neu", "snapshot.intervalMs": -1 })).status).toBe(400);
    // gültige Felder + Ticketsystem, das es nicht gibt (Prüfung von updateProject)
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { name: "Neu", "snapshot.intervalMs": 5, trackerPlugin: "@quine/plugin-gibt-es-nicht" })).status).toBe(400);
    expect((await h.api<{ name: string }>("GET", `/api/projects/${p.id}`)).json.name).toBe("Alt");
    const view = await h.api<SettingsView>("GET", "/api/settings");
    expect(view.json.projects).toEqual({});
  });

  it("leerer Body ändert nichts; null setzt Registerwert zurück", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, {})).status).toBe(200);
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "snapshot.intervalMs": 5 });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "snapshot.intervalMs": null });
    expect((await h.api<SettingsView>("GET", "/api/settings")).json.projects).toEqual({});
  });
});

describe("settings.json bleibt rückwärtskompatibel", () => {
  it("liest die bisherige Form (global.* und projects.<id>.snapshot.intervalMs)", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ global: { "board.maxCards": 2, "snapshot.intervalMs": 0 }, projects: { p1: { "snapshot.intervalMs": 30_000 } } }));
    const service = new SettingsService(dataDir, silentLogger, async () => true);
    const view = await service.view().then(async (v) => v);
    await service.load();
    expect(view.global["board.maxCards"]?.ui).toBe(2);
    expect(view.global["snapshot.intervalMs"]?.ui).toBe(0);
    expect(view.projects).toEqual({ p1: { "snapshot.intervalMs": 30_000 } });
    expect(await service.forWorker()).toEqual({
      values: { "worker.concurrency": null, "agent.timeoutMs": null, "agent.model.planner": null, "agent.effort.planner": null, "agent.model.plan-critic": null, "agent.effort.plan-critic": null, "agent.model.implementer": null, "agent.effort.implementer": null, "agent.model.reviewer": null, "agent.effort.reviewer": null, "snapshot.intervalMs": 0, "snapshot.retentionDays": null, "snapshot.retentionDaysFailed": null, "snapshot.cleanup": null, "runs.retentionDays": null, "runs.retentionDaysFailed": null, "runs.maxTotalMb": null, "audit.retentionDays": null, "board.archiveAfterDays": null, "board.maxCards": 2, "board.archive.done": null, "board.archive.failed": null, "board.archive.cancelled": null, "board.archive.rejected": null, "mcp.enabled": null, "mcp.write": null, "scheduler.reserveForPrWork": null },
      projects: { p1: { "snapshot.intervalMs": 30_000 } },
    });
  });

  it("unbekannter Schlüssel in der Datei: Warnung, nichts gesetzt", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ global: { "board.maxCards": 2, "alt.gibtsnicht": 1 } }));
    const warnings: string[] = [];
    const service = new SettingsService(dataDir, { debug() {}, info() {}, error() {}, warn: (m) => void warnings.push(m) }, async () => true);
    expect((await service.view()).global["board.maxCards"]?.ui).toBeNull();
    expect(warnings.some((w) => w.includes("settings.json"))).toBe(true);
  });
});

const VALID_PATHS = ["docs/decisions", "doc/entscheidungen-2", "a", "a.b/c_d-e", "docs/.hidden"];
const INVALID_PATHS: [string, string][] = [
  ["", "nicht leer"],
  ["/abs", "relativ"],
  ["C:/x", "relativ"],
  ["../x", ".."],
  ["a/../b", ".."],
  ["./a", "."],
  ["a//b", "leeren Segmente"],
  ["a\\b", "Trenner"],
  [".git/x", ".git"],
  ["a/.quine", ".quine"],
  [".quine", ".quine"],
  ["a/", "nicht mit /"],
  ["a\u0000b", "Steuerzeichen"],
  ["a\nb", "Steuerzeichen"],
  [" a", "Leerzeichen"],
  ["a b", "Zeichen"],
  ["ä", "Zeichen"],
  ["x".repeat(201), "200"],
];

describe("Einstellungen decisions.* (Entscheidung 0021, Baustein B)", () => {
  it("stehen im Register: Bereich project, Abschnitt decisions, Standardwerte; GET /api/settings ohne Schema", async () => {
    const record = REGISTRY.find((e) => e.key === "decisions.record");
    const path = REGISTRY.find((e) => e.key === "decisions.path");
    expect(record).toMatchObject({ type: "bool", scope: "project", default: false, section: "decisions" });
    expect(path).toMatchObject({ type: "string", scope: "project", default: "docs/decisions", section: "decisions", format: "repo-path" });
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "decisions.path")).toMatchObject({ type: "string", maxLength: 200 });
    expect(r.json.registry.find((e) => e.key === "decisions.path")).not.toHaveProperty("schema");
    expect(r.json.global).not.toHaveProperty("decisions.path");
    expect(r.json.sections.find((s) => s.id === "decisions")?.title).toBe("Entscheidungen");
  });

  it("PATCH nimmt Text an, null setzt zurück, Quelle project/default", async () => {
    const h = await setup();
    const p = await h.project();
    const get = await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`);
    expect(get.json.settings.find((s) => s.key === "decisions.path")).toMatchObject({ value: "docs/decisions", source: "default", own: null, global: null });
    const ok = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "decisions.path": "doc/entscheidungen", "decisions.record": true });
    expect(ok.json.settings.find((s) => s.key === "decisions.path")).toMatchObject({ value: "doc/entscheidungen", source: "project", own: "doc/entscheidungen" });
    expect(ok.json.settings.find((s) => s.key === "decisions.record")).toMatchObject({ value: true, source: "project" });
    const back = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "decisions.path": null });
    expect(back.json.settings.find((s) => s.key === "decisions.path")).toMatchObject({ value: "docs/decisions", source: "default", own: null });
    // nur je Projekt: global unbekannt
    expect((await h.api<ErrorReply>("PATCH", "/api/settings", { "decisions.path": "x" })).status).toBe(400);
  });

  it("falscher Typ: 400", async () => {
    const h = await setup();
    const p = await h.project();
    for (const body of [{ "decisions.path": 5 }, { "decisions.path": true }, { "decisions.record": "true" }, { "decisions.record": 1 }]) {
      const bad = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("Pfadprüfung: gültig / ungültig mit deutscher Meldung", async () => {
    const h = await setup();
    const p = await h.project();
    for (const path of VALID_PATHS) {
      expect(validateRepoPath(path), path).toBeNull();
      expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "decisions.path": path })).status, path).toBe(200);
    }
    for (const [path, reason] of INVALID_PATHS) {
      expect(validateRepoPath(path), JSON.stringify(path)).toContain(reason);
      const bad = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { "decisions.path": path });
      expect(bad.status, JSON.stringify(path)).toBe(400);
      expect(bad.json.error.message).toContain("Der Pfad");
    }
  });

  it("settings.json mit Text wird gelesen; ungültiger Pfad = kaputte Datei", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ projects: { p1: { "decisions.path": "doc/x", "decisions.record": true } } }));
    const service = new SettingsService(dataDir, silentLogger, async () => true);
    expect((await service.view()).projects).toEqual({ p1: { "decisions.path": "doc/x", "decisions.record": true } });

    const bad = tempDir();
    writeFileSync(join(bad, "settings.json"), JSON.stringify({ projects: { p1: { "decisions.path": "../x" } } }));
    const warnings: string[] = [];
    const broken = new SettingsService(bad, { debug() {}, info() {}, error() {}, warn: (m) => void warnings.push(m) }, async () => true);
    expect((await broken.view()).projects).toEqual({});
    expect(warnings.some((w) => w.includes("settings.json"))).toBe(true);
  });
});

describe("secrets.patterns: Typ choice", () => {
  const def = REGISTRY.find((e) => e.key === "secrets.patterns")!;

  it("steht im Register: Typ choice, nur je Projekt, Standard block, Optionen off/warn/block, Abschnitt Sicherheit, ohne Schema in der API", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    const entry = r.json.registry.find((e) => e.key === "secrets.patterns");
    expect(entry).toMatchObject({ scope: "project", type: "choice", default: "block", options: ["off", "warn", "block"], section: "security" });
    expect(entry).not.toHaveProperty("schema");
    expect(entry).not.toHaveProperty("unit");
    expect(r.json.global).not.toHaveProperty("secrets.patterns");
    expect(r.json.sections.find((s) => s.id === "security")?.title).toBe("Sicherheit");
  });

  it("globales PATCH lehnt den Schlüssel ab; Projekt-PATCH nimmt nur die Optionen, 400 bei allem anderen, null setzt zurück", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("PATCH", "/api/settings", { "secrets.patterns": "warn" })).status).toBe(400);
    for (const bad of ["WARN", "an", "", 1, true, {}, []]) {
      const r = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { "secrets.patterns": bad });
      expect(r.status).toBe(400);
      expect(r.json.error.message).toContain("secrets.patterns muss off, warn oder block sein");
    }
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: "block", source: "default" });
    const warn = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "secrets.patterns": "warn" });
    expect(warn.status).toBe(200);
    expect(warn.json.settings.find((s) => s.key === "secrets.patterns")).toMatchObject({ own: "warn", value: "warn", source: "project", global: null });
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: "warn", source: "project" });
    const back = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "secrets.patterns": null });
    expect(back.json.settings.find((s) => s.key === "secrets.patterns")).toMatchObject({ own: null, value: "block", source: "default" });
  });

  it("Antwort an den Worker (POST /worker/settings) enthält den Projektwert; die Datei speichert den Text", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "secrets.patterns": "off" });
    const reply = await h.worker<{ values: Record<string, unknown>; projects: Record<string, Record<string, unknown>> }>("/settings", {
      workerId: "w",
      effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } },
    });
    expect(reply.json.projects[p.id]).toEqual({ "secrets.patterns": "off" });
    expect(reply.json.values).not.toHaveProperty("secrets.patterns");
    expect(JSON.parse(readFileSync(join(h.dataDir, "settings.json"), "utf8")).projects[p.id]).toEqual({ "secrets.patterns": "off" });
  });

  it("settings.json mit ungültigem Wert wird ignoriert (Standard block)", async () => {
    const dir = tempDir();
    const p = "proj-1";
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ global: {}, projects: { [p]: { "secrets.patterns": "vielleicht" } } }));
    const service = new SettingsService(dir, silentLogger, async () => true);
    await service.load();
    expect(service.resolve(def, p)).toEqual({ value: "block", source: "default" });
  });
});

describe("review.agent: Typ choice (Entscheidung 0022, Baustein C)", () => {
  const def = REGISTRY.find((e) => e.key === "review.agent")!;

  it("steht im Register: Typ choice, nur je Projekt, Standard off, Optionen off/advise/gate, Abschnitt review", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    const entry = r.json.registry.find((e) => e.key === "review.agent");
    expect(entry).toMatchObject({ scope: "project", type: "choice", default: "off", options: ["off", "advise", "gate", "fix"], section: "review" });
    expect(entry).not.toHaveProperty("schema");
    expect(r.json.global).not.toHaveProperty("review.agent");
  });

  it("ungültiger Wert: 400 mit deutscher Meldung; gültige Werte und null setzen/zurücksetzen", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("PATCH", "/api/settings", { "review.agent": "gate" })).status).toBe(400);
    for (const bad of ["GATE", "an", "", 1, true, {}]) {
      const r = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": bad });
      expect(r.status).toBe(400);
      expect(r.json.error.message).toContain("review.agent muss off, advise, gate oder fix sein");
    }
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: "off", source: "default" });
    const gate = await h.api<ProjectSettings>("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "gate" });
    expect(gate.status).toBe(200);
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: "gate", source: "project" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": null });
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: "off", source: "default" });
  });
});

describe("review.fixRounds: Zahl 0–3 (Entscheidung 0027, Baustein C)", () => {
  const def = REGISTRY.find((e) => e.key === "review.fixRounds")!;

  it("Register: int, nur je Projekt, Standard 1, 0–3, Abschnitt review", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "review.fixRounds")).toMatchObject({ scope: "project", type: "int", default: 1, min: 0, max: 3, section: "review", zeroMeansOff: true });
    expect(h.quine.settings.resolve(def, (await h.project()).id)).toEqual({ value: 1, source: "default" });
  });

  it("ungültige Werte: 400 mit deutscher Meldung; 0 und 3 gelten", async () => {
    const h = await setup();
    const p = await h.project();
    const patch = (v: unknown) => h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { "review.fixRounds": v });
    expect((await patch(4)).json.error.message).toContain("review.fixRounds darf höchstens 3 sein");
    expect((await patch(-1)).json.error.message).toContain("review.fixRounds darf nicht negativ sein");
    expect((await patch(1.5)).json.error.message).toContain("review.fixRounds muss eine ganze Zahl sein");
    expect((await patch(0)).status).toBe(200);
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: 0, source: "project" });
    expect((await patch(3)).status).toBe(200);
  });
});

describe("review.changes: Typ choice (Entscheidung 0027, Baustein B)", () => {
  const def = REGISTRY.find((e) => e.key === "review.changes")!;

  it("steht im Register: Typ choice, nur je Projekt, Standard replan, Optionen replan/fix/auto, Abschnitt review", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "review.changes")).toMatchObject({ scope: "project", type: "choice", default: "replan", options: ["replan", "fix", "auto"], section: "review" });
    expect(r.json.global).not.toHaveProperty("review.changes");
  });

  it("ungültiger Wert: 400; fix setzen und zurücksetzen; neue Projekte starten mit auto", async () => {
    const h = await setup({ seedProjectDefaults: true });
    const p = await h.project();
    const bad = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, { "review.changes": "nein" });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toContain("review.changes muss replan, fix oder auto sein");
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: "auto", source: "project" }); // neue Projekte starten mit auto
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "review.changes": "fix" })).status).toBe(200);
    expect(h.quine.settings.resolve(def, p.id)).toEqual({ value: "fix", source: "project" });
  });
});

describe("checks.*: Prüfungen vor dem Push", () => {
  const def = (key: string) => REGISTRY.find((e) => e.key === key)!;
  const patch = async (h: Awaited<ReturnType<typeof setup>>, id: string, body: Record<string, unknown>) => h.api<ErrorReply>("PATCH", `/api/projects/${id}/settings`, body);

  it("stehen im Register: nur je Projekt, Standardwerte, Grenzen, Abschnitt checks", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.sections.find((s) => s.id === "checks")?.title).toBe("Prüfungen vor dem Push");
    expect(r.json.registry.find((e) => e.key === "checks.mode")).toMatchObject({ scope: "project", type: "choice", default: "agent", options: ["off", "agent", "enforce"], section: "checks" });
    expect(r.json.registry.find((e) => e.key === "checks.command")).toMatchObject({ scope: "project", type: "string", default: "", maxLength: 1000, section: "checks" });
    expect(r.json.registry.find((e) => e.key === "checks.maxRounds")).toMatchObject({ scope: "project", type: "int", min: 0, max: 3, default: 1, section: "checks" });
    expect(r.json.registry.find((e) => e.key === "checks.timeoutMinutes")).toMatchObject({ scope: "project", type: "int", min: 1, max: 120, default: 20, section: "checks" });
    for (const k of ["checks.mode", "checks.command", "checks.maxRounds", "checks.timeoutMinutes"]) expect(r.json.global).not.toHaveProperty(k);
    expect(def("checks.mode").schema.safeParse("enforce").success).toBe(true);
  });

  it("ungültige Werte: 400 mit deutscher Meldung; gültige Grenzen werden gespeichert", async () => {
    const h = await setup();
    const p = await h.project();
    for (const [key, bad, text] of [
      ["checks.mode", "streng", "checks.mode muss off, agent oder enforce sein"],
      ["checks.maxRounds", 4, "checks.maxRounds darf höchstens 3 sein"],
      ["checks.maxRounds", -1, "checks.maxRounds darf nicht negativ sein"],
      ["checks.timeoutMinutes", 0, "checks.timeoutMinutes muss mindestens 1 sein"],
      ["checks.timeoutMinutes", 121, "checks.timeoutMinutes darf höchstens 120 sein"],
      ["checks.command", "x".repeat(1001), "checks.command darf höchstens 1000 Zeichen lang sein"],
      ["checks.command", 5, "checks.command muss ein Text sein"],
    ] as const) {
      const r = await patch(h, p.id, { [key]: bad });
      expect(r.status).toBe(400);
      expect(r.json.error.message).toContain(text);
    }
    const ok = await patch(h, p.id, { "checks.mode": "enforce", "checks.command": "x".repeat(1000), "checks.maxRounds": 0, "checks.timeoutMinutes": 120 });
    expect(ok.status).toBe(200);
    expect(h.quine.settings.resolve(def("checks.maxRounds") as never, p.id)).toEqual({ value: 0, source: "project" });
  });
});

describe("sandbox.*", () => {
  const patch = async (h: Awaited<ReturnType<typeof setup>>, id: string, body: Record<string, unknown>) => h.api<ErrorReply>("PATCH", `/api/projects/${id}/settings`, body);

  it("stehen im Register: nur je Projekt, Standardwerte, Grenzen, Abschnitt sandbox", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.sections.find((s) => s.id === "sandbox")?.title).toBe("Vorbereitung der Sandbox");
    expect(r.json.registry.find((e) => e.key === "sandbox.setupCommand")).toMatchObject({ scope: "project", type: "string", default: "", maxLength: 1000, section: "sandbox" });
    expect(r.json.registry.find((e) => e.key === "sandbox.setupTimeoutMinutes")).toMatchObject({ scope: "project", type: "int", min: 1, max: 120, default: 10, unit: "count", section: "sandbox" });
    expect(r.json.registry.find((e) => e.key === "sandbox.setupFor")).toMatchObject({ scope: "project", type: "choice", options: ["without_review", "build_only", "all"], default: "without_review", section: "sandbox" });
    for (const k of ["sandbox.setupCommand", "sandbox.setupTimeoutMinutes", "sandbox.setupFor"]) expect(r.json.global).not.toHaveProperty(k);
  });

  it("ungültige Werte: 400; Grenzen werden gespeichert", async () => {
    const h = await setup();
    const p = await h.project();
    for (const [key, bad, text] of [
      ["sandbox.setupTimeoutMinutes", 0, "sandbox.setupTimeoutMinutes muss mindestens 1 sein"],
      ["sandbox.setupTimeoutMinutes", 121, "sandbox.setupTimeoutMinutes darf höchstens 120 sein"],
      ["sandbox.setupCommand", "x".repeat(1001), "sandbox.setupCommand darf höchstens 1000 Zeichen lang sein"],
      ["sandbox.setupCommand", 5, "sandbox.setupCommand muss ein Text sein"],
      ["sandbox.setupFor", "review", "sandbox.setupFor muss without_review, build_only oder all sein"],
    ] as const) {
      const r = await patch(h, p.id, { [key]: bad });
      expect(r.status).toBe(400);
      expect(r.json.error.message).toContain(text);
    }
    const ok = await patch(h, p.id, { "sandbox.setupCommand": "x".repeat(1000), "sandbox.setupTimeoutMinutes": 120, "sandbox.setupFor": "all" });
    expect(ok.status).toBe(200);
  });
});

describe("review.runTests, review.testCommand, review.testTimeoutMinutes", () => {
  it("stehen im Register: nur je Projekt, Standardwerte, Grenzen, Abschnitt review", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "review.runTests")).toMatchObject({ scope: "project", type: "choice", options: ["off", "changed", "custom"], default: "off", section: "review" });
    expect(r.json.registry.find((e) => e.key === "review.testCommand")).toMatchObject({ scope: "project", type: "string", default: "", maxLength: 1000, section: "review" });
    expect(r.json.registry.find((e) => e.key === "review.testTimeoutMinutes")).toMatchObject({ scope: "project", type: "int", min: 1, max: 120, default: 10, unit: "count", section: "review" });
    for (const k of ["review.runTests", "review.testCommand", "review.testTimeoutMinutes"]) expect(r.json.global).not.toHaveProperty(k);
  });

  it("ungültige Werte: 400; Grenzen werden gespeichert", async () => {
    const h = await setup();
    const p = await h.project();
    const patch = (body: Record<string, unknown>) => h.api<ErrorReply>("PATCH", `/api/projects/${p.id}/settings`, body);
    for (const [key, bad, text] of [
      ["review.runTests", "all", "review.runTests muss off, changed oder custom sein"],
      ["review.testCommand", "x".repeat(1001), "review.testCommand darf höchstens 1000 Zeichen lang sein"],
      ["review.testCommand", 5, "review.testCommand muss ein Text sein"],
      ["review.testTimeoutMinutes", 0, "review.testTimeoutMinutes muss mindestens 1 sein"],
      ["review.testTimeoutMinutes", 121, "review.testTimeoutMinutes darf höchstens 120 sein"],
      ["review.testTimeoutMinutes", 1.5, "review.testTimeoutMinutes muss eine ganze Zahl"],
    ] as const) {
      const r = await patch({ [key]: bad });
      expect(r.status).toBe(400);
      expect(r.json.error.message).toContain(text);
    }
    expect((await patch({ "review.runTests": "custom", "review.testCommand": "x".repeat(1000), "review.testTimeoutMinutes": 120 })).status).toBe(200);
  });
});

describe("project.paused", () => {
  it("steht im Register: bool, nur je Projekt, Standard false, Abschnitt Allgemein", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "project.paused")).toMatchObject({ scope: "project", type: "bool", default: false, section: "general" });
  });
});

describe("merge.* (Entscheidung 0030): Abschnitt „Mergen“", () => {
  const find = (key: string) => REGISTRY.find((e) => e.key === key)!;

  it("stehen im Register: nur je Projekt, Abschnitt merge, Standardwerte, Grenzen", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "merge.auto")).toMatchObject({ scope: "project", type: "bool", default: false, section: "merge" });
    expect(r.json.registry.find((e) => e.key === "merge.maxPerDay")).toMatchObject({ scope: "project", type: "int", min: 0, max: 50, default: 10, section: "merge", zeroMeansOff: true });
    expect(r.json.registry.find((e) => e.key === "merge.updateBranch")).toMatchObject({ scope: "project", type: "choice", options: ["overlap", "always", "off"], default: "overlap", section: "merge" });
    const human = r.json.registry.find((e) => e.key === "merge.alwaysHuman");
    expect(human).toMatchObject({ scope: "project", type: "string", multiline: true, section: "merge" });
    expect((human as { default: string }).default.split("\n")).toEqual(["packages/plugin-sdk/**", ".github/**", "docs/decisions/**", "AGENTS.md", "CLAUDE.md", ".quine/**", "deploy/**"]);
    expect(r.json.sections.find((s) => s.id === "merge")?.title).toBe("Mergen");
    for (const key of ["merge.auto", "merge.updateBranch", "merge.maxPerDay", "merge.alwaysHuman"]) expect(r.json.global).not.toHaveProperty(key);
  });

  it("globales PATCH lehnt sie ab; Projekt-PATCH prüft Grenzen und Typen, null setzt zurück", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await h.api("PATCH", "/api/settings", { "merge.auto": true })).status).toBe(400);
    const patch = (values: Record<string, unknown>) => h.api("PATCH", `/api/projects/${p.id}/settings`, values);
    for (const bad of [{ "merge.auto": "ja" }, { "merge.maxPerDay": -1 }, { "merge.maxPerDay": 51 }, { "merge.maxPerDay": 1.5 }, { "merge.alwaysHuman": 5 }, { "merge.alwaysHuman": "x".repeat(4001) }, { "merge.updateBranch": "sometimes" }]) expect((await patch(bad)).status).toBe(400);
    expect((await patch({ "merge.auto": true, "merge.maxPerDay": 0, "merge.alwaysHuman": "" })).status).toBe(200);
    expect(h.quine.settings.resolve(find("merge.auto") as never, p.id)).toEqual({ value: true, source: "project" });
    expect(h.quine.settings.resolve(find("merge.alwaysHuman") as never, p.id)).toEqual({ value: "", source: "project" });
    expect(h.quine.settings.resolve(find("merge.updateBranch") as never, p.id)).toEqual({ value: "overlap", source: "default" });
    expect((await patch({ "merge.updateBranch": "always" })).status).toBe(200);
    expect(h.quine.settings.resolve(find("merge.updateBranch") as never, p.id)).toEqual({ value: "always", source: "project" });
    await patch({ "merge.auto": null, "merge.maxPerDay": null, "merge.alwaysHuman": null, "merge.updateBranch": null });
    expect(h.quine.settings.resolve(find("merge.auto") as never, p.id)).toEqual({ value: false, source: "default" });
    expect(h.quine.settings.resolve(find("merge.maxPerDay") as never, p.id)).toEqual({ value: 10, source: "default" });
  });
});

describe("Sicherungs-Branches aufräumen (Entscheidung 0031)", () => {
  it("snapshot.retentionDays, retentionDaysFailed und cleanup: Standardwerte und Grenzen 1–365", async () => {
    const h = await setup();
    const p = await h.project();
    const view = async () => (await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`)).json.settings;
    const get = async (key: string) => (await view()).find((s) => s.key === key);
    expect(await get("snapshot.retentionDays")).toMatchObject({ value: 7, source: "default", min: 1, max: 365 });
    expect(await get("snapshot.retentionDaysFailed")).toMatchObject({ value: 30, source: "default", min: 1, max: 365 });
    expect(await get("snapshot.cleanup")).toMatchObject({ value: true, source: "default" });
    for (const key of ["snapshot.retentionDays", "snapshot.retentionDaysFailed"]) {
      for (const bad of [0, 366, 1.5, "7"]) expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { [key]: bad })).status).toBe(400);
      for (const ok of [1, 365]) expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { [key]: ok })).status).toBe(200);
    }
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "snapshot.cleanup": "nein" })).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", { "snapshot.retentionDays": 0 })).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", { "snapshot.cleanup": false })).status).toBe(200);
  });
});

describe("Aufbewahrung der Lauf-Dateien (runs.*)", () => {
  it("Standardwerte, Grenzen und Geltungsbereich", async () => {
    const h = await setup();
    const p = await h.project();
    const view = async () => (await h.api<ProjectSettings>("GET", `/api/projects/${p.id}/settings`)).json.settings;
    const get = async (key: string) => (await view()).find((s) => s.key === key);
    expect(await get("runs.retentionDays")).toMatchObject({ value: 90, source: "default", min: 1, max: 3650 });
    expect(await get("runs.retentionDaysFailed")).toMatchObject({ value: 30, source: "default", min: 1, max: 3650 });
    expect(await get("runs.maxTotalMb")).toBeUndefined(); // nur global
    for (const key of ["runs.retentionDays", "runs.retentionDaysFailed"]) {
      for (const bad of [0, 3651, 1.5, "7"]) expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { [key]: bad })).status).toBe(400);
      expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { [key]: 3650 })).status).toBe(200);
    }
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "runs.maxTotalMb": 10 })).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", { "runs.maxTotalMb": -1 })).status).toBe(400);
    expect((await h.api("PATCH", "/api/settings", { "runs.maxTotalMb": 0 })).status).toBe(200);
    expect((await h.api("PATCH", "/api/settings", { "runs.maxTotalMb": 1024 })).status).toBe(200);
  });
});
