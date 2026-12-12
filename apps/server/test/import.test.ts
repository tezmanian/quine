import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { createApp } from "../src/app.js";
import { exportFileSchema, type ExportFile } from "../src/transfer/format.js";
import type { ImportReport } from "../src/transfer/import.js";
import { authFakeState, loginAs, setup, type Harness, type SetupOptions } from "./helpers.js";
import { exportAll, runImport, upload, type Err, type Reply } from "./import-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const DIFF = Buffer.concat([Buffer.from("diff --git a/a.txt b/a.txt\n+Grüße\n"), Buffer.from([0, 1, 2, 255, 254, 7, 8])]);

const parse = (buf: Buffer): ExportFile => exportFileSchema.parse(JSON.parse(gunzipSync(buf).toString("utf8")));
const importsDir = (h: Harness): string => join(h.dataDir, "imports");
const importFiles = (h: Harness): string[] => (existsSync(importsDir(h)) ? readdirSync(importsDir(h)) : []);

export interface Seed {
  h: Harness;
  projectId: string;
  taskId: string;
  planId: string;
  buildRunId: string;
  /** Aufgabe mitten in der Planung (Lauf läuft) */
  planningTaskId: string;
  planningRunId: string;
}

type Priv = (o: unknown, name: string, ...args: unknown[]) => Promise<unknown>;
const priv: Priv = (o, name, ...args) => (o as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args);

/** Quelle: Projekt, Aufgabe mit Plan und gescheitertem build-Lauf (Patch, Ereignisse, Zustand in allen vier Dateien) und eine Aufgabe mitten in der Planung. */
export async function seed(options: SetupOptions = {}): Promise<Seed> {
  const h = await setup({ ...options, config: { lockMs: 60_000, maxAttempts: 1, ...options.config } });
  const p = await h.project({ name: "Quellprojekt", repoUrl: "https://example.test/acme/widgets.git" });
  const t = await h.task(p.id, { title: "Geheimer Titel", body: "Beschreibung der Aufgabe" });
  await h.queued(t.id);
  const plan = (await h.quine.storage.plans.list({ taskId: t.id }))[0];
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim || !plan) throw new Error("Aufbau fehlgeschlagen");
  await h.quine.patches.save(claim.run.id, DIFF);
  expect((await h.worker(`/jobs/${claim.job.id}/fail`, { lockToken: claim.job.lockToken, error: "kaputt" })).status).toBe(200);
  const lines = [1, 2, 3].map((seq) => JSON.stringify({ at: "2026-12-08T10:00:00.000Z", seq, event: { type: "log", text: `Zeile ${seq}` } }));
  writeFileSync(join(h.dataDir, "runs", `${claim.run.id}.jsonl`), `${lines.join("\n")}\n`);
  // Zustand der Dateien über die echten Objekte im Speicher
  const q = h.quine as unknown as { intake: object; reviewAgent: object };
  const deps = (h.quine.exporter as unknown as { deps: Record<string, object> }).deps;
  await priv(deps["review"], "remember", t.id, { id: "rev1", createdAt: "2026-12-08T09:00:00.000Z" });
  await priv(deps["ci"], "mutate", (s: { tasks: Record<string, unknown> }) => {
    s.tasks[t.id] = { handledCommits: { [`${"a".repeat(40)}`]: { state: "commented" } }, fixAttempts: 2 };
  });
  await priv(q.reviewAgent, "mutate", (s: { tasks: Record<string, unknown>; results: Record<string, unknown> }) => {
    s.tasks[t.id] = { pending: "c".repeat(40), reviewed: ["b".repeat(40)], gated: [], gateRequests: 1 };
    s.results[claim.run.id] = { taskId: t.id, commit: "b".repeat(40), at: "2026-12-08T09:30:00.000Z", findings: [{ severity: "minor", file: "a.ts", reason: "ok" }] };
  });
  await h.quine.runUsage.record(claim.run.id, { taskId: t.id, projectId: p.id, stage: "build" }, [{ type: "usage", tokens: 5696, costUsd: 0.0312, models: [{ model: "claude-sonnet-5-5", input: 580, costUsd: 0.0312 }] }]);
  const intake = q.intake as unknown as { load(): Promise<Record<string, unknown>>; save(): Promise<void> };
  const st = (await intake.load()) as { since: Record<string, string>; reported: string[]; externalBlockers: Record<string, string[]>; planCommentAt: Record<string, string>; outbox: unknown[] };
  st.since[p.id] = "2026-12-08T08:00:00.000Z";
  st.reported.push(`replan:${t.id}:${plan.id}:x`);
  st.externalBlockers[t.id] = ["#12"];
  st.planCommentAt[plan.id] = "2026-12-08T08:30:00.000Z";
  await intake.save();
  // eine zweite Aufgabe mitten in der Planung
  const t2 = await h.task(p.id, { title: "Wird geplant" });
  const planClaim = await h.claim({ kinds: ["plan"] });
  if (!planClaim || planClaim.task.id !== t2.id) throw new Error("Plan-Job nicht vergeben");
  expect((await h.getTask(t2.id)).status).toBe("planning");
  expect(planClaim.run.status).toBe("running");
  // eine ignorierte Abhängigkeit mit Verlauf-Eintrag (Entscheidung 0028)
  await h.quine.storage.tasks.update(t.id, { dependsOn: [t2.id], ignoredDependencies: [t2.id] });
  await priv(deps["ignoreLog"], "record", t.id, { dependencyId: t2.id, by: "ada", at: "2026-12-08T09:45:00.000Z" });
  // globale Einstellung, Projektwert, Plugin-Konfiguration
  expect((await h.api("PATCH", "/api/settings", { "agent.timeoutMs": 7_200_000 })).status).toBe(200);
  expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "ci.maxFixAttempts": 4 })).status).toBe(200);
  expect((await h.api("PUT", "/api/plugins/@quine/plugin-scm-fake/config", { defaultBase: "develop" })).status).toBe(200);
  return { h, projectId: p.id, taskId: t.id, planId: plan.id, buildRunId: claim.run.id, planningTaskId: t2.id, planningRunId: planClaim.run.id };
}

