import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePayload } from "../src/evidence-payload.js";
import { describe, expect, it } from "vitest";
import type { Plan, Run, Task } from "@quine/plugin-sdk";
import { TOKEN, ofType, pushResult, setup, sleep, tempDir, transitions } from "./helpers.js";

type ErrorReply = { error: { code: string; message: string; details?: unknown } };

describe("Worker-API: Schutz", () => {
  it.each([
    ["ohne Header", null],
    ["falsches Token", "falsch"],
    ["leeres Token", ""],
    ["Token mit Anhang", `${TOKEN}x`],
  ])("401: %s", async (_label, token) => {
    const h = await setup();
    for (const path of ["/claim", "/runs/x/events", "/jobs/x/complete", "/jobs/x/fail", "/jobs/x/heartbeat"]) {
      const r = await h.worker<ErrorReply>(path, {}, token);
      expect([path, r.status]).toEqual([path, 401]);
      expect(r.json.error.code).toBe("unauthorized");
      expect(r.res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    }
  });

  it("falsches Schema im Header (Basic) wird abgewiesen", async () => {
    const h = await setup();
    const r = await h.request("POST", "/worker/claim", undefined, { authorization: `Basic ${TOKEN}` });
    expect(r.status).toBe(401);
  });

  it("ein abgelehnter Aufruf ändert nichts: auch nicht, wenn Aufgaben warten", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    expect((await h.worker("/claim", {}, "falsch")).status).toBe(401);
    expect((await h.api("GET", "/api/runs")).json).toEqual([]);
  });

  it("ohne QUINE_WORKER_TOKEN gibt es die Worker-API nicht", async () => {
    const h = await setup({ config: { workerToken: undefined }, env: { QUINE_WORKER_TOKEN: "" } });
    expect(h.quine.config.workerToken).toBeUndefined();
    const r = await h.worker("/claim", {}, TOKEN);
    expect(r.status).toBe(404);
    expect((await h.api<{ workerApi: boolean }>("GET", "/health")).json.workerApi).toBe(false);
    // Die REST-API läuft weiter.
    expect((await h.api("GET", "/api/projects")).status).toBe(200);
  });

  it("Token auch aus <dataDir>/.env, Umgebung hat Vorrang", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { tempDir } = await import("./helpers.js");
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/.env`, "QUINE_WORKER_TOKEN=aus-der-datei\n");
    const fromFile = await setup({ env: { QUINE_WORKER_TOKEN: "" }, config: { dataDir: dir } });
    expect(fromFile.quine.config.workerToken).toBe("aus-der-datei");
    expect((await fromFile.worker("/claim", {}, "aus-der-datei")).status).toBe(204);
  });
});

describe("POST /worker/claim", () => {
  it("204 ohne Arbeit", async () => {
    const h = await setup();
    const r = await h.worker("/claim", {});
    expect(r.status).toBe(204);
    expect(r.json).toBeUndefined();
    expect((await h.worker("/claim")).status).toBe(204); // auch ohne Body
  });

  it("gibt den Plan-Job mit lockToken, Lauf, Aufgabe, Projekt und Plänen", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id, { title: "Login", body: "bitte" });
    const r = await h.worker<{ job: { id: string; kind: string; status: string; attempts: number; lockToken: string; lockedUntil: string; payload: { runId: string } }; run: Run; task: Task; project: unknown; plans: Plan[] }>("/claim", { agent: "claude-code" });
    expect(r.status).toBe(200);
    expect(r.json.job).toMatchObject({ kind: "plan", status: "locked", attempts: 1, lockToken: expect.any(String), lockedUntil: expect.any(String) });
    expect(r.json.job.lockToken.length).toBeGreaterThan(8);
    expect(r.json.job.payload).toMatchObject({ taskId: t.id, projectId: p.id, phase: "plan", runId: r.json.run.id });
    expect(r.json.run).toMatchObject({ taskId: t.id, phase: "plan", agent: "claude-code", status: "running" });
    expect(r.json.task).toMatchObject({ id: t.id, title: "Login", body: "bitte", status: "planning" });
    expect(r.json.project).toEqual(p);
    expect(r.json.plans).toEqual([]);
    // Dieselbe Aufgabe wird nicht ein zweites Mal vergeben.
    expect((await h.worker("/claim", {})).status).toBe(204);
  });

  it("answerer ist eine gültige Job-Art; ohne Klärung im Modus auto gibt es nie einen Beantworter-Job (auch nicht für Aufgaben in planning)", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    expect((await h.worker("/claim", { kinds: ["answerer"] })).status).toBe(204);
    expect((await h.worker("/claim", { kinds: ["answerer", "plan"] })).status).toBe(200);
  });

  it("kinds begrenzt, was vergeben wird; ungültige kinds: 400", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    expect((await h.worker("/claim", { kinds: ["build"] })).status).toBe(204);
    const bad = await h.worker<ErrorReply>("/claim", { kinds: ["deploy"] });
    expect(bad.status).toBe(400);
    expect((await h.worker("/claim", { kinds: [] })).status).toBe(400);
    expect((await h.worker("/claim", { unbekannt: 1 })).status).toBe(400);
    expect((await h.worker("/claim", { kinds: ["plan"] })).status).toBe(200);
  });

  it("Build-Job: Aufgabe geht über run-started nach running", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    const t = await h.task(p.id);
    await h.queued(t.id);
    const r = await h.worker<{ job: { kind: string }; run: Run; task: Task }>("/claim", { kinds: ["build"] });
    expect(r.status).toBe(200);
    expect(r.json.job.kind).toBe("build");
    expect(r.json.run.phase).toBe("build");
    expect(r.json.task.status).toBe("running");
    expect(transitions(h.events, t.id).at(-1)).toBe("run-started→running");
    // plans enthält die Freigabe
    const again = (await h.api<Plan[]>("GET", `/api/tasks/${t.id}/plans`)).json;
    expect(again[0]?.approval?.decision).toBe("approved");
  });
});

describe("claim: decisions (Entscheidung 0021, Baustein B)", () => {
  type Claimed = { job: { kind: string }; decisions: { record: boolean; path: string } };

  it("Standard bei plan- und build-Jobs; Projektwerte nach PATCH, je Projekt getrennt", async () => {
    const h = await setup();
    const p1 = await h.project({ automation: "semi-auto" });
    const planned = await h.task(p1.id);
    const plan = await h.worker<Claimed>("/claim", { kinds: ["plan"] });
    expect(plan.json.job.kind).toBe("plan");
    expect(plan.json.decisions).toEqual({ record: false, path: "docs/decisions" });
    expect(planned.id).toBeTruthy();

    const p2 = await h.project({ automation: "semi-auto", name: "zwei" });
    const t = await h.task(p2.id);
    await h.queued(t.id);
    const patch = await h.api("PATCH", `/api/projects/${p2.id}/settings`, { "decisions.record": true, "decisions.path": "doc/entscheidungen" });
    expect(patch.status).toBe(200);
    const build = await h.worker<Claimed>("/claim", { kinds: ["build"] });
    expect(build.json.job.kind).toBe("build");
    expect(build.json.decisions).toEqual({ record: true, path: "doc/entscheidungen" });

    // anderes Projekt bleibt beim Standard
    await h.task(p1.id, { title: "Zweite" });
    const other = await h.worker<Claimed>("/claim", { kinds: ["plan"] });
    expect(other.json.decisions).toEqual({ record: false, path: "docs/decisions" });
  });
});

describe("POST /worker/runs/:id/events", () => {
  it("verteilt AgentEvents als run.event; Einzelereignis, Liste und { events } sind erlaubt", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const runId = claim?.run.id;

    const one = await h.sendEvents<{ accepted: number; cancel: boolean }>(claim, { type: "message", text: "Hallo" });
    expect(one.status).toBe(200);
    expect(one.json).toEqual({ accepted: 1, cancel: false });
    await h.sendEvents(claim, [
      { type: "tool_call", name: "Read", input: { path: "a.ts" } },
      { type: "file_change", path: "a.ts" },
    ]);
    await h.sendEvents(claim, { events: [{ type: "usage", tokens: 1200 }, { type: "done", ok: true, summary: "fertig" }] });

    expect(ofType(h.events, "run.event").map((e) => [e.runId, e.event.type])).toEqual([
      [runId, "message"],
      [runId, "tool_call"],
      [runId, "file_change"],
      [runId, "usage"],
      [runId, "done"],
    ]);
    expect(ofType(h.events, "run.event")[1]?.event).toEqual({ type: "tool_call", name: "Read", input: { path: "a.ts" } });
  });

  it("tool_call behält id und parentId (Subagents); zu lange Kennungen werden abgelehnt, ohne die Felder bleibt es gültig", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const ok = await h.sendEvents<{ accepted: number }>(claim, [
      { type: "tool_call", id: "B1", parentId: "A1", name: "Bash", input: {} },
      { type: "tool_call", name: "Read", input: {} },
    ]);
    expect(ok.status).toBe(200);
    const calls = ofType(h.events, "run.event").map((e) => e.event);
    expect(calls[0]).toEqual({ type: "tool_call", id: "B1", parentId: "A1", name: "Bash", input: {} });
    expect(calls[1]).toEqual({ type: "tool_call", name: "Read", input: {} });
    const bad = await h.sendEvents(claim, { type: "tool_call", id: "x".repeat(201), name: "Bash", input: {} });
    expect(bad.status).toBe(400);
  });

  it("approval_request wird zusätzlich als approval.requested gesendet", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    await h.sendEvents(claim, { type: "approval_request", action: "git push", risk: "high" });
    expect(ofType(h.events, "approval.requested")).toEqual([{ type: "approval.requested", runId: claim?.run.id, action: "git push", risk: "high" }]);
    expect(ofType(h.events, "run.event")).toHaveLength(1);
  });

  it("ungültige Ereignisse: 400 und nichts wird verteilt; unbekannter Lauf: 404", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const before = h.events.length;
    for (const body of [{ type: "unbekannt" }, { type: "message" }, [], { events: [] }, [{ type: "message", text: "ok" }, { type: "kaputt" }], "text"]) {
      const r = await h.sendEvents(claim, body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
    }
    expect(h.events.length).toBe(before);
    expect((await h.sendEvents(claim, { type: "message", text: "x" }, { runId: "gibt-es-nicht" })).status).toBe(404);
  });

  describe("Header X-Quine-Job-Id und X-Quine-Lock-Token (Entscheidung 0006)", () => {
    async function started() {
      const h = await setup({ config: { lockMs: 60_000 } });
      const p = await h.project();
      await h.task(p.id);
      const claim = await h.claim();
      return { h, claim };
    }

    it.each([
      ["beide fehlen", { jobId: null, lockToken: null }],
      ["Job-ID fehlt", { jobId: null }],
      ["Sperr-Token fehlt", { lockToken: null }],
      ["Job-ID leer", { jobId: "  " }],
      ["Sperr-Token leer", { lockToken: "" }],
    ])("400, wenn %s: nichts wird verteilt, die Sperre bleibt unverändert", async (_label, over) => {
      const { h, claim } = await started();
      const before = (await h.quine.storage.jobs.get(claim?.job.id ?? ""))?.lockedUntil;
      const r = await h.sendEvents<ErrorReply>(claim, { type: "message", text: "x" }, over);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe("missing_headers");
      expect(ofType(h.events, "run.event")).toEqual([]);
      expect((await h.quine.storage.jobs.get(claim?.job.id ?? ""))?.lockedUntil).toBe(before);
    });

    it("falscher Sperr-Token: 409 lock_lost, nichts wird verteilt, die Sperre bleibt unverändert", async () => {
      const { h, claim } = await started();
      const before = await h.quine.storage.jobs.get(claim?.job.id ?? "");
      const r = await h.sendEvents<ErrorReply>(claim, { type: "message", text: "x" }, { lockToken: "geraten" });
      expect(r.status).toBe(409);
      expect(r.json.error).toMatchObject({ code: "lock_lost", details: { jobId: claim?.job.id } });
      expect(ofType(h.events, "run.event")).toEqual([]);
      expect(await h.quine.storage.jobs.get(claim?.job.id ?? "")).toEqual(before);
    });

    it("der Token des Workers zählt, nicht ein selbst gelesener: Nach Ablauf und Neuvergabe ist der alte Token 409, der neue 200", async () => {
      const h = await setup({ config: { lockMs: 40 } });
      const p = await h.project();
      await h.task(p.id);
      const old = await h.claim();
      await new Promise((r) => setTimeout(r, 80));
      const current = await h.claim();
      expect(current?.job.id).toBe(old?.job.id);
      expect(current?.job.lockToken).not.toBe(old?.job.lockToken);
      expect((await h.sendEvents(old, { type: "message", text: "alt" })).status).toBe(409);
      expect((await h.sendEvents(current, { type: "message", text: "neu" })).status).toBe(200);
      expect(ofType(h.events, "run.event").map((e) => (e.event.type === "message" ? e.event.text : ""))).toEqual(["neu"]);
    });

    it("Job unbekannt: 404; Job gehört zu einem anderen Lauf: 400", async () => {
      const { h, claim } = await started();
      expect((await h.sendEvents(claim, { type: "message", text: "x" }, { jobId: "gibt-es-nicht" })).status).toBe(404);
      const p2 = await h.project({ name: "zweites" });
      await h.task(p2.id, { title: "zwei" });
      const other = await h.claim();
      const r = await h.sendEvents<ErrorReply>(claim, { type: "message", text: "x" }, { jobId: other?.job.id, lockToken: other?.job.lockToken });
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe("job_run_mismatch");
    });

    it("verlängert die Sperre mit dem Token des Workers", async () => {
      const { h, claim } = await started();
      const before = (await h.quine.storage.jobs.get(claim?.job.id ?? ""))?.lockedUntil as string;
      await new Promise((r) => setTimeout(r, 25));
      expect((await h.sendEvents(claim, { type: "message", text: "x" })).status).toBe(200);
      expect(((await h.quine.storage.jobs.get(claim?.job.id ?? ""))?.lockedUntil as string) > before).toBe(true);
    });

    it("?jobId= gibt es nicht mehr: ohne Header hilft es nicht", async () => {
      const { h, claim } = await started();
      const r = await h.request("POST", `/worker/runs/${claim?.run.id}/events?jobId=${claim?.job.id}`, { type: "message", text: "x" }, { authorization: `Bearer ${TOKEN}` });
      expect(r.status).toBe(400);
    });

    it("der Zwischenspeicher ist nur eine Abkürzung: nach einem Neustart genügen die Header", async () => {
      const dir = tempDir();
      const config = { dataDir: dir, dbPath: join(dir, "quine.db") };
      const first = await setup({ config });
      const p = await first.project();
      await first.task(p.id);
      const claim = await first.claim();
      await first.quine.close();
      const second = await setup({ config });
      expect((await second.sendEvents(claim, { type: "message", text: "nach dem Neustart" })).status).toBe(200);
      expect((await second.sendEvents(claim, { type: "message", text: "x" }, { lockToken: "falsch" })).status).toBe(409);
    });
  });

  it("abgebrochener Lauf: cancel: true und nichts wird verteilt", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    await h.api("POST", `/api/tasks/${t.id}/cancel`);
    expect((await h.getRun(claim?.run.id ?? "")).status).toBe("cancelled");
    const r = await h.sendEvents<{ accepted: number; cancel: boolean }>(claim, { type: "message", text: "noch da" });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ accepted: 0, cancel: true });
    expect(ofType(h.events, "run.event")).toEqual([]);
    // Der Job wurde mit dem Abbruch freigegeben: der Worker erfährt es auch beim Abschluss.
    const done = await h.worker<ErrorReply>(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "x" } } });
    expect(done.status).toBe(409);
    expect(done.json.error.code).toBe("lock_lost");
  });
});

describe("POST /worker/jobs/:id/complete", () => {
  it("plan-Job: speichert den Plan, sendet plan.ready, Aufgabe wartet auf Freigabe, Lauf succeeded", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    const r = await h.worker<{ planId: string }>(`/jobs/${claim?.job.id}/complete`, {
      lockToken: claim?.job.lockToken,
      result: { plan: { summary: "Login mit E-Mail", steps: ["Formular", "Route"], risks: ["Passwörter"] }, summary: "Plan steht" },
    });
    expect(r.status).toBe(200);
    const plan = (await h.api<Plan>("GET", `/api/plans/${r.json.planId}`)).json;
    expect(plan).toMatchObject({ taskId: t.id, summary: "Login mit E-Mail", steps: ["Formular", "Route"], files: [], tests: [], risks: ["Passwörter"], evidenceIds: [], author: { agent: "worker" } });
    expect(ofType(h.events, "plan.ready")).toEqual([{ type: "plan.ready", plan }]);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
    expect(await h.getRun(claim?.run.id ?? "")).toMatchObject({ status: "succeeded", summary: "Plan steht", finishedAt: expect.any(String) });
  });

  it("plan-Job ohne gültigen Plan: 400, Job bleibt gesperrt, mit Plan danach möglich", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const url = `/jobs/${claim?.job.id}/complete`;
    expect((await h.worker<ErrorReply>(url, { lockToken: claim?.job.lockToken })).status).toBe(400);
    expect((await h.worker(url, { lockToken: claim?.job.lockToken, result: { plan: { summary: "" } } })).status).toBe(400);
    expect((await h.worker(url, { lockToken: claim?.job.lockToken, result: { plan: { summary: "ok", steps: "kein-array" } } })).status).toBe(400);
    expect((await h.api<Plan[]>("GET", "/api/plans")).json).toEqual([]);
    expect((await h.getRun(claim?.run.id ?? "")).status).toBe("running");
    expect((await h.worker(url, { lockToken: claim?.job.lockToken, result: { plan: { summary: "ok" } } })).status).toBe(200);
  });

  it("build-Job: Aufgabe geht nach in-review, Lauf succeeded", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(claim?.task.id ?? "", { summary: "PR bereit" }) });
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(transitions(h.events, t.id).at(-1)).toBe("run-succeeded→in-review");
    expect(await h.getRun(claim?.run.id ?? "")).toMatchObject({ status: "succeeded", summary: "PR bereit" });
    expect(ofType(h.events, "task.status").at(-1)?.reason).toBe("PR bereit");
  });

  it("falsches Token: 409 lock_lost mit Job-ID, nichts ändert sich; richtiges Token klappt danach", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    await h.task(p.id);
    const claim = await h.claim();
    const r = await h.worker<ErrorReply>(`/jobs/${claim?.job.id}/complete`, { lockToken: "geraten", result: { plan: { summary: "x" } } });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatchObject({ code: "lock_lost", details: { jobId: claim?.job.id } });
    expect((await h.getRun(claim?.run.id ?? "")).status).toBe("running");
    expect((await h.api<Plan[]>("GET", "/api/plans")).json).toEqual([]);
    expect((await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "x" } } })).status).toBe(200);
  });

  it("abgelaufene Sperre: neue Vergabe bekommt neuen Token, der alte Inhaber bekommt 409 bei complete und fail", async () => {
    const h = await setup({ config: { lockMs: 30 } });
    const p = await h.project();
    await h.task(p.id);
    const first = await h.claim();
    await sleep(60);
    const second = await h.claim();
    expect(second?.job.id).toBe(first?.job.id);
    expect(second?.job.lockToken).not.toBe(first?.job.lockToken);
    expect(second?.job.attempts).toBe(2);
    expect(second?.run.id).toBe(first?.run.id); // derselbe Lauf, zweiter Versuch

    const plan = { summary: "x" };
    const lateComplete = await h.worker<ErrorReply>(`/jobs/${first?.job.id}/complete`, { lockToken: first?.job.lockToken, result: { plan } });
    expect(lateComplete.status).toBe(409);
    expect(lateComplete.json.error).toMatchObject({ code: "lock_lost", details: { jobId: first?.job.id } });
    const lateFail = await h.worker<ErrorReply>(`/jobs/${first?.job.id}/fail`, { lockToken: first?.job.lockToken, error: "zu spät" });
    expect(lateFail.status).toBe(409);
    expect((await h.getRun(second?.run.id ?? "")).status).toBe("running"); // der neue Inhaber ist unberührt
    expect((await h.getTask(second?.task.id ?? "")).status).toBe("planning");

    const ok = await h.worker(`/jobs/${second?.job.id}/complete`, { lockToken: second?.job.lockToken, result: { plan } });
    expect(ok.status).toBe(200);
  });

  it("zweimal abschließen: 409; unbekannter Job: 404; ungültiger Body: 400", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    const body = { lockToken: claim?.job.lockToken, result: { plan: { summary: "x" } } };
    expect((await h.worker(`/jobs/${claim?.job.id}/complete`, body)).status).toBe(200);
    expect((await h.worker<ErrorReply>(`/jobs/${claim?.job.id}/complete`, body)).status).toBe(409);
    const unknown = await h.worker<ErrorReply>("/jobs/gibt-es-nicht/complete", { lockToken: "x" });
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.code).toBe("not_found");
    expect((await h.worker("/jobs/gibt-es-nicht/fail", { lockToken: "x", error: "e" })).status).toBe(404);
    expect((await h.worker(`/jobs/${claim?.job.id}/complete`, {})).status).toBe(400);
    expect((await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: "" })).status).toBe(400);
    expect((await h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: "x" })).status).toBe(400); // error fehlt
  });
});

describe("POST /worker/jobs/:id/fail", () => {
  it("meldet den Versuch; Job kommt zurück, der Lauf steht auf queued", async () => {
    const h = await setup();
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim();
    const r = await h.worker<{ retry: boolean; attempts: number; retryAfter?: string }>(`/jobs/${claim?.job.id}/fail`, {
      lockToken: claim?.job.lockToken,
      error: "Docker nicht erreichbar",
    });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ retry: true, attempts: 1, retryAfter: expect.any(String) });
    expect(await h.getRun(claim?.run.id ?? "")).toMatchObject({ status: "queued", summary: "Docker nicht erreichbar" });
    expect((await h.getTask(t.id)).status).toBe("planning");

    const again = await h.claim();
    expect(again?.job.id).toBe(claim?.job.id);
    expect(again?.run.id).toBe(claim?.run.id);
    expect(again?.job.attempts).toBe(2);
    expect(again?.job.lastError).toBe("Docker nicht erreichbar");
    expect(again?.job.lockToken).not.toBe(claim?.job.lockToken);
    // der Token des ersten Versuchs gilt nicht mehr
    expect((await h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "alt" })).status).toBe(409);
  });

  it("wartet mit retryAfter: vor Ablauf keine Neuvergabe", async () => {
    const h = await setup({ config: { retryDelayMs: 100 } });
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim();
    await h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "x" });
    expect(await h.claim()).toBeUndefined();
    await sleep(150);
    expect((await h.claim())?.job.attempts).toBe(2);
  });
});

describe("POST /worker/jobs/:id/skills (Abgleich je Projekt, Entscheidung 0036 A)", () => {
  type Claimed = { job: { id: string; lockToken: string } };
  const claimed = async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto" });
    await h.task(p.id);
    const c = await h.worker<Claimed>("/claim", { kinds: ["plan"] });
    return { h, p, job: c.json.job };
  };

  it("speichert die Namen je Projekt; GET /agents gleicht sie ab", async () => {
    const { h, p, job } = await claimed();
    const r = await h.worker(`/jobs/${job.id}/skills`, { lockToken: job.lockToken, names: ["test", "lint"], paths: [".claude/skills"], sha: "a".repeat(40) });
    expect(r.status).toBe(200);
    const seen = await h.quine.projectSkills.get(p.id);
    expect(seen).toMatchObject({ names: ["lint", "test"], paths: [".claude/skills"], sha: "a".repeat(40) });
    const v = await h.api<{ skillSources: { names: string[] } }>("GET", `/api/projects/${p.id}/agents`);
    expect(v.json.skillSources.names).toEqual(["lint", "test"]);
  });

  it("verlangt eine gültige Sperre (409) und einen bekannten Job (404)", async () => {
    const { h, p, job } = await claimed();
    const bad = await h.worker<ErrorReply>(`/jobs/${job.id}/skills`, { lockToken: "falsch", names: ["x"], paths: [] });
    expect(bad.status).toBe(409);
    expect((await h.worker(`/jobs/gibt-es-nicht/skills`, { lockToken: job.lockToken, names: [], paths: [] })).status).toBe(404);
    expect(await h.quine.projectSkills.get(p.id)).toBeUndefined();
    expect((await h.worker("/jobs/x/skills", {}, "falsch")).status).toBe(401);
  });

  it.each([
    [{ names: ["../etc"], paths: [] }],
    [{ names: ["a b"], paths: [] }],
    [{ names: ["ok"], paths: ["../out"] }],
    [{ names: Array.from({ length: 101 }, (_, i) => `s${i}`), paths: [] }],
    [{ names: [], paths: [], extra: 1 }],
    [{ names: [], paths: [], sha: "xyz" }],
  ])("400 bei ungültiger Meldung %j", async (body) => {
    const { h, p, job } = await claimed();
    const r = await h.worker(`/jobs/${job.id}/skills`, { lockToken: job.lockToken, ...body });
    expect(r.status).toBe(400);
    expect(await h.quine.projectSkills.get(p.id)).toBeUndefined();
  });
});

describe("Mehrere Repos (Entscheidung 0039, Baustein A)", () => {
  const extra = { id: "api", repoUrl: "https://example.test/acme/api.git", scmPlugin: "@quine/plugin-scm-fake" };

  it("Claim enthält repos nur bei Mehr-Repo-Projekten", async () => {
    const h = await setup();
    const single = await h.project({ repoUrl: "https://example.test/acme/web.git" });
    await h.task(single.id);
    const one = await h.worker<{ repos?: unknown }>("/claim", { kinds: ["plan"] });
    expect(one.json.repos).toBeUndefined();

    const multi = await h.project({ name: "Mehrere", repoUrl: "https://example.test/acme/web2.git" });
    await h.api("PUT", `/api/projects/${multi.id}/repos`, { repos: [{ ...extra, description: "Backend" }] });
    await h.task(multi.id);
    const two = await h.worker<{ repos?: { id: string; main: boolean; description: string }[] }>("/claim", { kinds: ["plan"] });
    expect(two.json.repos?.map((r) => [r.id, r.main])).toEqual([["web2", true], ["api", false]]);
    expect(two.json.repos?.[1]?.description).toBe("Backend");
  });

  it("Plan mit Präfix wird akzeptiert; fehlender oder unbekannter Präfix: 400; Ein-Repo-Projekt unverändert", async () => {
    const h = await setup();
    const p = await h.project({ repoUrl: "https://example.test/acme/web3.git" });
    await h.api("PUT", `/api/projects/${p.id}/repos`, { repos: [extra] });
    await h.task(p.id);
    const claim = await h.claim();
    const url = `/jobs/${claim?.job.id}/complete`;
    const plan = (files: string[]): unknown => ({ lockToken: claim?.job.lockToken, result: { plan: { summary: "ok", files } } });
    const noPrefix = await h.worker<ErrorReply>(url, plan(["src/a.ts"]));
    expect(noPrefix.status).toBe(400);
    expect((await h.worker(url, plan(["web3:a.ts", "zzz:b.ts"]))).status).toBe(400);
    expect((await h.worker(url, plan(["web3:a.ts", "api:b.ts"]))).status).toBe(200);

    const h2 = await setup();
    const q = await h2.project();
    await h2.task(q.id);
    const c2 = await h2.claim();
    expect((await h2.worker(`/jobs/${c2?.job.id}/complete`, { lockToken: c2?.job.lockToken, result: { plan: { summary: "ok", files: ["src/a.ts", "x:y"] } } })).status).toBe(200);
  });
});

describe("Nachweise in Plänen (Entscheidung 0043, Baustein B)", () => {
  // Beispiel-Token nur zur Laufzeit zusammensetzen
  const ghToken = (): string => ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
  const note = (claim: string, confidence = 0.5) => ({ claim, confidence, kind: "note", ref: { text: `Text: ${claim}` } });

  it("Plan mit gültigem Zitat wird gespeichert, Marker und Kurz-IDs landen als volle IDs in evidenceIds", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const ev = await h.quine.evidence.add(p.id, note("Route existiert"));
    const claim = await h.claim();
    const r = await h.worker<{ planId: string }>(`/jobs/${claim?.job.id}/complete`, {
      lockToken: claim?.job.lockToken,
      result: { plan: { summary: "ok", steps: [`Route nutzen [E:${ev.id.slice(0, 8)}]`], evidenceIds: [ev.id.slice(0, 8)] } },
    });
    expect(r.status).toBe(200);
    expect((await h.api<Plan>("GET", `/api/plans/${r.json.planId}`)).json.evidenceIds).toEqual([ev.id]);
  });

  it("ungültiges Zitat: 400 mit Einzelbefunden, kein Plan, Job bleibt gesperrt; Nachweis eines anderen Projekts zählt als unbekannt", async () => {
    const h = await setup();
    const p = await h.project();
    const other = await h.project({ name: "Anderes", repoUrl: "https://example.test/acme/other.git" });
    await h.task(p.id);
    const foreign = await h.quine.evidence.add(other.id, note("fremd"));
    const claim = await h.claim({ kinds: ["plan"] });
    const url = `/jobs/${claim?.job.id}/complete`;
    const bad = await h.worker<ErrorReply & { error: { details?: string[] } }>(url, { lockToken: claim?.job.lockToken, result: { plan: { summary: "ok", steps: ["[E:12345678]"], evidenceIds: [foreign.id] } } });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toContain("Nachweise");
    expect(JSON.stringify(bad.json)).toContain("12345678");
    expect((await h.api<Plan[]>("GET", "/api/plans")).json).toEqual([]);
    expect((await h.getRun(claim?.run.id ?? "")).status).toBe("running");
    expect((await h.worker(url, { lockToken: claim?.job.lockToken, result: { plan: { summary: "ok" } } })).status).toBe(200);
  });

  it("gelöschter Nachweis darf nicht neu zitiert werden", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const ev = await h.quine.evidence.add(p.id, note("weg"));
    await h.quine.evidence.remove(ev.id);
    const claim = await h.claim();
    const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "ok", evidenceIds: [ev.id] } } });
    expect(r.status).toBe(400);
  });

  it("Claim: evidence nur mit eingeschalteter Einstellung, ohne Löschmarker, geschwärzt und begrenzt", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const keep = await h.quine.evidence.add(p.id, { ...note(`Behauptung ${ghToken()} ${"x".repeat(900)}`, 0.9) });
    // UUIDv7 beginnen bei gleichzeitig angelegten Nachweisen gleich; der Löschmarker bekommt daher eine andere ID, sonst wäre die Kurz-ID mehrdeutig
    const gone = await h.quine.storage.evidence.insert({ id: "ffffffff-0000-7000-8000-000000000001", projectId: p.id, claim: "gelöscht", source: "x", confidence: 1, coverage: "", limits: "", createdAt: "2026-12-14T10:00:00.000Z" });
    await h.quine.evidence.remove(gone.id);
    type EvClaim = { evidence?: { id: string; kind: string; claim: string; confidence: number }[] };
    const off = await h.worker<EvClaim>("/claim", { kinds: ["plan"] });
    expect(off.json.evidence).toBeUndefined();
    // Job zurückgeben und mit eingeschalteter Einstellung erneut abholen
    await h.worker(`/jobs/${off.json && (off.json as unknown as { job: { id: string } }).job.id}/fail`, { lockToken: (off.json as unknown as { job: { lockToken: string } }).job.lockToken, error: "neu", retry: true });
    expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "evidence.planner": true })).status).toBe(200);
    const on = await h.worker<EvClaim>("/claim", { kinds: ["plan"] });
    expect(on.json.evidence).toHaveLength(1);
    const item = on.json.evidence?.[0];
    expect(item?.id).toBe(keep.id.slice(0, 8));
    expect(item?.claim.length).toBeLessThanOrEqual(500);
    expect(item?.claim).not.toContain(ghToken());
    expect(JSON.stringify(on.json.evidence)).not.toContain(gone.id);
  });

  it("Claim: bei gleicher Kurz-ID steht die volle ID (nur in evidenceIds nennbar), sonst die Kurz-ID", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const source = encodePayload({ version: 1, kind: "note", ref: { text: "t" } });
    const ids = ["aaaaaaaa-0000-7000-8000-000000000001", "aaaaaaaa-0000-7000-8000-000000000002", "bbbbbbbb-0000-7000-8000-000000000001"];
    for (const id of ids) await h.quine.storage.evidence.insert({ id, projectId: p.id, claim: id.slice(-1), source, confidence: 1, coverage: "", limits: "", createdAt: "2026-12-14T10:00:00.000Z" });
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "evidence.planner": true });
    const r = await h.worker<{ evidence?: { id: string }[] }>("/claim", { kinds: ["plan"] });
    expect(r.json.evidence?.map((e) => e.id).sort()).toEqual([ids[0], ids[1], "bbbbbbbb"].sort());
  });
});
