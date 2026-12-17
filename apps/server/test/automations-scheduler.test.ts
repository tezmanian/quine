import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setup, type Harness } from "./helpers.js";

/** Fester, von Hand gestellter Zeitgeber: keine echte Zeit, keine Schlafzeiten */
function clock(start = "2026-12-16T10:00:00Z") {
  const c = { t: Date.parse(start) };
  return { c, now: (): Date => new Date(c.t), hours: (n: number): void => void (c.t += n * 3_600_000) };
}

type Claimed = NonNullable<Awaited<ReturnType<Harness["claim"]>>> & {
  automation?: { automationId: string; name: string; command: string; timeoutMinutes: number; trigger: string; ref: string; type: string };
};
type Defn = { id: string; enabled: boolean };
const base = { name: "Sicherheits-Audit", type: "audit", command: "echo prüfe", format: "npm-audit" };

async function prepare(h: Harness, body: Record<string, unknown>, enabledSetting = true): Promise<{ projectId: string; id: string }> {
  const p = await h.project();
  if (enabledSetting) expect((await h.api("PATCH", `/api/projects/${p.id}/settings`, { "automations.enabled": true })).status).toBe(200);
  const r = await h.api<Defn>("POST", `/api/projects/${p.id}/automations`, { ...base, ...body });
  expect(r.status).toBe(201);
  return { projectId: p.id, id: r.json.id };
}
const claim = (h: Harness): Promise<Claimed | undefined> => h.claim({ kinds: ["automation"] }) as Promise<Claimed | undefined>;
const raw = (over: Record<string, unknown> = {}) => ({ output: "{\"advisories\":{}}", exitCode: 0, durationMs: 10, hints: [], truncated: false, ...over });
const finish = (h: Harness, c: Claimed, result: Record<string, unknown> = raw()) => h.worker(`/jobs/${c.job.id}/complete`, { lockToken: c.job.lockToken, result: { summary: "fertig", automation: result } });
/** Folgen nach dem Commit laufen asynchron (Datei des Servers): kurz abfragen statt fest schlafen */
async function until<T>(fn: () => Promise<T | undefined>, tries = 400): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("Bedingung nie erfüllt");
}
/** Gemerkte Merges einer Automatisierung (Zustand liegt in der Datei, nicht im Arbeitsspeicher) */
const pendingMerges = (h: Harness, projectId: string, id: string): number => {
  try {
    const file = JSON.parse(readFileSync(join(h.dataDir, "projects", projectId, "automation-runs.json"), "utf8")) as { state: Record<string, { merges?: { count: number } }> };
    return file.state[id]?.merges?.count ?? 0;
  } catch {
    return 0;
  }
};
const runsOf = async (h: Harness, projectId: string, id: string) => (await h.api<{ runs: { status: string; trigger: string }[] }>("GET", `/api/projects/${projectId}/automations/${id}/runs`)).json.runs;