const EVERYTHING = (projectId: string): unknown => ({ projects: [{ id: projectId, tasks: true, events: true }], global: true, plugins: true });

/** Was die Quelle nach dem Umzug zeigen muss: unterbrochene Arbeit ist `failed` („beim Umzug unterbrochen“). */
function arrived(file: ExportFile): ExportFile {
  const copy = structuredClone(file);
  for (const p of copy.projects) {
    for (const t of p.tasks ?? []) {
      if (t.task.status === "planning" || t.task.status === "running") t.task.status = "failed";
      for (const r of t.runs) {
        if (["queued", "running", "limit-paused"].includes(r.status)) {
          r.status = "failed";
          r.summary = "beim Umzug unterbrochen";
        }
      }
      for (const e of t.state.intake?.outbox ?? []) if (e.kind === "status" && (e.value === "planning" || e.value === "running")) e.value = "failed";
    }
  }
  return copy;
}

const everything = (f: ExportFile): unknown => ({ projects: f.projects, global: f.global, plugins: f.plugins });

function capture(): { log: Logger; lines: { level: string; msg: string; data: unknown }[] } {
  const lines: { level: string; msg: string; data: unknown }[] = [];
  const at = (level: string) => (msg: string, data?: unknown) => void lines.push({ level, msg, data });
  return { log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }, lines };
}

async function dbDump(h: Harness): Promise<string> {
  const q = h.quine.storage;
  return JSON.stringify({ projects: await q.projects.list(), tasks: await q.tasks.list(), plans: await q.plans.list(), runs: await q.runs.list(), users: await q.auth?.users.list(), identities: await q.auth?.identities.list() });
}

/** Alle Dateien im Datenordner (relativ) mit Inhalt, außer `imports/`, dem Audit-Log (es schreibt jeden Aufruf mit) und der Datenbank. */
function fileDump(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (full === join(dir, "imports") || full === join(dir, "audit") || name === "quine.db") continue;
      if (statSync(full).isDirectory()) walk(full);
      else out[full.slice(dir.length)] = readFileSync(full).toString("base64");
    }
  };
  walk(dir);
  return out;
}

