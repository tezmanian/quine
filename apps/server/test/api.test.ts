import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Plan, Project, Run, Task } from "@quine/plugin-sdk";
import { ofType, setup, transitions } from "./helpers.js";

type ErrorReply = { error: { code: string; message: string; details?: unknown } };

describe("Gesundheit und Fehlerformat", () => {
  it("GET /health meldet Speicher und Worker-API", async () => {
    const h = await setup();
    const r = await h.api("GET", "/health");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, storage: "sqlite", workerApi: true });
  });

  it("unbekannte Pfade: 404 im Fehlerformat; kaputtes JSON: 400", async () => {
    const h = await setup();
    const r = await h.api<ErrorReply>("GET", "/api/gibt-es-nicht");
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe("not_found");
    const bad = await h.api<ErrorReply>("POST", "/api/projects", "{kaputt");
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("invalid_json");
  });
});

describe("Projekte", () => {
  it("anlegen mit Standardwerten, lesen, auflisten", async () => {
    const h = await setup({ seedProjectDefaults: true });
    const created = await h.api<Project>("POST", "/api/projects", {
      name: "Demo",
      repoUrl: "https://example.test/demo.git",
      scmPlugin: "@quine/plugin-scm-fake",
    });
    expect(created.status).toBe(201);
    expect(created.json).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      name: "Demo",
      repoUrl: "https://example.test/demo.git",
      scmPlugin: "@quine/plugin-scm-fake",
      automation: "suggest",
      intakeLabel: "quine",
      maxParallelRuns: 2,
    });
    const id = created.json.id;
    // neue Projekte starten mit review.changes = auto (die Registry behält replan für bestehende Projekte)
    const view = await h.api<{ projects: Record<string, Record<string, unknown>> }>("GET", "/api/settings");
    expect(view.json.projects[id]).toEqual({ "review.changes": "auto" });
    expect((await h.api("GET", `/api/projects/${id}`)).json).toEqual(created.json);
    expect((await h.api<Project[]>("GET", "/api/projects")).json).toEqual([created.json]);
  });

  it("anlegen mit allen Feldern", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 5, intakeLabel: "bitte", trackerPlugin: "@quine/plugin-tracker-fake" });
    expect(p).toMatchObject({ automation: "autopilot", maxParallelRuns: 5, intakeLabel: "bitte", trackerPlugin: "@quine/plugin-tracker-fake" });
  });

  it("trackerPlugin: unbekanntes oder falsches Plugin beim Anlegen und Ändern → 400 unknown_tracker_plugin", async () => {
    const h = await setup();
    for (const trackerPlugin of ["@quine/plugin-gibt-es-nicht", "@quine/plugin-scm-fake"]) {
      const r = await h.api<ErrorReply>("POST", "/api/projects", { name: "a", repoUrl: "https://example.test/repo.git", scmPlugin: "@quine/plugin-scm-fake", trackerPlugin });
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe("unknown_tracker_plugin");
    }
    expect((await h.api<Project[]>("GET", "/api/projects")).json).toEqual([]);
    const p = await h.project();
    const patch = await h.api<ErrorReply>("PATCH", `/api/projects/${p.id}`, { trackerPlugin: "@quine/plugin-scm-fake" });
    expect(patch.status).toBe(400);
    expect(patch.json.error.code).toBe("unknown_tracker_plugin");
  });

  it("trackerPlugin lässt sich per PATCH setzen und mit null wieder entfernen", async () => {
    const h = await setup();
    const p = await h.project();
    expect("trackerPlugin" in p).toBe(false);
    const set = await h.api<Project>("PATCH", `/api/projects/${p.id}`, { trackerPlugin: "@quine/plugin-tracker-fake", intakeLabel: "bitte" });
    expect(set.json).toMatchObject({ trackerPlugin: "@quine/plugin-tracker-fake", intakeLabel: "bitte" });
    const removed = await h.api<Project>("PATCH", `/api/projects/${p.id}`, { trackerPlugin: null });
    expect(removed.status).toBe(200);
    expect(removed.json.trackerPlugin).toBeUndefined();
    expect((await h.api<Project>("GET", `/api/projects/${p.id}`)).json.trackerPlugin).toBeUndefined();
  });

  it.each([
    ["fehlender Name", { repoUrl: "x", scmPlugin: "y" }],
    ["leerer Name", { name: " ", repoUrl: "x", scmPlugin: "y" }],
    ["maxParallelRuns 0", { name: "a", repoUrl: "x", scmPlugin: "y", maxParallelRuns: 0 }],
    ["maxParallelRuns keine ganze Zahl", { name: "a", repoUrl: "x", scmPlugin: "y", maxParallelRuns: 1.5 }],
    ["unbekannte Stufe", { name: "a", repoUrl: "x", scmPlugin: "y", automation: "wild" }],
    ["unbekanntes Feld", { name: "a", repoUrl: "x", scmPlugin: "y", id: "mein-id" }],
  ])("anlegen abgelehnt: %s", async (_label, body) => {
    const h = await setup();
    const r = await h.api<ErrorReply>("POST", "/api/projects", body);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("invalid_request");
    expect((await h.api<Project[]>("GET", "/api/projects")).json).toEqual([]);
  });

  it("unbekanntes Projekt: 404", async () => {
    const h = await setup();
    const r = await h.api<ErrorReply>("GET", "/api/projects/gibt-es-nicht");
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe("not_found");
    expect((await h.api("PATCH", "/api/projects/gibt-es-nicht", { name: "x" })).status).toBe(404);
  });

  it("PATCH ändert Stufe und Parallelität", async () => {
    const h = await setup();
    const p = await h.project();
    const r = await h.api<Project>("PATCH", `/api/projects/${p.id}`, { automation: "semi-auto", maxParallelRuns: 4 });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ...p, automation: "semi-auto", maxParallelRuns: 4 });
    expect((await h.api("PATCH", `/api/projects/${p.id}`, { id: "neu" })).status).toBe(400);
  });
});