describe("Automatisierungen: Zeitplan", () => {
  it("Intervall seit dem Einschalten: vorher kein Job, danach genau einer an der System-Aufgabe (Phase review, kein Agent)", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const { projectId, id } = await prepare(h, { trigger: { kind: "schedule", every: "daily" }, enabled: true });
    expect(await claim(h)).toBeUndefined();
    t.hours(23);
    expect(await claim(h)).toBeUndefined();
    t.hours(2);
    const c = (await claim(h)) as Claimed;
    expect(c.run.phase).toBe("review");
    expect(c.job.kind).toBe("automation");
    expect(c.automation).toMatchObject({ automationId: id, name: base.name, command: "echo prüfe", trigger: "schedule", ref: "main", type: "audit", timeoutMinutes: 10 });
    // der Claim trägt keine Zugangsdaten und keine MCP-Server
    expect(Object.keys(c.automation ?? {}).sort()).toEqual(["automationId", "command", "name", "ref", "timeoutMinutes", "trigger", "type"]);
    expect((c as { mcp?: unknown }).mcp).toBeUndefined();
    // die System-Aufgabe ist nicht im Board; kein zweiter Job, solange einer läuft
    expect((await h.api<unknown[]>("GET", "/api/tasks")).json).toEqual([]);
    expect(await claim(h)).toBeUndefined();
    expect((await finish(h, c)).status).toBe(200);
    const [run] = await until(async () => {
      const r = await runsOf(h, projectId, id);
      return r.length > 0 ? r : undefined;
    });
    expect(run).toMatchObject({ status: "ok", trigger: "schedule" });
    // abgearbeitet: das nächste Intervall beginnt jetzt
    expect(await claim(h)).toBeUndefined();
    t.hours(25);
    expect(await claim(h)).toBeDefined();
  });

  it("wöchentlich: erst nach sieben Tagen", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    await prepare(h, { trigger: { kind: "schedule", every: "weekly" }, enabled: true });
    t.hours(24 * 6);
    expect(await claim(h)).toBeUndefined();
    t.hours(25);
    expect(await claim(h)).toBeDefined();
  });

  it("außerhalb von schedule.windows zurückgestellt und nach dem Öffnen höchstens einmal nachgeholt", async () => {
    const t = clock("2026-12-16T10:00:00Z"); // Mittwoch
    const h = await setup({ now: t.now });
    const { projectId, id } = await prepare(h, { trigger: { kind: "schedule", every: "daily" }, enabled: true });
    expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, { "schedule.windows": "Mo-Fr 08:00-09:00", "schedule.timezone": "UTC" })).status).toBe(200);
    t.hours(24 * 2); // zwei Intervalle verpasst (jetzt Freitag), Fenster zu
    expect(await claim(h)).toBeUndefined();
    expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, { "schedule.windows": "Mo-Fr 09:00-12:00" })).status).toBe(200);
    const c = (await claim(h)) as Claimed;
    expect(c.automation?.automationId).toBe(id);
    expect((await finish(h, c)).status).toBe(200);
    await until(async () => ((await runsOf(h, projectId, id)).length > 0 ? true : undefined));
    expect(await claim(h)).toBeUndefined();
    expect((await runsOf(h, projectId, id)).length).toBe(1);
  });

  it("nichts bei Einstellung aus, ausgeschalteter Automatisierung, Projektpause und Systempause", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const { projectId, id } = await prepare(h, { trigger: { kind: "schedule", every: "daily" }, enabled: true }, false);
    t.hours(48);
    expect(await claim(h), "automations.enabled ist aus").toBeUndefined();
    await h.api("PATCH", `/api/projects/${projectId}/settings`, { "automations.enabled": true, "project.paused": true });
    expect(await claim(h), "Projekt pausiert").toBeUndefined();
    await h.api("PATCH", `/api/projects/${projectId}/settings`, { "project.paused": false });
    expect((await h.api("POST", "/api/system/pause", {})).status).toBe(200);
    expect(await claim(h), "Systempause").toBeUndefined();
    expect((await h.api("POST", "/api/system/resume")).status).toBe(200);
    expect((await h.api("PATCH", `/api/projects/${projectId}/automations/${id}`, { enabled: false })).status).toBe(200);
    expect(await claim(h), "Automatisierung aus").toBeUndefined();
    expect((await h.api("PATCH", `/api/projects/${projectId}/automations/${id}`, { enabled: true })).status).toBe(200);
    t.hours(25);
    expect(await claim(h)).toBeDefined();
  });

  it("wird die Einstellung nach der Vergabe, aber vor dem Claim ausgeschaltet, wird der Job verworfen; die Automatisierung bleibt fällig", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const { projectId } = await prepare(h, { trigger: { kind: "schedule", every: "daily" }, enabled: true });
    t.hours(25);
    // Job entsteht im Scheduler, noch bevor der Worker ihn übernimmt: Einstellung aus dazwischen
    const first = (await claim(h)) as Claimed;
    expect(first).toBeDefined();
    await h.api("PATCH", `/api/projects/${projectId}/settings`, { "automations.enabled": false });
    expect((await h.worker(`/jobs/${first.job.id}/fail`, { lockToken: first.job.lockToken, error: "abgebrochen", retry: false })).status).toBe(200);
    await h.api("PATCH", `/api/projects/${projectId}/settings`, { "automations.enabled": true });
    expect(await claim(h), "Wiederholung zeitbasiert: erst nach der Wartezeit").toBeUndefined();
    t.hours(1);
    expect(await claim(h)).toBeDefined();
  });
});