describe("Import: Rundreise", () => {
  it("Export → Vorschau → Import in eine leere Instanz ergibt dieselben Daten (bis auf unterbrochene Arbeit)", async () => {
    const src = await seed();
    const exported = await exportAll(src.h, EVERYTHING(src.projectId));
    const target = await setup();
    const preview = await upload(target, exported);
    expect(preview.status).toBe(200);
    const res = await runImport(target, preview.json.importId, { projects: { [src.projectId]: "uebernehmen" }, global: true, plugins: true });
    expect(res.status).toBe(200);
    expect(res.json.imported).toMatchObject({ projects: 1, tasks: 2, plans: 1, runs: 3, patches: 1, eventLines: 3, global: true, plugins: 1, projectSettings: 1, interruptedTasks: 1, interruptedRuns: 1 });
    expect(res.json.skippedTotal).toBe(0);
    expect(res.json.warnings.some((w) => w.includes("unterbrochen"))).toBe(true);

    const again = parse(await exportAll(target, EVERYTHING(src.projectId)));
    expect(everything(again)).toEqual(everything(arrived(parse(exported))));
    // Datenbank: IDs bleiben, Aufgabe mitten in der Planung ist failed, ihr Lauf auch
    expect((await target.quine.storage.tasks.get(src.planningTaskId))?.status).toBe("failed");
    expect(await target.quine.storage.runs.get(src.planningRunId)).toMatchObject({ status: "failed", summary: "beim Umzug unterbrochen" });
    expect((await target.quine.storage.tasks.get(src.taskId))?.status).toBe("failed"); // war schon failed (Quelle: build gescheitert)
    // Patch, Ereignisse, Dateien
    expect(Buffer.from((await target.quine.patches.info(src.buildRunId)) ? readFileSync(join(target.dataDir, "runs", src.buildRunId, "changes.patch")) : Buffer.alloc(0)).equals(DIFF)).toBe(true);
    expect(readFileSync(join(target.dataDir, "runs", `${src.buildRunId}.jsonl`), "utf8").trim().split("\n")).toHaveLength(3);
    expect((await target.quine.storage.tasks.get(src.taskId))?.ignoredDependencies).toEqual([src.planningTaskId]);
    expect(JSON.parse(readFileSync(join(target.dataDir, "ignored-dependencies.json"), "utf8"))).toEqual({ tasks: { [src.taskId]: [{ dependencyId: src.planningTaskId, by: "ada", at: "2026-12-08T09:45:00.000Z" }] } });
    expect(JSON.parse(readFileSync(join(target.dataDir, "review-agent.json"), "utf8"))).toMatchObject({ tasks: { [src.taskId]: { gateRequests: 1 } }, results: { [src.buildRunId]: { taskId: src.taskId } } });
    expect(JSON.parse(readFileSync(join(target.dataDir, "run-usage.json"), "utf8"))).toMatchObject({ runs: { [src.buildRunId]: { taskId: src.taskId, stage: "build", tokens: 5696, costUsd: 0.0312 } } });
    expect(JSON.parse(readFileSync(join(target.dataDir, "settings.json"), "utf8"))).toMatchObject({ projects: { [src.projectId]: { "ci.maxFixAttempts": 4 } } });
    expect(JSON.parse(readFileSync(join(target.dataDir, "plugins.json"), "utf8"))["@quine/plugin-scm-fake"]).toEqual({ defaultBase: "develop" });
    // Jobs und Sperren kommen nie mit
    expect(await target.quine.storage.jobs.claim(["plan", "build", "review"], 1000)).toBeUndefined();
    // die Datei ist verbraucht
    expect(importFiles(target)).toEqual([]);
    expect((await runImport(target, preview.json.importId, {})).status).toBe(404);
  });

  it("zweiter Import derselben Datei: alles vorhanden, Datenbank und Dateien unverändert", async () => {
    const src = await seed();
    const exported = await exportAll(src.h, EVERYTHING(src.projectId));
    const target = await setup();
    const first = await upload(target, exported);
    await runImport(target, first.json.importId, { projects: { [src.projectId]: "uebernehmen" } });
    const dbBefore = await dbDump(target);
    const filesBefore = fileDump(target.dataDir);
    const second = await upload(target, exported);
    expect(second.json.projects[0]).toMatchObject({ state: "existing", newTasks: 0 });
    const res = await runImport(target, second.json.importId, { projects: { [src.projectId]: "einstellungen-ueberschreiben" } });
    expect(res.status).toBe(200);
    expect(res.json.imported).toMatchObject({ projects: 0, tasks: 0, plans: 0, runs: 0, patches: 0, eventLines: 0 });
    expect(res.json.skippedTotal).toBe(0);
    expect(await dbDump(target)).toBe(dbBefore);
    expect(fileDump(target.dataDir)).toEqual(filesBefore);
  });
});