describe("Aufgaben", () => {
  it("anlegen (Chat): geht über triage und triaged nach planning, mit task.created und task.status", async () => {
    const h = await setup();
    const p = await h.project();
    const r = await h.api<Task>("POST", "/api/tasks", { projectId: p.id, title: "Login bauen", body: "mit E-Mail" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({
      projectId: p.id,
      title: "Login bauen",
      body: "mit E-Mail",
      source: { kind: "chat" },
      status: "planning",
      priority: 1,
      dependsOn: [],
      blockedBy: [],
    });
    expect(ofType(h.events, "task.created").map((e) => e.task.id)).toEqual([r.json.id]);
    const created = ofType(h.events, "task.created")[0]?.task;
    expect(created?.status).toBe("new"); // das Ereignis zeigt den Stand beim Anlegen
    expect(transitions(h.events, r.json.id)).toEqual(["triage→triage", "triaged→planning"]);
  });

  it("jedes task.status-Ereignis trägt via", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    expect(ofType(h.events, "task.status").every((e) => typeof e.via === "string")).toBe(true);
    expect(t.status).toBe("planning");
  });

  it("legt Priorität und Abhängigkeiten fest und listet mit Filtern", async () => {
    const h = await setup();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    const t1 = await h.task(a.id, { title: "eins", priority: 0 });
    const t2 = await h.task(a.id, { title: "zwei", priority: 3, dependsOn: [t1.id] });
    const t3 = await h.task(b.id, { title: "drei" });
    expect(t2).toMatchObject({ priority: 3, dependsOn: [t1.id] });
    expect((await h.api<Task[]>("GET", "/api/tasks")).json.map((t) => t.id)).toEqual([t1.id, t2.id, t3.id]);
    expect((await h.api<Task[]>("GET", `/api/tasks?projectId=${a.id}`)).json.map((t) => t.id)).toEqual([t1.id, t2.id]);
    expect((await h.api<Task[]>("GET", "/api/tasks?status=planning")).json).toHaveLength(3);
    expect((await h.api<Task[]>("GET", "/api/tasks?status=done")).json).toEqual([]);
    expect((await h.api("GET", "/api/tasks?status=unsinn")).status).toBe(400);
    expect((await h.api<Task>("GET", `/api/tasks/${t2.id}`)).json).toEqual(t2);
  });

  it.each([
    ["unbekanntes Projekt", (pid: string) => ({ projectId: `${pid}-x`, title: "t" }), 404, "not_found"],
    ["fehlender Titel", (pid: string) => ({ projectId: pid }), 400, "invalid_request"],
    ["unbekannte Abhängigkeit", (pid: string) => ({ projectId: pid, title: "t", dependsOn: ["gibt-es-nicht"] }), 400, "unknown_dependency"],
    ["negative Priorität", (pid: string) => ({ projectId: pid, title: "t", priority: -1 }), 400, "invalid_request"],
    ["Status von außen setzen", (pid: string) => ({ projectId: pid, title: "t", status: "done" }), 400, "invalid_request"],
  ])("anlegen abgelehnt: %s", async (_label, make, status, code) => {
    const h = await setup();
    const p = await h.project();
    const r = await h.api<ErrorReply>("POST", "/api/tasks", make(p.id));
    expect(r.status).toBe(status);
    expect(r.json.error.code).toBe(code);
    expect((await h.api<Task[]>("GET", "/api/tasks")).json).toEqual([]);
  });

  it("unbekannte Aufgabe: 404 bei lesen, Plänen, Läufen und Aktionen", async () => {
    const h = await setup();
    for (const [method, path] of [
      ["GET", "/api/tasks/x"],
      ["GET", "/api/tasks/x/plans"],
      ["GET", "/api/tasks/x/runs"],
      ["POST", "/api/tasks/x/cancel"],
      ["POST", "/api/tasks/x/retry"],
      ["POST", "/api/tasks/x/start"],
    ] as const) {
      const r = await h.api<ErrorReply>(method, path);
      expect([path, r.status]).toEqual([path, 404]);
    }
  });

  it("abbrechen: cancelled, Ereignis mit via und Grund; zweites Mal 409", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const r = await h.api<Task>("POST", `/api/tasks/${t.id}/cancel`, { reason: "doch nicht" });
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("cancelled");
    expect(ofType(h.events, "task.status").at(-1)).toMatchObject({ taskId: t.id, status: "cancelled", via: "cancel", reason: "doch nicht" });
    const again = await h.api<ErrorReply>("POST", `/api/tasks/${t.id}/cancel`);
    expect(again.status).toBe(409);
    expect(again.json.error).toMatchObject({ code: "invalid_transition", details: { from: "cancelled", event: "cancel" } });
    expect((await h.getTask(t.id)).status).toBe("cancelled");
  });

  it("verbotene Übergänge: 409 und keine Änderung", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id); // planning
    for (const action of ["retry", "start"]) {
      const r = await h.api<ErrorReply>("POST", `/api/tasks/${t.id}/${action}`);
      expect([action, r.status, r.json.error.code]).toEqual([action, 409, "invalid_transition"]);
    }
    expect((await h.getTask(t.id)).status).toBe("planning");
    expect(transitions(h.events, t.id)).toEqual(["triage→triage", "triaged→planning"]);
  });

  it("erneut versuchen: aus failed nach planning (kein freigegebener Plan)", async () => {
    const h = await setup({ config: { maxAttempts: 1 } });
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    await h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "kaputt" });
    expect((await h.getTask(t.id)).status).toBe("failed");
    const r = await h.api<Task>("POST", `/api/tasks/${t.id}/retry`);
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("planning");
    expect(ofType(h.events, "task.status").at(-1)).toMatchObject({ via: "retry", status: "planning" });
  });

  it("erneut versuchen: mit freigegebenem Plan nach queued", async () => {
    const h = await setup({ config: { maxAttempts: 1 } });
    const p = await h.project({ automation: "semi-auto" });
    const t = await h.task(p.id);
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "Build kaputt" });
    expect((await h.getTask(t.id)).status).toBe("failed");
    const r = await h.api<Task>("POST", `/api/tasks/${t.id}/retry`);
    expect(r.json.status).toBe("queued");
  });
});