describe("Automatisierungen: nach Merge und von Hand", () => {
  const merged = (h: Harness, taskId: string): void => h.quine.bus.emit({ type: "task.status", taskId, status: "done", via: "merged" });
  const seeded = async (h: Harness, projectId: string): Promise<string> => (await h.task(projectId)).id;

  it("ein Merge merkt einen Wunsch (kein Doppelstart); ohne Merge und bei anderem Auslöser nichts", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const { projectId, id } = await prepare(h, { trigger: { kind: "after-merge" }, enabled: true });
    const other = await h.api<Defn>("POST", `/api/projects/${projectId}/automations`, { ...base, name: "Zeitplan", trigger: { kind: "schedule", every: "weekly" }, enabled: true });
    expect(other.status).toBe(201);
    const taskId = await seeded(h, projectId);
    t.hours(24);
    expect(await claim(h), "ohne Merge nichts").toBeUndefined();
    merged(h, taskId);
    merged(h, taskId);
    const c = (await until(async () => (await claim(h)) ?? undefined)) as Claimed;
    expect(c.automation).toMatchObject({ automationId: id, trigger: "after-merge" });
    expect(await claim(h), "kein Doppelstart").toBeUndefined();
    expect((await finish(h, c)).status).toBe(200);
    await until(async () => ((await runsOf(h, projectId, id)).length > 0 ? true : undefined));
    expect(await claim(h), "beide Merges waren in dem Lauf berücksichtigt").toBeUndefined();
  });

  it("schlägt der Lauf fehl, bleibt der Auslöser stehen (zeitbasierte Wiederholung, auch für Merges während des Laufs); erst Erfolg arbeitet ihn ab", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const { projectId, id } = await prepare(h, { trigger: { kind: "after-merge" }, enabled: true });
    const taskId = await seeded(h, projectId);
    merged(h, taskId);
    const first = (await until(async () => (await claim(h)) ?? undefined)) as Claimed;
    merged(h, taskId); // während des Laufs
    await until(async () => (pendingMerges(h, projectId, id) === 2 ? true : undefined));
    expect((await h.worker(`/jobs/${first.job.id}/fail`, { lockToken: first.job.lockToken, error: "Sandbox weg", retry: false })).status).toBe(200);
    await until(async () => (JSON.stringify(await h.quine.audit.list({ action: "automation.failed" }, { limit: 5 })).includes(id) ? true : undefined));
    expect(await claim(h), "wartet").toBeUndefined();
    expect(pendingMerges(h, projectId, id), "nicht abgearbeitet").toBe(2);
    t.hours(1);
    const second = (await claim(h)) as Claimed;
    expect(second.automation?.trigger).toBe("after-merge");
    expect((await finish(h, second)).status).toBe(200);
    await until(async () => ((await runsOf(h, projectId, id)).length > 0 ? true : undefined));
    expect(pendingMerges(h, projectId, id), "durch Erfolg abgearbeitet").toBe(0);
    expect(await claim(h)).toBeUndefined();
    // ein Merge, der erst nach der Vergabe eintrifft, bleibt offen und löst einen weiteren Lauf aus
    merged(h, taskId);
    expect(((await until(async () => (await claim(h)) ?? undefined)) as Claimed).automation?.trigger).toBe("after-merge");
  });

  it("ohne Einstellung merkt ein Merge nichts (mit Gegenprobe in einem Projekt mit Einstellung)", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const off = await prepare(h, { trigger: { kind: "after-merge" }, enabled: true }, false);
    const on = await prepare(h, { trigger: { kind: "after-merge" }, enabled: true });
    merged(h, await seeded(h, off.projectId));
    merged(h, await seeded(h, on.projectId));
    await until(async () => (pendingMerges(h, on.projectId, on.id) === 1 ? true : undefined));
    expect(pendingMerges(h, off.projectId, off.id)).toBe(0);
    expect(await h.quine.automations.noteMerge(off.projectId)).toBe(0);
    const c = (await claim(h)) as Claimed;
    expect(c.project.id).toBe(on.projectId);
    expect(await claim(h)).toBeUndefined();
  });

  it("ein gemerkter Merge verfällt nach drei Tagen ohne Erfolg (kein ewiges Nachholen)", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const { projectId, id } = await prepare(h, { trigger: { kind: "after-merge" }, enabled: true });
    merged(h, await seeded(h, projectId));
    await until(async () => (pendingMerges(h, projectId, id) === 1 ? true : undefined));
    t.hours(73);
    expect(await claim(h)).toBeUndefined();
  });

  it("manuell: genau ein Lauf, danach ist wieder ein neuer möglich; der Worker meldet Zeitlimit als nicht ausgeführt", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const { projectId, id } = await prepare(h, { trigger: { kind: "schedule", every: "weekly" }, enabled: true });
    expect((await h.api("POST", `/api/projects/${projectId}/automations/${id}/run`)).status).toBe(202);
    expect((await h.api<{ error: { code: string } }>("POST", `/api/projects/${projectId}/automations/${id}/run`)).json.error.code).toBe("automation_running");
    const c = (await claim(h)) as Claimed;
    expect(c.automation?.trigger).toBe("manual");
    expect((await finish(h, c, raw({ exitCode: null, hints: ["timeout"], output: "" }))).status).toBe(200);
    const [run] = await until(async () => {
      const r = await runsOf(h, projectId, id);
      return r.length > 0 ? r : undefined;
    });
    expect(run).toMatchObject({ status: "not-run", trigger: "manual" });
    const view = (await h.api<{ runs: { reason?: string }[] }>("GET", `/api/projects/${projectId}/automations/${id}/runs`)).json.runs[0];
    expect(view?.reason).toContain("Zeitlimit");
  });

  it("das Zeitlimit der Automatisierung wird auf automations.timeoutMinutes gekürzt", async () => {
    const t = clock();
    const h = await setup({ now: t.now });
    const { projectId, id } = await prepare(h, { trigger: { kind: "schedule", every: "daily" }, enabled: true, timeoutMinutes: 90 });
    await h.api("PATCH", `/api/projects/${projectId}/settings`, { "automations.timeoutMinutes": 15 });
    await h.api("POST", `/api/projects/${projectId}/automations/${id}/run`);
    expect(((await claim(h)) as Claimed).automation?.timeoutMinutes).toBe(15);
  });
});