describe("Import: Vorschau", () => {
  it("schreibt nichts außer der Upload-Datei und zeigt neu/vorhanden, Zahlen, fehlende Plugins, Unterschiede und Warnungen", async () => {
    const src = await seed();
    const exported = await exportAll(src.h, EVERYTHING(src.projectId));
    // Ziel: gleiches Repo schon vorhanden (andere ID), andere Plugin-Konfiguration, anderer globaler Wert
    const target = await setup();
    const existing = await target.project({ name: "Schon da", repoUrl: "https://example.test/ACME/widgets" });
    expect((await target.api("PATCH", "/api/settings", { "agent.timeoutMs": 1_000_000 })).status).toBe(200);
    expect((await target.api("PUT", "/api/plugins/@quine/plugin-scm-fake/config", { defaultBase: "trunk" })).status).toBe(200);
    const dbBefore = await dbDump(target);
    const filesBefore = fileDump(target.dataDir);
    const r = await upload(target, exported);
    expect(r.status).toBe(200);
    expect(await dbDump(target)).toBe(dbBefore);
    expect(fileDump(target.dataDir)).toEqual(filesBefore);
    expect(importFiles(target)).toEqual([`${r.json.importId}.json.gz`]);
    expect(statSync(join(importsDir(target), importFiles(target)[0] ?? "")).mode & 0o777).toBe(0o600);
    expect(r.json.projects).toHaveLength(1);
    expect(r.json.projects[0]).toMatchObject({ id: src.projectId, state: "existing", existingId: existing.id, tasks: 2, newTasks: 2, plans: 1, runs: 3, patches: 1, eventLines: 3, missingPlugins: [] });
    expect(r.json.global?.differences.map((d) => d.key)).toContain("agent.timeoutMs");
    expect(r.json.plugins).toEqual([{ name: "@quine/plugin-scm-fake", loaded: true, state: "different", differingKeys: ["defaultBase"] }]);
    expect(Date.parse(r.json.expiresAt) - Date.now()).toBeGreaterThan(29 * 60_000);
    // Plugin fehlt: Projekt mit unbekanntem scmPlugin und Tracker → Warnungen
    const file = parse(exported);
    const p0 = file.projects[0];
    if (!p0) throw new Error("kein Projekt");
    p0.project.scmPlugin = "@quine/plugin-gibt-es-nicht";
    p0.project.trackerPlugin = "@quine/plugin-tracker-fake";
    const fresh = await setup();
    const w = await upload(fresh, gzipSync(JSON.stringify(file)));
    expect(w.status).toBe(200);
    expect(w.json.projects[0]).toMatchObject({ state: "new", missingPlugins: ["@quine/plugin-gibt-es-nicht"] });
    expect(w.json.warnings.some((x) => x.includes("@quine/plugin-gibt-es-nicht"))).toBe(true);
    expect(w.json.warnings.some((x) => x.includes("QUINE_INTAKE_POLL_MS=0"))).toBe(true);
  });

  it("Benutzer: neu/vorhanden, Warnung bei auth-local ohne Passwort; ohne auth-Plugin ein Hinweis", async () => {
    const src = await setup({ auth: { allowedUsers: ["ada", "bob"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" } });
    const ada = (await loginAs(src, "ada")).json;
    await loginAs(src, "bob");
    const exported = await exportAll(src, { users: true }, ada.sessionToken);
    const file = parse(exported);
    expect(file.users).toHaveLength(2);
    file.users?.push({ id: "local-1", displayName: "Lokal", role: "member", disabled: false, createdAt: "2026-01-01T00:00:00.000Z", identities: [{ provider: "local", subject: "lokal" }] });
    const data = gzipSync(JSON.stringify(file));
    const target = await setup({ auth: { allowedUsers: ["ada", "zed"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" } });
    const adminT = (await loginAs(target, "ada")).json;
    const r = await upload(target, data, adminT.sessionToken);
    expect(r.status).toBe(200);
    expect(r.json.users?.authActive).toBe(true);
    const state = Object.fromEntries((r.json.users?.items ?? []).map((u) => [u.displayName, u.state]));
    expect(state).toMatchObject({ ada: "existing", bob: "new", Lokal: "new" });
    expect(r.json.warnings.some((w) => w.includes("auth-local") && w.includes("Passwort"))).toBe(true);
    const plain = await setup();
    const n = await upload(plain, data);
    expect(n.json.users?.authActive).toBe(false);
    expect(n.json.warnings.some((w) => w.includes("kein auth-Plugin"))).toBe(true);
  });
});

describe("Import: Entscheidungen", () => {
  /** Quelle mit Projekt A (Aufgaben) und B (nur Einstellungen); Ziel leer. */
  async function two(): Promise<{ src: Seed; other: string; exported: Buffer }> {
    const src = await seed();
    const other = await src.h.project({ name: "Zweites", repoUrl: "https://example.test/acme/zwei.git" });
    await src.h.task(other.id, { title: "Andere Aufgabe" });
    expect((await src.h.api("PATCH", `/api/projects/${other.id}/settings`, { "ci.maxFixAttempts": 1 })).status).toBe(200);
    const exported = await exportAll(src.h, { projects: [{ id: src.projectId, tasks: true }, { id: other.id, tasks: true }], global: true, plugins: true });
    return { src, other: other.id, exported };
  }

  it("Projekt überspringen: nichts davon kommt an (auch keine Aufgaben und Einstellungen)", async () => {
    const { src, other, exported } = await two();
    const target = await setup();
    const up = await upload(target, exported);
    const res = await runImport(target, up.json.importId, { projects: { [other]: "uebernehmen" } });
    expect(res.status).toBe(200);
    expect((await target.quine.storage.projects.list()).map((p) => p.id)).toEqual([other]);
    expect((await target.quine.storage.tasks.list()).map((t) => t.projectId)).toEqual([other]);
    expect(res.json.skipped).toContainEqual({ kind: "project", id: src.projectId, reason: "übersprungen (Entscheidung)" });
    expect(res.json.imported.global).toBe(false);
    expect(existsSync(join(target.dataDir, "plugins.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(target.dataDir, "settings.json"), "utf8"))).toEqual({ global: {}, projects: { [other]: { "ci.maxFixAttempts": 1 } } });
  });

  it("global ja/nein und plugins ja/nein einzeln", async () => {
    const { src, exported } = await two();
    const target = await setup();
    const a = await upload(target, exported);
    const r1 = await runImport(target, a.json.importId, { global: true });
    expect(r1.json.imported).toMatchObject({ global: true, plugins: 0, projects: 0 });
    expect((await target.api<{ global: Record<string, { ui: unknown }> }>("GET", "/api/settings")).json.global["agent.timeoutMs"]?.ui).toBe(7_200_000);
    expect(existsSync(join(target.dataDir, "plugins.json"))).toBe(false);
    const b = await upload(target, exported);
    const r2 = await runImport(target, b.json.importId, { plugins: true });
    expect(r2.json.imported).toMatchObject({ global: false, plugins: 1 });
    expect(JSON.parse(readFileSync(join(target.dataDir, "plugins.json"), "utf8"))["@quine/plugin-scm-fake"]).toEqual({ defaultBase: "develop" });
    expect((await target.quine.storage.projects.list()).length).toBe(0);
    expect(src.projectId).toBeDefined();
  });

  it("vorhandenes Projekt (gleiches Repo): überspringen ändert nichts; Einstellungen überschreiben ergänzt nur fehlende Aufgaben", async () => {
    const { src, exported } = await two();
    const target = await setup();
    const mine = await target.project({ name: "Mein Name", repoUrl: "https://example.test/acme/widgets" });
    expect((await target.api("PATCH", `/api/projects/${mine.id}/settings`, { "ci.maxFixAttempts": 9 })).status).toBe(200);
    // eine Aufgabe der Datei gibt es schon (gleiche ID, gleicher Inhalt), eine andere Aufgabe von mir bleibt unberührt
    const srcTask = await src.h.quine.storage.tasks.get(src.taskId);
    if (!srcTask) throw new Error("fehlt");
    await target.quine.storage.tasks.insert({ ...srcTask, projectId: mine.id });
    const own = await target.task(mine.id, { title: "Meine eigene" });
    const before = JSON.stringify(await target.quine.storage.tasks.list());

    const skipIt = await upload(target, exported);
    const skipped = await runImport(target, skipIt.json.importId, { projects: { [src.projectId]: "ueberspringen" } });
    expect(skipped.json.imported).toMatchObject({ projects: 0, tasks: 0 });
    expect(JSON.stringify(await target.quine.storage.tasks.list())).toBe(before);
    expect(JSON.parse(readFileSync(join(target.dataDir, "settings.json"), "utf8")).projects[mine.id]).toEqual({ "ci.maxFixAttempts": 9 });

    const over = await upload(target, exported);
    expect(over.json.projects.find((p) => p.id === src.projectId)).toMatchObject({ state: "existing", existingId: mine.id, newTasks: 1 });
    const res = await runImport(target, over.json.importId, { projects: { [src.projectId]: "einstellungen-ueberschreiben" } });
    expect(res.status).toBe(200);
    expect(res.json.imported).toMatchObject({ projects: 0, tasks: 1, projectSettings: 1 });
    // Name des vorhandenen Projekts bleibt, Einstellungen sind die der Datei, die fehlende Aufgabe hängt am vorhandenen Projekt
    expect((await target.quine.storage.projects.get(mine.id))?.name).toBe("Mein Name");
    expect(JSON.parse(readFileSync(join(target.dataDir, "settings.json"), "utf8")).projects[mine.id]).toEqual({ "ci.maxFixAttempts": 4 });
    const planning = await target.quine.storage.tasks.get(src.planningTaskId);
    expect(planning).toMatchObject({ projectId: mine.id, status: "failed" });
    // die vorhandenen Aufgaben sind bitweise unverändert
    const after = await target.quine.storage.tasks.list();
    for (const t of JSON.parse(before) as { id: string }[]) expect(JSON.stringify(after.find((x) => x.id === t.id))).toBe(JSON.stringify(t));
    expect(own.id).toBeDefined();
  });

  it("falsche Kombinationen und unbekannte Einträge: 422, nichts geschrieben, Datei bleibt", async () => {
    const { src, other, exported } = await two();
    const target = await setup();
    const mine = await target.project({ repoUrl: "https://example.test/acme/widgets" });
    const up = await upload(target, exported);
    const dbBefore = await dbDump(target);
    for (const decisions of [
      { projects: { [other]: "einstellungen-ueberschreiben" } }, // ist neu: nichts zu überschreiben
      { projects: { "gibt-es-nicht": "uebernehmen" } },
      { users: { nobody: { create: true, role: false } } },
    ]) {
      const r = await runImport(target, up.json.importId, decisions);
      expect([JSON.stringify(decisions), r.status]).toEqual([JSON.stringify(decisions), 422]);
      expect(r.json.error.code).toBe("invalid_decisions");
    }
    expect(await dbDump(target)).toBe(dbBefore);
    expect(importFiles(target)).toHaveLength(1);
    expect(mine.id).toBeDefined();
    const bad = await upload(await setup(), exported);
    const r2 = await runImport(target, bad.json.importId, {});
    expect(r2.status).toBe(404);
  });

  it("ID-Kollision: gleiche ID mit anderem Inhalt (Aufgabe, Plan, Lauf, Projekt) wird übersprungen und genannt; Vorhandenes bleibt", async () => {
    const src = await seed();
    const other = await src.h.project({ name: "Anderes", repoUrl: "https://example.test/acme/anders.git" });
    const exported = await exportAll(src.h, { projects: [{ id: src.projectId, tasks: true, events: true }, { id: other.id }] });
    const target = await setup();
    // Projekt-ID belegt mit anderem Repo
    const store = target.quine.storage;
    await store.projects.insert({ id: other.id, name: "Fremd", repoUrl: "https://example.test/x/y", scmPlugin: "@quine/plugin-scm-fake", automation: "suggest", intakeLabel: "factory", maxParallelRuns: 2 });
    // Zielprojekt gleiches Repo, darin: Aufgabe mit gleicher ID aber anderem Titel
    const mine = await store.projects.insert({ id: src.projectId, name: "Mein", repoUrl: "https://example.test/acme/widgets.git", scmPlugin: "@quine/plugin-scm-fake", automation: "suggest", intakeLabel: "factory", maxParallelRuns: 2 });
    const srcTask = await src.h.quine.storage.tasks.get(src.taskId);
    if (!srcTask) throw new Error("fehlt");
    await store.tasks.insert({ ...srcTask, projectId: mine.id, title: "Anderer Titel" });
    // Plan der frischen Aufgabe (planning-Aufgabe hat keinen): Lauf-ID der planning-Aufgabe belegt von einer anderen Aufgabe
    const mineOther = await store.tasks.insert({ ...srcTask, id: "t-eigen", title: "Eigene" });
    const runSrc = await src.h.quine.storage.runs.get(src.planningRunId);
    if (!runSrc) throw new Error("fehlt");
    await store.runs.insert({ ...runSrc, taskId: mineOther.id, summary: "ganz anders" });
    const dbBefore = await dbDump(target);

    const up = await upload(target, exported);
    const res = await runImport(target, up.json.importId, { projects: { [src.projectId]: "einstellungen-ueberschreiben", [other.id]: "uebernehmen" } });
    expect(res.status).toBe(200);
    const reasons = Object.fromEntries(res.json.skipped.map((s) => [`${s.kind}:${s.id}`, s.reason]));
    expect(reasons[`project:${other.id}`]).toMatch(/ID-Kollision/);
    expect(reasons[`task:${src.taskId}`]).toMatch(/ID-Kollision/);
    expect(reasons[`run:${src.planningRunId}`]).toMatch(/ID-Kollision/);
    // geschrieben wurde nur, was frei war: die Aufgabe in Planung samt ihrem (kollidierenden) Lauf
    expect((await store.tasks.get(src.taskId))?.title).toBe("Anderer Titel");
    expect((await store.runs.get(src.planningRunId))?.summary).toBe("ganz anders");
    expect((await store.projects.get(other.id))?.name).toBe("Fremd");
    expect(res.json.imported.runs).toBe(0);
    expect(await store.tasks.get(src.planningTaskId)).toMatchObject({ status: "failed" });
    // Patch und Ereignisse der kollidierenden Aufgabe kommen nicht an
    expect(existsSync(join(target.dataDir, "runs", src.buildRunId))).toBe(false);
    expect(await dbDump(target)).not.toBe(dbBefore); // die freie Aufgabe ist da
  });

  it("Fehler mitten im Import: Datenbank unverändert, keine Dateien geschrieben, Datei bleibt für einen neuen Versuch", async () => {
    const src = await seed();
    const exported = await exportAll(src.h, EVERYTHING(src.projectId));
    const target = await setup();
    const up = await upload(target, exported);
    const dbBefore = await dbDump(target);
    const filesBefore = fileDump(target.dataDir);
    const storage = target.quine.storage;
    const real = storage.transaction.bind(storage);
    let n = 0;
    storage.transaction = ((fn: Parameters<typeof real>[0]) =>
      real((tx) => {
        const wrapped = Object.create(tx) as typeof tx;
        const runs = Object.create(tx.runs) as typeof tx.runs;
        runs.insert = async (item) => {
          if (++n === 2) throw new Error("Platte voll");
          return tx.runs.insert(item);
        };
        wrapped.runs = runs;
        return fn(wrapped);
      })) as typeof real;
    const failed = await runImport(target, up.json.importId, { projects: { [src.projectId]: "uebernehmen" }, global: true, plugins: true });
    expect(failed.status).toBe(500);
    expect(n).toBe(2);
    expect(await dbDump(target)).toBe(dbBefore);
    expect(fileDump(target.dataDir)).toEqual(filesBefore);
    expect(importFiles(target)).toHaveLength(1);
    // zweiter Versuch ohne Fehler
    storage.transaction = real;
    const ok = await runImport(target, up.json.importId, { projects: { [src.projectId]: "uebernehmen" }, global: true });
    expect(ok.status).toBe(200);
    expect(ok.json.imported.tasks).toBe(2);
  });

  it("Fehler beim Schreiben der Dateien nach dem Commit: Datenbank gilt, Warnung im Bericht, Datei bleibt; Wiederholung ergänzt die Dateien", async () => {
    const src = await seed();
    const exported = await exportAll(src.h, EVERYTHING(src.projectId));
    const target = await setup();
    const up = await upload(target, exported);
    const ci = target.quine as unknown as { history: { importLines(...a: unknown[]): Promise<boolean> } };
    const real = ci.history.importLines.bind(ci.history);
    ci.history.importLines = () => Promise.reject(new Error("kaputt"));
    const res = await runImport(target, up.json.importId, { projects: { [src.projectId]: "uebernehmen" } });
    expect(res.status).toBe(200);
    expect(res.json.filesIncomplete).toBe(true);
    expect(res.json.warnings.some((w) => w.includes("Lauf-Ereignisse"))).toBe(true);
    expect(await target.quine.storage.tasks.get(src.taskId)).toBeDefined();
    expect(existsSync(join(target.dataDir, "runs", `${src.buildRunId}.jsonl`))).toBe(false);
    ci.history.importLines = real;
    const again = await runImport(target, up.json.importId, { projects: { [src.projectId]: "uebernehmen" } });
    expect(again.status).toBe(200);
    expect(again.json.filesIncomplete).toBe(false);
    expect(again.json.imported).toMatchObject({ tasks: 0, eventLines: 3 });
    expect(existsSync(join(target.dataDir, "runs", `${src.buildRunId}.jsonl`))).toBe(true);
  });

  it("Rückmeldungen (outbox) kommen nur mit neu übernommenen Aufgaben und mit Status failed statt planning", async () => {
    const src = await seed();
    const intake = src.h.quine.intake as unknown as { load(): Promise<{ outbox: unknown[] }>; save(): Promise<void> };
    (await intake.load()).outbox.push({ taskId: src.planningTaskId, kind: "status", value: "planning" });
    await intake.save();
    const exported = await exportAll(src.h, { projects: [{ id: src.projectId, tasks: true }] });
    const target = await setup();
    const up = await upload(target, exported);
    await runImport(target, up.json.importId, { projects: { [src.projectId]: "uebernehmen" } });
    const written = JSON.parse(readFileSync(join(target.dataDir, "intake.json"), "utf8")) as { outbox: { taskId: string; value: string }[]; since: Record<string, string> };
    expect(written.outbox).toContainEqual({ taskId: src.planningTaskId, kind: "status", value: "failed" });
    expect(written.since[src.projectId]).toBe("2026-12-08T08:00:00.000Z");
  });
});

describe("Import: Benutzer und Rollen", () => {
  /** Quelle mit ada (admin), bob (member), carol (viewer); Ziel mit ada (admin) und bob (viewer). */
  async function users(): Promise<{ src: Harness; target: Harness; file: ExportFile; adminSession: string; ids: Record<string, string>; targetIds: Record<string, string> }> {
    const src = await setup({ auth: { allowedUsers: ["ada", "bob", "carol"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" }, carol: { subject: "3", login: "carol" } });
    const ada = (await loginAs(src, "ada")).json;
    const bob = (await loginAs(src, "bob")).json;
    const carol = (await loginAs(src, "carol")).json;
    await src.quine.storage.auth?.users.update(bob.user.id, { role: "member" });
    const file = parse(await exportAll(src, { users: true }, ada.sessionToken));
    const target = await setup({ auth: { allowedUsers: ["ada", "bob", "carol"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" }, carol: { subject: "3", login: "carol" } });
    const adaT = (await loginAs(target, "ada")).json;
    const bobT = (await loginAs(target, "bob")).json;
    return {
      src,
      target,
      file,
      adminSession: adaT.sessionToken,
      ids: { ada: ada.user.id, bob: bob.user.id, carol: carol.user.id },
      targetIds: { ada: adaT.user.id, bob: bobT.user.id },
    };
  }

  const send = async (target: Harness, file: ExportFile, decisions: unknown, session: string): Promise<Reply<ImportReport & Err>> => {
    const up = await upload(target, gzipSync(JSON.stringify(file)), session);
    expect(up.status).toBe(200);
    return runImport(target, up.json.importId, decisions, session);
  };
  const roleOf = async (h: Harness, id: string): Promise<string | undefined> => (await h.quine.storage.auth?.users.get(id))?.role;

  it("anlegen ja/nein; Rolle übernehmen ja/nein; Sitzungen und Hashes kommen nie mit", async () => {
    const { target, file, adminSession, ids, targetIds } = await users();
    const bobFile = file.users?.find((u) => u.displayName === "bob");
    const carolFile = file.users?.find((u) => u.displayName === "carol");
    if (!bobFile || !carolFile) throw new Error("Benutzer fehlen");
    // nur anlegen (carol), Rolle von bob bleibt viewer
    const r1 = await send(target, file, { users: { [carolFile.id]: { create: true, role: false }, [bobFile.id]: { create: false, role: false } } }, adminSession);
    expect(r1.status).toBe(200);
    expect(r1.json.imported).toMatchObject({ users: 1, usersRoleChanged: 0 });
    expect(await roleOf(target, ids["carol"] ?? "")).toBe("viewer");
    expect(await roleOf(target, targetIds["bob"] ?? "")).toBe("viewer");
    const identities = (await target.quine.storage.auth?.identities.list()) ?? [];
    expect(identities.filter((i) => i.userId === ids["carol"])).toHaveLength(1);
    expect((await target.quine.storage.auth?.sessions.list({ userId: ids["carol"] ?? "" }))?.length).toBe(0);
    // Rolle übernehmen für bob
    const r2 = await send(target, file, { users: { [bobFile.id]: { create: false, role: true } } }, adminSession);
    expect(r2.json.imported).toMatchObject({ users: 0, usersRoleChanged: 1 });
    expect(await roleOf(target, targetIds["bob"] ?? "")).toBe("member");
  });

  it("nimmt dem importierenden Admin die Admin-Rolle nicht; mit weiterem Admin geht der Wechsel für andere", async () => {
    const { target, file, adminSession, targetIds } = await users();
    const adaFile = file.users?.find((u) => u.displayName === "ada");
    if (!adaFile) throw new Error("fehlt");
    adaFile.role = "viewer"; // die Datei will ada herabstufen
    const r = await send(target, file, { users: { [adaFile.id]: { create: false, role: true } } }, adminSession);
    expect(r.status).toBe(200);
    expect(r.json.skipped).toContainEqual(expect.objectContaining({ kind: "user", reason: expect.stringMatching(/importierenden Admin/) }));
    expect(await roleOf(target, targetIds["ada"] ?? "")).toBe("admin");
    // bob wird Admin im Ziel; danach darf ada (andere Sitzung: bob) herabgestuft werden
    await target.quine.storage.auth?.users.update(targetIds["bob"] ?? "", { role: "admin" });
    const bobSession = (await loginAs(target, "bob")).json.sessionToken;
    const r2 = await send(target, file, { users: { [adaFile.id]: { create: false, role: true } } }, bobSession);
    expect(r2.json.imported.usersRoleChanged).toBe(1);
    expect(await roleOf(target, targetIds["ada"] ?? "")).toBe("viewer");
  });

  it("der letzte aktive Admin bleibt, auch wenn der Aufrufer ein anderer ist (UI-Token) und bei mehreren Wechseln in einer Datei", async () => {
    const { target, file, ids, targetIds } = await users();
    const adaFile = file.users?.find((u) => u.displayName === "ada");
    const bobFile = file.users?.find((u) => u.displayName === "bob");
    if (!adaFile || !bobFile) throw new Error("fehlt");
    await target.quine.storage.auth?.users.update(targetIds["bob"] ?? "", { role: "admin" });
    adaFile.role = "viewer";
    bobFile.role = "member";
    // Aufrufer ist das UI-Token (system): weder ada noch bob ist der Aufrufer; zusammen würden sie den letzten Admin entfernen
    const up = await upload(target, gzipSync(JSON.stringify(file)));
    const res = await runImport(target, up.json.importId, { users: { [adaFile.id]: { create: false, role: true }, [bobFile.id]: { create: false, role: true } } });
    expect(res.status).toBe(200);
    expect(res.json.imported.usersRoleChanged).toBe(1);
    expect(res.json.skipped.filter((s) => s.kind === "user")).toHaveLength(1);
    expect(res.json.skipped.find((s) => s.kind === "user")?.reason).toMatch(/letzte aktive Admin/);
    const admins = (await target.quine.storage.auth?.users.list({ role: "admin", disabled: false })) ?? [];
    expect(admins).toHaveLength(1);
    expect(ids["ada"]).toBeDefined();
  });

  it("gesperrt aus der Datei sperrt weder den Aufrufer noch den letzten Admin", async () => {
    const { target, file, adminSession, targetIds } = await users();
    const adaFile = file.users?.find((u) => u.displayName === "ada");
    if (!adaFile) throw new Error("fehlt");
    adaFile.disabled = true;
    const r = await send(target, file, { users: { [adaFile.id]: { create: false, role: true } } }, adminSession);
    expect(r.json.skipped).toContainEqual(expect.objectContaining({ kind: "user", reason: expect.stringMatching(/Admin/) }));
    expect((await target.quine.storage.auth?.users.get(targetIds["ada"] ?? ""))?.disabled).toBe(false);
    expect((await target.api("GET", "/api/me")).status).toBeLessThan(500);
  });
});

describe("Import: Protokoll", () => {
  it("die Log-Zeile nennt Bereiche und Zahlen, nie Inhalte (Titel, Projektname, Repo-URL, Benutzername)", async () => {
    const src = await seed();
    const exported = await exportAll(src.h, EVERYTHING(src.projectId));
    const cap = capture();
    const target = await setup({ logger: cap.log });
    const up = await upload(target, exported);
    const res = await runImport(target, up.json.importId, { projects: { [src.projectId]: "uebernehmen" }, global: true, plugins: true });
    expect(res.status).toBe(200);
    const line = cap.lines.find((l) => l.msg === "Import durchgeführt");
    expect(line).toBeDefined();
    expect(line?.data).toMatchObject({ von: "system", bereiche: ["projects", "tasks", "events", "global", "plugins"] });
    expect(cap.lines.some((l) => l.msg === "Import-Vorschau erstellt")).toBe(true);
    const all = JSON.stringify(cap.lines);
    for (const secret of ["Geheimer Titel", "Beschreibung der Aufgabe", "Quellprojekt", "acme/widgets", "example.test", "Zeile 1", "develop"]) expect(all).not.toContain(secret);
  });
});


describe("repoKey", () => {
  it("vergleicht GitHub-Adressen wie githubRepoOf, andere Adressen bereinigt", async () => {
    const { repoKey } = await import("../src/transfer/import.js");
    expect(repoKey("https://github.com/Acme/Widgets.git/")).toBe(repoKey("https://github.com/acme/widgets"));
    expect(repoKey("https://github.com/acme/widgets")).not.toBe(repoKey("https://github.com/acme/other"));
    expect(repoKey("https://git.example.test/a/b.git")).toBe(repoKey("https://git.example.test/A/B/"));
    expect(repoKey("https://git.example.test/a/b")).not.toBe(repoKey("https://git.example.test/a/c"));
  });
});