describe("Pläne", () => {
  it("lesen: je Aufgabe, nach Filter und einzeln", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const { plan } = await h.planned(t.id);
    expect(plan).toMatchObject({ taskId: t.id, summary: "Plan", steps: ["a", "b"], files: ["src/a.ts"], tests: ["test/a.test.ts"], risks: [], author: { agent: "worker" } });
    expect((await h.api<Plan[]>("GET", `/api/tasks/${t.id}/plans`)).json).toEqual([plan]);
    expect((await h.api<Plan[]>("GET", `/api/plans?taskId=${t.id}`)).json).toEqual([plan]);
    expect((await h.api<Plan[]>("GET", "/api/plans?taskId=anderes")).json).toEqual([]);
    expect((await h.api<Plan[]>("GET", "/api/plans")).json).toHaveLength(1);
    expect((await h.api<Plan>("GET", `/api/plans/${plan?.id}`)).json).toEqual(plan);
    expect((await h.api("GET", "/api/plans/gibt-es-nicht")).status).toBe(404);
    expect(ofType(h.events, "plan.ready").map((e) => e.plan.id)).toEqual([plan?.id]);
  });

  it("freigeben in suggest: approved, erst start-requested führt nach queued", async () => {
    const h = await setup();
    const p = await h.project({ automation: "suggest" });
    const t = await h.task(p.id);
    const { plan } = await h.planned(t.id);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");

    const r = await h.api<{ plan: Plan; task: Task }>("POST", `/api/plans/${plan?.id}/approve`, { by: "tez", comment: "sieht gut aus" });
    expect(r.status).toBe(200);
    expect(r.json.task.status).toBe("approved");
    expect(r.json.plan.approval).toEqual({ by: "tez", at: expect.any(String), decision: "approved", comment: "sieht gut aus" });
    expect((await h.api<Plan>("GET", `/api/plans/${plan?.id}`)).json.approval?.decision).toBe("approved");

    const s = await h.api<Task>("POST", `/api/tasks/${t.id}/start`);
    expect(s.json.status).toBe("queued");
    expect(transitions(h.events, t.id).slice(-3)).toEqual(["plan-ready→awaiting-approval", "plan-approved→approved", "start-requested→queued"]);
  });

  it("freigeben in semi-auto: direkt queued; ohne Body gilt der Standardnutzer", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    const t = await h.task(p.id);
    const { plan } = await h.planned(t.id);
    const r = await h.api<{ plan: Plan; task: Task }>("POST", `/api/plans/${plan?.id}/approve`);
    expect(r.json.task.status).toBe("queued");
    expect(r.json.plan.approval?.by).toBe("operator");
  });

  it("Stufe wechselt auf autopilot, während der Plan wartet: Freigabe führt nach queued (Entscheidung 0002)", async () => {
    const h = await setup();
    const p = await h.project({ automation: "suggest" });
    const t = await h.task(p.id);
    const { plan } = await h.planned(t.id);
    await h.api("PATCH", `/api/projects/${p.id}`, { automation: "autopilot" });
    const r = await h.api<{ task: Task }>("POST", `/api/plans/${plan?.id}/approve`);
    expect(r.json.task.status).toBe("queued");
  });

  it("autopilot überspringt die Freigabe", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    await h.planned(t.id);
    expect((await h.getTask(t.id)).status).toBe("queued");
    expect(transitions(h.events, t.id).at(-1)).toBe("plan-ready→queued");
    // Der Plan gilt als freigegeben (damit retry später direkt nach queued führt), aber nicht von einem Menschen.
    const plans = (await h.api<Plan[]>("GET", `/api/tasks/${t.id}/plans`)).json;
    expect(plans[0]?.approval).toMatchObject({ by: "autopilot", decision: "approved" });
    expect((await h.api("POST", `/api/plans/${plans[0]?.id}/approve`)).status).toBe(409);
  });

  it("ablehnen verlangt einen Kommentar und schickt die Aufgabe zurück nach planning", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const { plan } = await h.planned(t.id);

    const noComment = await h.api<ErrorReply>("POST", `/api/plans/${plan?.id}/reject`, {});
    expect(noComment.status).toBe(400);
    expect((await h.api<ErrorReply>("POST", `/api/plans/${plan?.id}/reject`, { comment: "  " })).status).toBe(400);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");

    const r = await h.api<{ plan: Plan; task: Task }>("POST", `/api/plans/${plan?.id}/reject`, { comment: "zu riskant" });
    expect(r.status).toBe(200);
    expect(r.json.task.status).toBe("planning");
    expect(r.json.plan.approval).toMatchObject({ decision: "rejected", comment: "zu riskant", by: "operator" });
    expect(transitions(h.events, t.id).slice(-2)).toEqual(["plan-rejected→rejected", "replan→planning"]);
    expect(ofType(h.events, "task.status").find((e) => e.via === "plan-rejected")?.reason).toBe("zu riskant");

    // Der neue Plan-Job zeigt dem Worker die Ablehnung samt Kommentar.
    const next = await h.claim({ kinds: ["plan"] });
    expect(next?.plans).toHaveLength(1);
    expect(next?.plans[0]?.approval).toMatchObject({ decision: "rejected", comment: "zu riskant" });
  });

  it("unbekannt: 404; schon entschieden: 409; falscher Zustand: 409", async () => {
    const h = await setup();
    expect((await h.api("POST", "/api/plans/gibt-es-nicht/approve")).status).toBe(404);
    expect((await h.api("POST", "/api/plans/gibt-es-nicht/reject", { comment: "x" })).status).toBe(404);

    const p = await h.project({ automation: "semi-auto" });
    const t = await h.task(p.id);
    const { plan } = await h.planned(t.id);
    await h.api("POST", `/api/plans/${plan?.id}/approve`);
    const twice = await h.api<ErrorReply>("POST", `/api/plans/${plan?.id}/approve`);
    expect(twice.status).toBe(409);
    expect(twice.json.error.code).toBe("plan_already_decided");
    expect((await h.api("POST", `/api/plans/${plan?.id}/reject`, { comment: "x" })).status).toBe(409);

    // Aufgabe inzwischen abgebrochen: Freigabe eines offenen Plans scheitert am Workflow und ändert den Plan nicht.
    const t2 = await h.task(p.id, { title: "zwei" });
    const { plan: plan2 } = await h.planned(t2.id);
    await h.api("POST", `/api/tasks/${t2.id}/cancel`);
    const late = await h.api<ErrorReply>("POST", `/api/plans/${plan2?.id}/approve`);
    expect(late.status).toBe(409);
    expect(late.json.error.code).toBe("invalid_transition");
    expect((await h.api<Plan>("GET", `/api/plans/${plan2?.id}`)).json.approval).toBeUndefined();
  });
});

describe("Läufe", () => {
  it("lesen: einzeln, je Aufgabe, nach Status", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"], agent: "claude-code" });
    const run = claim?.run as Run;
    expect(run).toMatchObject({ taskId: t.id, phase: "plan", agent: "claude-code", status: "running", startedAt: expect.any(String) });
    const withAgent = { ...run, projectId: p.id, role: "planner", agentId: "planner", hash: expect.any(String) }; // Läufe tragen den Agenten (run-agent.json)
    expect((await h.api<Run>("GET", `/api/runs/${run.id}`)).json).toEqual({ ...withAgent, patch: null, usage: null }); // Einzelabfrage: mit Angabe zum Patch (keine Datei: null; usage: null ohne Meldung)
    expect((await h.api<Run[]>("GET", `/api/tasks/${t.id}/runs`)).json).toEqual([{ ...withAgent, usage: null }]);
    expect((await h.api<Run[]>("GET", `/api/runs?taskId=${t.id}`)).json).toEqual([withAgent]);
    expect((await h.api<Run[]>("GET", "/api/runs?status=running")).json).toEqual([withAgent]);
    expect((await h.api<Run[]>("GET", "/api/runs?status=failed")).json).toEqual([]);
    expect((await h.api("GET", "/api/runs?status=unsinn")).status).toBe(400);
    expect((await h.api("GET", "/api/runs/gibt-es-nicht")).status).toBe(404);
  });
});

describe("Plugins", () => {
  it("listet geladene Plugins mit Erweiterungspunkt, Rechten und ohne Ladefehler", async () => {
    const h = await setup();
    const r = await h.api<{ name: string; extensionPoint?: string; status: string; permissions?: { filesystem: string } }[]>("GET", "/api/plugins");
    expect(r.status).toBe(200);
    const storage = r.json.find((p) => p.name === "@quine/plugin-storage-sqlite");
    expect(storage).toMatchObject({ extensionPoint: "storage", status: "loaded", displayName: "SQLite", permissions: { filesystem: "data-dir" } });
    expect(r.json.filter((p) => p.status === "failed")).toEqual([]);
  });

  it("liest die Konfiguration; den Pfad der Datenbank bestimmt der Server", async () => {
    const h = await setup();
    const r = await h.api<{ name: string; config: object; active: { path: string } | null; restartRequired: boolean }>(
      "GET",
      "/api/plugins/@quine/plugin-storage-sqlite/config",
    );
    expect(r.status).toBe(200);
    expect(r.json.name).toBe("@quine/plugin-storage-sqlite");
    expect(r.json.config).toEqual({});
    expect(r.json.active).toEqual({ path: ":memory:" });
    expect(r.json.restartRequired).toBe(false);
    // auch mit kodiertem Schrägstrich
    const encoded = await h.api("GET", "/api/plugins/%40quine%2Fplugin-storage-sqlite/config");
    expect(encoded.status).toBe(200);
  });

  it("setzt die Konfiguration gegen das configSchema; Fehler: 400, unbekannt: 404", async () => {
    const h = await setup();
    const url = "/api/plugins/@quine/plugin-storage-sqlite/config";
    const ok = await h.api<{ config: object }>("PUT", url, {});
    expect(ok.status).toBe(200);
    expect(JSON.parse(readFileSync(join(h.dataDir, "plugins.json"), "utf8"))).toEqual({ "@quine/plugin-storage-sqlite": {} });

    const managed = await h.api<ErrorReply>("PUT", url, { path: "/etc/irgendwo.db" });
    expect(managed.status).toBe(400);
    expect(managed.json.error.code).toBe("managed_by_server");

    const unknownKey = await h.api<ErrorReply>("PUT", url, { foo: 1 });
    expect(unknownKey.status).toBe(400);
    expect(unknownKey.json.error.code).toBe("config_invalid");

    expect((await h.api("PUT", url, [1, 2])).status).toBe(400);
    expect((await h.api("PUT", url, "kein-objekt")).status).toBe(400);
    expect((await h.api("GET", "/api/plugins/@quine/gibt-es-nicht/config")).status).toBe(404);
    expect((await h.api("PUT", "/api/plugins/@quine/gibt-es-nicht/config", {})).status).toBe(404);
    expect((await h.api("GET", "/api/plugins/@quine/plugin-storage-sqlite")).status).toBe(404); // ohne /config
    // abgelehnte Eingaben haben die Datei nicht verändert
    expect(JSON.parse(readFileSync(join(h.dataDir, "plugins.json"), "utf8"))).toEqual({ "@quine/plugin-storage-sqlite": {} });
  });

  it("legt den Datenordner an und schreibt die Datenbank dorthin, wenn nichts überschrieben wird", async () => {
    const h = await setup({ config: { dbPath: undefined as unknown as string } });
    expect(h.quine.config.dbPath).toBe(join(h.dataDir, "quine.db"));
    expect(existsSync(h.quine.config.dbPath)).toBe(true);
  });
});

describe("GET /api/tasks: archived", () => {
  type Row = { id: string; archived: boolean };
  const DAY = 24 * 60 * 60_000;
  const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString();

  it("liefert archived je Aufgabe; Endzustand alt = true, jung und aktive = false; Filter und ungültiger Wert", async () => {
    const h = await setup();
    const p = await h.project();
    const old = await h.task(p.id, { title: "alt" });
    const young = await h.task(p.id, { title: "jung" });
    const active = await h.task(p.id, { title: "aktiv" });
    await h.quine.storage.tasks.update(old.id, { status: "done", updatedAt: ago(30) });
    await h.quine.storage.tasks.update(young.id, { status: "done", updatedAt: ago(1) });
    await h.quine.storage.tasks.update(active.id, { updatedAt: ago(300) });

    const list = (await h.api<Row[]>("GET", "/api/tasks")).json;
    const byId = new Map(list.map((t) => [t.id, t.archived]));
    expect(byId.get(old.id)).toBe(true);
    expect(byId.get(young.id)).toBe(false);
    expect(byId.get(active.id)).toBe(false); // aktive Zustände nie

    expect((await h.api<Row[]>("GET", "/api/tasks?archived=true")).json.map((t) => t.id)).toEqual([old.id]);
    expect((await h.api<Row[]>("GET", "/api/tasks?archived=false")).json.map((t) => t.id).sort()).toEqual([young.id, active.id].sort());
    expect((await h.api<ErrorReply>("GET", "/api/tasks?archived=vielleicht")).status).toBe(400);

    // Projektwert vor globalem: 60 Tage im Projekt, global 0
    await h.api("PATCH", "/api/settings", { "board.archiveAfterDays": 0 });
    expect((await h.api<Row>("GET", `/api/tasks/${young.id}`)).json.archived).toBe(true);
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "board.archiveAfterDays": 60 });
    expect((await h.api<Row>("GET", `/api/tasks/${old.id}`)).json.archived).toBe(false);
  });
});

describe("POST /api/tasks/:id/ignore-dependency (Entscheidung 0028)", () => {
  async function pair(blockerStatus: Task["status"]) {
    const h = await setup();
    const p = await h.project();
    const blocker = await h.task(p.id, { title: "Blocker" });
    const waiting = await h.task(p.id, { title: "wartet", dependsOn: [blocker.id] });
    await h.quine.storage.tasks.update(blocker.id, { status: blockerStatus });
    return { h, blocker, waiting };
  }
  type View = Task & { blockedBy: { id: string; status: string; ignorable: boolean }[]; ignoredLog: { dependencyId: string; by: string; at: string }[] };

  it.each(["cancelled", "rejected", "failed"] as const)("Blocker %s: Ansicht zeigt blockedBy mit ignorable; Ignorieren speichert, vermerkt Person und Zeit und leert blockedBy", async (status) => {
    const { h, blocker, waiting } = await pair(status);
    expect((await h.api<View>("GET", `/api/tasks/${waiting.id}`)).json.blockedBy).toEqual([{ id: blocker.id, status, ignorable: true }]);
    const r = await h.api<View>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id, by: "ada" });
    expect(r.status).toBe(200);
    expect(r.json.ignoredDependencies).toEqual([blocker.id]);
    expect(r.json.dependsOn).toEqual([blocker.id]); // das Ticket und die Abhängigkeit selbst bleiben
    expect(r.json.blockedBy).toEqual([]);
    expect(r.json.ignoredLog).toEqual([{ dependencyId: blocker.id, by: "ada", at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }]);
    expect((await h.quine.storage.tasks.get(waiting.id))?.ignoredDependencies).toEqual([blocker.id]);
    expect((await h.api<View>("GET", `/api/tasks/${waiting.id}`)).json.ignoredLog).toHaveLength(1);
  });

  it("doppelt ist idempotent: ein Eintrag in der Aufgabe und im Verlauf", async () => {
    const { h, blocker, waiting } = await pair("cancelled");
    await h.api("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id, by: "ada" });
    const again = await h.api<View>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id, by: "bob" });
    expect(again.status).toBe(200);
    expect(again.json.ignoredDependencies).toEqual([blocker.id]);
    expect(again.json.ignoredLog.map((e) => e.by)).toEqual(["ada"]);
  });

  it.each(["running", "done", "queued", "in-review"] as const)("Blocker %s: 409 dependency_not_ignorable, nichts geändert", async (status) => {
    const { h, blocker, waiting } = await pair(status);
    const r = await h.api<ErrorReply>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("dependency_not_ignorable");
    expect((await h.quine.storage.tasks.get(waiting.id))?.ignoredDependencies).toBeUndefined();
  });

  it("fremde Abhängigkeit: 400; unbekannte Aufgabe: 404; Body mit Unbekanntem oder ohne dependencyId: 400", async () => {
    const { h, blocker, waiting } = await pair("cancelled");
    const other = await h.task((await h.quine.storage.projects.list())[0]?.id ?? "", { title: "fremd" });
    expect((await h.api<ErrorReply>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: other.id })).status).toBe(400);
    expect((await h.api<ErrorReply>("POST", `/api/tasks/gibt-es-nicht/ignore-dependency`, { dependencyId: blocker.id })).status).toBe(404);
    expect((await h.api<ErrorReply>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, {})).status).toBe(400);
    expect((await h.api<ErrorReply>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id, x: 1 })).status).toBe(400);
  });

  async function planned() {
    const h = await setup();
    const p = await h.project({ automation: "suggest" });
    const blocker = await h.task(p.id, { title: "Blocker" });
    const waiting = await h.task(p.id, { title: "wartet", dependsOn: [blocker.id] });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "deps.planEarly": true });
    await h.api("POST", `/api/tasks/${blocker.id}/cancel`, {});
    await h.planned(waiting.id);
    expect((await h.getTask(waiting.id)).status).toBe("awaiting-approval");
    return { h, blocker, waiting };
  }

  it("Aufgabe mit Plan (awaiting-approval): Ignorieren löst den Replan aus, die Antwort zeigt planning", async () => {
    const { h, blocker, waiting } = await planned();
    const r = await h.api<View>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id, by: "ada" });
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("planning");
    expect(r.json.ignoredDependencies).toEqual([blocker.id]);
    expect(transitions(h.events, waiting.id).at(-1)).toBe("replan→planning");
  });

  it("Aufgabe ab running: Ignorieren löst keinen Replan aus", async () => {
    const { h, blocker, waiting } = await planned();
    await h.quine.storage.tasks.update(waiting.id, { status: "running" });
    const r = await h.api<ErrorReply>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id });
    expect(r.status).toBe(409);
    expect((await h.getTask(waiting.id)).status).toBe("running");
    expect(transitions(h.events, waiting.id).at(-1)).not.toBe("replan→planning");
  });

  it("Fehler in checkStalePlan: Ignorieren bleibt gespeichert, Antwort 200 mit Ansicht, server.error gemeldet", async () => {
    const { h, blocker, waiting } = await pair("cancelled");
    h.quine.intake.checkStalePlan = () => Promise.reject(new Error("Prüfung kaputt"));
    const r = await h.api<View>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id, by: "ada" });
    expect(r.status).toBe(200);
    expect(r.json.ignoredDependencies).toEqual([blocker.id]);
    expect((await h.quine.storage.tasks.get(waiting.id))?.ignoredDependencies).toEqual([blocker.id]);
    expect(ofType(h.events, "server.error").some((e) => e.source === "api" && e.message.includes("Prüfung kaputt"))).toBe(true);
  });

  it("läuft die Aufgabe schon: 409", async () => {
    const { h, blocker, waiting } = await pair("cancelled");
    await h.quine.storage.tasks.update(waiting.id, { status: "running" });
    expect((await h.api<ErrorReply>("POST", `/api/tasks/${waiting.id}/ignore-dependency`, { dependencyId: blocker.id })).status).toBe(409);
  });
});
