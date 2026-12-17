import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { Logger, UserRole } from "@quine/plugin-sdk";
import { createApp } from "../src/app.js";
import type { ExportService } from "../src/transfer/export.js";
import { exportFileSchema, type ExportFile } from "../src/transfer/format.js";
import { TOKEN, authFakeState, loginAs, setup, tempDir, type Harness, type SetupOptions } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const DIFF = Buffer.concat([Buffer.from("diff --git a/a.txt b/a.txt\n+Grüße\n"), Buffer.from([0, 1, 2, 255, 254, 7, 8])]);

interface Raw {
  status: number;
  buf: Buffer;
  res: Response;
}

/** Roher Aufruf (die Antwort ist eine Binärdatei); mit UI-Token, falls gesetzt. */
async function post(h: Harness, body: unknown, headers: Record<string, string> = {}): Promise<Raw> {
  const token = h.quine.config.uiToken;
  const res = await createApp(h.quine).request("/api/export", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()), res };
}

const errorOf = (r: Raw): { code: string; message: string; details?: { secrets?: string[] } } => (JSON.parse(r.buf.toString("utf8")) as { error: { code: string; message: string } }).error;
const unpack = (r: Raw): string => gunzipSync(r.buf).toString("utf8");
const fileOf = (r: Raw): ExportFile => exportFileSchema.parse(JSON.parse(unpack(r)));
const tempFiles = (h: Harness): string[] => (existsSync(join(h.dataDir, "exports")) ? readdirSync(join(h.dataDir, "exports")) : []);
/** Die Temp-Datei verschwindet, sobald der Strom der Antwort geschlossen ist (kurz danach). */
const noTempFiles = (h: Harness): Promise<void> => vi.waitFor(() => expect(tempFiles(h)).toEqual([]), { timeout: 15_000, interval: 20 });

function capture(): { log: Logger; lines: { level: string; msg: string; data: unknown }[] } {
  const lines: { level: string; msg: string; data: unknown }[] = [];
  const at = (level: string) => (msg: string, data?: unknown) => void lines.push({ level, msg, data });
  return { log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }, lines };
}

interface Seed {
  h: Harness;
  projectId: string;
  taskId: string;
  planId: string;
  buildRunId: string;
  lockToken: string;
}

/** Projekt, Aufgabe mit Plan, gescheitertem build-Lauf samt Patch und Lauf-Ereignissen, dazu Zustand in ci/reviews/intake. */
async function seed(options: SetupOptions = {}): Promise<Seed> {
  const h = await setup({ ...options, config: { lockMs: 60_000, maxAttempts: 1, ...options.config } });
  const p = await h.project();
  const t = await h.task(p.id, { body: "Beschreibung der Aufgabe" });
  await h.queued(t.id);
  const plan = (await h.quine.storage.plans.list({ taskId: t.id }))[0];
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim || !plan) throw new Error("Aufbau fehlgeschlagen");
  await h.quine.patches.save(claim.run.id, DIFF);
  const failed = await h.worker(`/jobs/${claim.job.id}/fail`, { lockToken: claim.job.lockToken, error: "kaputt" });
  expect(failed.status).toBe(200);
  const lines = [1, 2, 3].map((seq) => JSON.stringify({ at: "2026-12-08T10:00:00.000Z", seq, event: { type: "log", text: `Zeile ${seq}` } }));
  const events = join(h.dataDir, "runs", `${claim.run.id}.jsonl`);
  writeFileSync(events, `${lines.join("\n")}\n{halb geschrieben\n`);
  // Zustand der Dateien: über die echten Objekte im Speicher (der Export liest deren Stand, nicht die Datei)
  const deps = (h.quine.exporter as unknown as { deps: Record<string, Record<string, (...a: never[]) => unknown>> }).deps;
  const priv = <T>(o: unknown, name: string, ...args: unknown[]): Promise<T> => (o as Record<string, (...a: unknown[]) => Promise<T>>)[name]!(...args);
  await priv(deps["review"], "remember", t.id, { id: "rev1", createdAt: "2026-12-08T09:00:00.000Z" });
  await priv(deps["ci"], "mutate", (s: { tasks: Record<string, unknown> }) => {
    s.tasks[t.id] = { handledCommits: { [`${"a".repeat(40)}`]: { state: "commented" } }, fixAttempts: 2 };
  });
  await h.quine.storage.tasks.update(t.id, { ignoredDependencies: ["dep-1"] });
  await priv(deps["ignoreLog"], "record", t.id, { dependencyId: "dep-1", by: "ada", at: "2026-12-08T09:45:00.000Z" });
  const intake = deps["intake"] as unknown as { chain: Promise<void>; load(): Promise<Record<string, unknown>>; save(): Promise<void> };
  const st = (await intake.load()) as { since: Record<string, string>; reported: string[]; externalBlockers: Record<string, string[]>; planCommentAt: Record<string, string> };
  st.since[p.id] = "2026-12-08T08:00:00.000Z";
  st.reported.push(`replan:${t.id}:${plan.id}:x`, "fremd:andere-aufgabe");
  st.externalBlockers[t.id] = ["#12"];
  st.planCommentAt[plan.id] = "2026-12-08T08:30:00.000Z";
  await intake.save();
  return { h, projectId: p.id, taskId: t.id, planId: plan.id, buildRunId: claim.run.id, lockToken: claim.job.lockToken ?? "" };
}

describe("POST /api/export: Auswahl", () => {
  it("nur Projekt: Projekt und Registerwerte, keine Aufgaben, kein Zustand", async () => {
    const { h, projectId } = await seed();
    expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, { "ci.maxFixAttempts": 4 })).status).toBe(200);
    const r = await post(h, { projects: [{ id: projectId }] });
    expect(r.status).toBe(200);
    expect(r.res.headers.get("content-type")).toBe("application/gzip");
    expect(r.res.headers.get("content-disposition")).toMatch(/^attachment; filename="quine-export-\d{4}-\d{2}-\d{2}\.json\.gz"$/);
    expect(r.buf.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(true);
    const file = fileOf(r);
    expect(file.included).toEqual(["projects"]);
    expect(file.projects).toHaveLength(1);
    expect(file.projects[0]?.project.id).toBe(projectId);
    expect(file.projects[0]?.settings).toEqual({ "ci.maxFixAttempts": 4 });
    expect(file.projects[0]?.tasks).toBeUndefined();
    expect(file.global).toBeUndefined();
    expect(file.plugins).toBeUndefined();
    expect(file.users).toBeUndefined();
    expect(unpack(r)).not.toContain("Beschreibung der Aufgabe");
    expect(unpack(r)).not.toContain("rev1");
    expect(file.format).toBe("quine-export");
    expect(file.version).toBe(1);
    expect(file.source.quineVersion).not.toBe("");
  });

  it("nur globale Einstellungen, nur plugins.json, nur Benutzer (ohne auth-Plugin: leer und nicht in included)", async () => {
    const { h } = await seed();
    expect((await h.api("PATCH", "/api/settings", { "agent.timeoutMs": 7_200_000 })).status).toBe(200);
    const g = fileOf(await post(h, { global: true }));
    expect(g.included).toEqual(["global"]);
    expect(Object.values(g.global?.settings ?? {})).toContain(7_200_000);
    expect(g.projects).toEqual([]);
    const pl = fileOf(await post(h, { plugins: true }));
    expect(pl.included).toEqual(["plugins"]);
    expect(pl.plugins).toBeDefined();
    const u = fileOf(await post(h, { users: true }));
    expect(u.included).toEqual([]);
    expect(u.users).toBeUndefined();
  });

  it("Benutzer mit auth-Plugin: nur Rolle, gesperrt, Anzeigename, Zeitstempel, Identitäten; nie Sitzung, State oder Hash", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada", email: "ada@example.test" }, bob: { subject: "2", login: "bob" } });
    const ada = (await loginAs(h, "ada")).json;
    const bob = (await loginAs(h, "bob")).json;
    // Hashes von auth-local liegen nicht in den SDK-Tabellen; kopiert werden ohnehin nur die Felder von User und UserIdentity
    await h.quine.storage.auth?.users.update(bob.user.id, { role: "member", disabled: true });
    const raw = await createApp(h.quine).request("/api/export", {
      method: "POST",
      headers: { authorization: `Bearer ${h.quine.config.uiToken}`, "x-quine-session": ada.sessionToken, "content-type": "application/json" },
      body: JSON.stringify({ users: true }),
    });
    expect(raw.status).toBe(200);
    const buf = Buffer.from(await raw.arrayBuffer());
    const plain = gunzipSync(buf).toString("utf8");
    const file = exportFileSchema.parse(JSON.parse(plain));
    expect(file.included).toEqual(["users"]);
    expect(file.users?.map((x) => x.role).sort()).toEqual(["admin", "member"]);
    expect(file.users?.find((x) => x.id === bob.user.id)).toMatchObject({ disabled: true, role: "member", identities: [{ provider: "fake", subject: "2", login: "bob" }] });
    for (const never of ["passwordHash", "tokenHash", "sessionToken", ada.sessionToken, "ada@example.test", "expiresAt"]) expect(plain).not.toContain(never);
  });

  it("Aufgaben nur mit Projekt: Pläne, Läufe, Zustand und Patch (Base64, Bytes identisch); Ereignisse nur mit Haken", async () => {
    const { h, projectId, taskId, planId, buildRunId } = await seed();
    const r = await post(h, { projects: [{ id: projectId, tasks: true }] });
    expect(r.status).toBe(200);
    const file = fileOf(r);
    expect(file.included).toEqual(["projects", "tasks"]);
    const entry = file.projects[0]?.tasks?.[0];
    expect(entry?.task.id).toBe(taskId);
    expect(entry?.plans.map((p) => p.id)).toEqual([planId]);
    expect(entry?.runs.map((x) => x.id)).toContain(buildRunId);
    expect(entry?.runs.find((x) => x.id === buildRunId)?.status).toBe("failed");
    expect(entry?.patches).toHaveLength(1);
    expect(Buffer.from(entry?.patches?.[0]?.dataBase64 ?? "", "base64").equals(DIFF)).toBe(true);
    expect(entry?.patches?.[0]?.runId).toBe(buildRunId);
    expect(entry?.events).toBeUndefined();
    expect(unpack(r)).not.toContain("Zeile 1");
    expect(file.projects[0]?.intakeSince).toBe("2026-12-08T08:00:00.000Z");
    expect(entry?.state.reviews?.handled).toEqual({ rev1: "2026-12-08T09:00:00.000Z" });
    expect(entry?.state.ci).toMatchObject({ fixAttempts: 2 });
    expect(entry?.task.ignoredDependencies).toEqual(["dep-1"]);
    expect(entry?.state.ignoredLog).toEqual([{ dependencyId: "dep-1", by: "ada", at: "2026-12-08T09:45:00.000Z" }]);
    expect(entry?.state.intake?.reported).toEqual([`replan:${taskId}:${planId}:x`]); // nur Einträge dieser Aufgabe
    expect(entry?.state.intake?.externalBlockers).toEqual(["#12"]);
    expect(entry?.state.intake?.planCommentAt).toEqual({ [planId]: "2026-12-08T08:30:00.000Z" });
    expect(unpack(r)).not.toContain("andere-aufgabe");

    const withEvents = fileOf(await post(h, { projects: [{ id: projectId, tasks: true, events: true }] }));
    expect(withEvents.included).toEqual(["projects", "tasks", "events"]);
    const ev = withEvents.projects[0]?.tasks?.[0]?.events;
    expect(ev).toHaveLength(1);
    expect(ev?.[0]?.runId).toBe(buildRunId);
    expect(ev?.[0]?.lines.map((l) => l.seq)).toEqual([1, 2, 3]); // die halb geschriebene Zeile entfällt
  });

  it("Auswahl je Projekt: ein Projekt mit Aufgaben, ein anderes ohne; alles kombiniert", async () => {
    const { h, projectId } = await seed();
    const other = await h.project({ name: "Zweites", repoUrl: "https://example.test/zwei.git" });
    await h.task(other.id, { title: "Andere Aufgabe" });
    const r = await post(h, { projects: [{ id: projectId }, { id: other.id, tasks: true }], global: true, plugins: true, users: true });
    const file = fileOf(r);
    expect(file.included).toEqual(["projects", "tasks", "global", "plugins"]);
    expect(file.projects.find((p) => p.project.id === projectId)?.tasks).toBeUndefined();
    expect(file.projects.find((p) => p.project.id === other.id)?.tasks?.map((t) => t.task.title)).toEqual(["Andere Aufgabe"]);
    expect(file.global).toBeDefined();
    expect(file.plugins).toBeDefined();
  });

  it("400 bei leerer Auswahl, Ereignissen ohne Aufgaben und Aufgaben ohne Projekt; 404 bei unbekanntem Projekt", async () => {
    const { h, projectId } = await seed();
    for (const body of [{}, { projects: [] }, { projects: [{ id: projectId, events: true }] }, { tasks: true }, "kein json", ""]) {
      const r = await post(h, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    const missing = await post(h, { projects: [{ id: "gibt-es-nicht" }] });
    expect(missing.status).toBe(404);
    expect(tempFiles(h)).toEqual([]);
  });
});

describe("POST /api/export: nie enthalten", () => {
  it("weder Jobs, Sperren, Meldungen der Worker noch .env", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, ".env"), "MEIN_GEHEIMNIS=nur-in-der-env-datei-123\n");
    const { h, projectId, lockToken } = await seed({ config: { dataDir } });
    await h.worker("/settings", { workerId: "w-1", version: "x", values: {}, running: [] });
    const r = await post(h, { projects: [{ id: projectId, tasks: true, events: true }], global: true, plugins: true });
    const text = unpack(r);
    expect(r.status).toBe(200);
    for (const never of ["nur-in-der-env-datei-123", "MEIN_GEHEIMNIS", '"lockToken"', '"lockedUntil"', '"jobs"', "workerId", "w-1", lockToken]) expect(text, never).not.toContain(never);
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(["exportedAt", "format", "global", "included", "plugins", "projects", "source", "version"]);
  });
});

describe("POST /api/export: Secret-Prüfung", () => {
  const SECRET = "geheimer-plugin-wert-123";
  const options = (extra: SetupOptions = {}): SetupOptions => ({ extraPlugins: ["needs-secret"], env: { TEST_SECRET: SECRET, QUINE_WEB_PASSWORD: "web-passwort-4711", ...extra.env }, ...extra });
  const withPluginsJson = (greeting: string): string => {
    const dir = tempDir();
    writeFileSync(join(dir, "plugins.json"), JSON.stringify({ "@quine/plugin-needs-secret": { greeting } }));
    return dir;
  };

  it("Plugin-Secret laut Manifest in plugins.json: 422 mit Namen, nie mit Wert; Temp-Datei weg; Log ohne Wert", async () => {
    const { log, lines } = capture();
    const h = await setup({ ...options(), config: { dataDir: withPluginsJson(`Hallo ${SECRET}`) }, logger: log });
    const r = await post(h, { plugins: true });
    expect(r.status).toBe(422);
    const error = errorOf(r);
    expect(error.code).toBe("secret_in_export");
    expect(error.message).toContain("plugins.json: TEST_SECRET");
    expect(error.details?.secrets).toEqual(["plugins.json: TEST_SECRET"]);
    expect(r.buf.toString("utf8")).not.toContain(SECRET);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(lines.some((l) => l.level === "warn" && JSON.stringify(l.data).includes("plugins.json: TEST_SECRET"))).toBe(true);
    expect(tempFiles(h)).toEqual([]);
    // ohne plugins.json im Export ist alles in Ordnung
    expect((await post(h, { global: true })).status).toBe(200);
  });

  it("Worker-Token, UI-Token und Passwort der Web-UI in einer Aufgabe: 422 mit allen Namen", async () => {
    const h = await setup({ ...options(), config: { uiToken: "ui-token-zum-test-99" } });
    const p = await h.project();
    await h.task(p.id, { body: `a ${TOKEN} b ui-token-zum-test-99 c web-passwort-4711 d` });
    const r = await post(h, { projects: [{ id: p.id, tasks: true }] });
    expect(r.status).toBe(422);
    const error = errorOf(r);
    expect(error.details?.secrets).toEqual(["QUINE_UI_TOKEN", "QUINE_WEB_PASSWORD", "QUINE_WORKER_TOKEN"]);
    for (const value of [TOKEN, "ui-token-zum-test-99", "web-passwort-4711"]) expect(r.buf.toString("utf8")).not.toContain(value);
    // ohne Aufgaben: kein Treffer
    expect((await post(h, { projects: [{ id: p.id }] })).status).toBe(200);
  });

  it("Formen: letztes Wort, Base64-Inhalt; Werte unter 8 Zeichen werden ignoriert", async () => {
    const basic = `Basic ${Buffer.from("benutzer:pw-token-xyz").toString("base64")}`;
    const h = await setup({ ...options({ env: { TEST_SECRET: "Bearer wort-am-ende-1234" } }) });
    const p = await h.project();
    const t = await h.task(p.id, { body: "ohne Treffer" });
    expect((await post(h, { projects: [{ id: p.id, tasks: true }] })).status).toBe(200);
    await h.quine.storage.tasks.update(t.id, { body: "nur wort-am-ende-1234 hier" });
    expect(errorOf(await post(h, { projects: [{ id: p.id, tasks: true }] })).details?.secrets).toEqual(["TEST_SECRET"]);

    const h2 = await setup({ ...options({ env: { TEST_SECRET: basic } }) });
    const p2 = await h2.project();
    await h2.task(p2.id, { body: "das Token pw-token-xyz steht hier" });
    expect(errorOf(await post(h2, { projects: [{ id: p2.id, tasks: true }] })).details?.secrets).toEqual(["TEST_SECRET"]);

    const h3 = await setup({ ...options({ env: { TEST_SECRET: "kurz123" } }) });
    const p3 = await h3.project();
    await h3.task(p3.id, { body: "kurz123 ist zu kurz" });
    expect((await post(h3, { projects: [{ id: p3.id, tasks: true }] })).status).toBe(200);
  });

  it("Secret in einem Patch (Base64 im Export) und in Lauf-Ereignissen: 422", async () => {
    const { h, projectId, buildRunId } = await seed(options());
    await h.quine.patches.save(buildRunId, Buffer.from(`diff\n+TOKEN=${SECRET}\n`));
    const patch = await post(h, { projects: [{ id: projectId, tasks: true }] });
    expect(patch.status).toBe(422);
    expect(errorOf(patch).details?.secrets).toEqual(["TEST_SECRET"]);
    await h.quine.patches.save(buildRunId, DIFF);
    writeFileSync(join(h.dataDir, "runs", `${buildRunId}.jsonl`), `${JSON.stringify({ at: "x", seq: 1, event: { type: "log", text: SECRET } })}\n`);
    expect((await post(h, { projects: [{ id: projectId, tasks: true }] })).status).toBe(200); // Ereignisse nicht gewählt
    const events = await post(h, { projects: [{ id: projectId, tasks: true, events: true }] });
    expect(events.status).toBe(422);
    expect(events.buf.toString("utf8")).not.toContain(SECRET);
  });
});

describe("POST /api/export: Obergrenze und Streaming", () => {
  /** Unkomprimierbare Lauf-Ereignisse (Zufall) für einen Lauf der Aufgabe. */
  function bulk(h: Harness, runId: string, lines: number): void {
    const out: string[] = [];
    for (let i = 1; i <= lines; i++) out.push(JSON.stringify({ at: "2026-12-08T10:00:00.000Z", seq: i, event: { type: "log", text: randomBytes(1500).toString("base64") } }));
    writeFileSync(join(h.dataDir, "runs", `${runId}.jsonl`), `${out.join("\n")}\n`);
  }

  it("zu groß: 413 mit Hinweis auf Lauf-Ereignisse, Temp-Datei gelöscht; ohne Ereignisse klappt derselbe Export", async () => {
    const { h, projectId, buildRunId } = await seed();
    bulk(h, buildRunId, 400);
    (h.quine.exporter as unknown as { max: number }).max = 100 * 1024;
    const big = await post(h, { projects: [{ id: projectId, tasks: true, events: true }] });
    expect(big.status).toBe(413);
    expect(errorOf(big).code).toBe("export_too_large");
    expect(errorOf(big).message).toContain("Ohne Lauf-Ereignisse erneut exportieren");
    expect(tempFiles(h)).toEqual([]);
    const small = await post(h, { projects: [{ id: projectId, tasks: true }] });
    expect(small.status).toBe(200);
    expect(small.buf.length).toBeLessThan(100 * 1024);
    // schon ohne Ereignisse zu groß: anderer Hinweis
    (h.quine.exporter as unknown as { max: number }).max = 200;
    const tiny = await post(h, { projects: [{ id: projectId, tasks: true }] });
    expect(tiny.status).toBe(413);
    expect(errorOf(tiny).message).toContain("Weniger Projekte wählen");
    expect(tempFiles(h)).toEqual([]);
  });

  it("der Verlauf wird zeilenweise gelesen, nie als Ganzes (read wird nicht benutzt)", async () => {
    const { h, projectId, buildRunId } = await seed();
    bulk(h, buildRunId, 300);
    const history = h.quine.history;
    const whole = vi.spyOn(history, "read");
    let yielded = 0;
    const original = history.readLines.bind(history);
    vi.spyOn(history, "readLines").mockImplementation(async function* (id: string) {
      for await (const line of original(id)) {
        yielded++;
        yield line;
      }
    });
    const r = await post(h, { projects: [{ id: projectId, tasks: true, events: true }] });
    expect(r.status).toBe(200);
    expect(whole).not.toHaveBeenCalled();
    expect(yielded).toBe(300);
    expect(fileOf(r).projects[0]?.tasks?.[0]?.events?.[0]?.lines).toHaveLength(300);
    await noTempFiles(h);
  });

  it("die Temp-Datei ist nach der Auslieferung weg; ein zweiter Export gleichzeitig: 409", async () => {
    const { h, projectId, buildRunId } = await seed();
    bulk(h, buildRunId, 200);
    const body = { projects: [{ id: projectId, tasks: true, events: true }] };
    const [a, b] = await Promise.all([post(h, body), post(h, body)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    await noTempFiles(h);
  });

  it("Temp-Dateien eines Absturzes werden beim Start aufgeräumt", async () => {
    const { h } = await seed();
    const dir = join(h.dataDir, "exports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "export-alt.json.gz"), "x", { flag: "w" });
    await (h.quine.exporter as ExportService).cleanup();
    expect(tempFiles(h)).toEqual([]);
  });
});

describe("POST /api/export: Rechte und Log", () => {
  async function withRoles(): Promise<{ h: Harness; tokens: Record<UserRole, string> }> {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob", "carol"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" }, carol: { subject: "3", login: "carol" } });
    const admin = (await loginAs(h, "ada")).json;
    const member = (await loginAs(h, "bob")).json;
    const viewer = (await loginAs(h, "carol")).json;
    await h.quine.storage.auth?.users.update(member.user.id, { role: "member" });
    return { h, tokens: { admin: admin.sessionToken, member: member.sessionToken, viewer: viewer.sessionToken } };
  }

  it("viewer und member: 403, admin: 200; ohne Sitzung: 401", async () => {
    const { h, tokens } = await withRoles();
    const p = await h.project();
    const call = (session: string | undefined) => post(h, { projects: [{ id: p.id }] }, session === undefined ? {} : { "x-quine-session": session });
    expect((await call(tokens.viewer)).status).toBe(403);
    expect((await call(tokens.member)).status).toBe(403);
    expect((await call(undefined)).status).toBe(200); // UI-Token allein = system (admin)
    expect((await call(tokens.admin)).status).toBe(200);
    expect((await call("ungueltig")).status).toBe(401);
    await noTempFiles(h);
  });

  it("ohne auth-Plugin ist jeder Aufrufer system und darf exportieren", async () => {
    const h = await setup();
    const p = await h.project();
    expect((await post(h, { projects: [{ id: p.id }] })).status).toBe(200);
  });

  it("die Log-Zeile nennt wer, Bereiche und Zahlen, aber keine Inhalte", async () => {
    const { log, lines } = capture();
    const { h, projectId } = await seed({ logger: log });
    const r = await post(h, { projects: [{ id: projectId, tasks: true, events: true }], global: true });
    expect(r.status).toBe(200);
    const line = lines.find((l) => l.msg === "Export erstellt");
    expect(line?.level).toBe("info");
    expect(line?.data).toMatchObject({
      von: "system",
      bereiche: ["projects", "tasks", "events", "global"],
      eintraege: { projects: 1, tasks: 1, plans: 1, patches: 1, eventLines: 3, users: 0 },
    });
    expect((line?.data as { gepackteBytes: number }).gepackteBytes).toBe(r.buf.length);
    const logged = JSON.stringify(lines);
    for (const content of ["Beschreibung der Aufgabe", "Zeile 1", "Etwas bauen"]) expect(logged).not.toContain(content);
  });
});

describe("Lesezugriffe", () => {
  it("exportState verändert nichts: wiederholte Aufrufe liefern dasselbe, die Dateien bleiben unberührt", async () => {
    const { h, projectId } = await seed();
    const before = (n: string) => (existsSync(join(h.dataDir, n)) ? readFileSync(join(h.dataDir, n), "utf8") : "");
    const a = await post(h, { projects: [{ id: projectId, tasks: true }] });
    const files = ["intake.json", "ci.json", "reviews.json"].map(before);
    const b = await post(h, { projects: [{ id: projectId, tasks: true }] });
    expect(JSON.parse(unpack(a)).projects).toEqual(JSON.parse(unpack(b)).projects);
    expect(["intake.json", "ci.json", "reviews.json"].map(before)).toEqual(files);
  });
});

describe("Kosten je Lauf (state.runUsage)", () => {
  it("erscheint im Export je Lauf, nur für Aufgaben des Projekts; ohne Einträge fehlt das Feld", async () => {
    const { h, projectId, taskId, buildRunId } = await seed();
    expect(fileOf(await post(h, { projects: [{ id: projectId, tasks: true }] })).projects[0]?.tasks?.[0]?.state.runUsage).toBeUndefined();
    const other = await h.project({ name: "Anderes", repoUrl: "https://example.test/anders.git" });
    const otherTask = await h.task(other.id, { title: "Fremde Aufgabe" });
    await h.quine.runUsage.record(buildRunId, { taskId, projectId, stage: "ci-fix" }, [{ type: "usage", tokens: 100, costUsd: 0.5 }]);
    await h.quine.runUsage.record("fremder-lauf", { taskId: otherTask.id, projectId: other.id, stage: "plan" }, [{ type: "usage", tokens: 7 }]);
    const r = await post(h, { projects: [{ id: projectId, tasks: true }] });
    const entry = fileOf(r).projects[0]?.tasks?.[0];
    expect(entry?.state.runUsage).toEqual({ [buildRunId]: expect.objectContaining({ taskId, stage: "ci-fix", tokens: 100, costUsd: 0.5 }) });
    expect(unpack(r)).not.toContain("fremder-lauf");
  });
});

describe("Zustand des Review-Agents (state.reviewAgent)", () => {
  it("erscheint im Export mit Merkern und Ergebnissen je Lauf; nur für Aufgaben des Projekts; die Datei bleibt unberührt", async () => {
    const { h, projectId, taskId, buildRunId } = await seed();
    const other = await h.project({ name: "Anderes", repoUrl: "https://example.test/anders.git" });
    const otherTask = await h.task(other.id, { title: "Fremde Aufgabe" });
    const agent = h.quine.reviewAgent as unknown as { mutate(fn: (s: { tasks: Record<string, unknown>; results: Record<string, unknown> }) => void): Promise<void> };
    await agent.mutate((s) => {
      s.tasks[taskId] = { pending: "c".repeat(40), reviewed: ["b".repeat(40)], gated: ["b".repeat(40)], gateRequests: 1 };
      s.results[buildRunId] = { taskId, commit: "b".repeat(40), at: "2026-12-08T09:30:00.000Z", findings: [{ severity: "important", file: "a.ts", line: 3, reason: "Grund" }] };
      s.tasks[otherTask.id] = { reviewed: ["d".repeat(40)], gated: [], gateRequests: 0 };
    });
    const r = await post(h, { projects: [{ id: projectId, tasks: true }] });
    const entry = fileOf(r).projects[0]?.tasks?.[0];
    expect(entry?.state.reviewAgent).toEqual({
      pending: "c".repeat(40),
      reviewed: ["b".repeat(40)],
      gated: ["b".repeat(40)],
      gateRequests: 1,
      fixRounds: 0,
      fixed: [],
      addressed: [],
      retried: [],
      planChecks: {},
      deltas: {},
      results: { [buildRunId]: { taskId, commit: "b".repeat(40), at: "2026-12-08T09:30:00.000Z", findings: [{ severity: "important", file: "a.ts", line: 3, reason: "Grund" }] } },
    });
    expect(unpack(r)).not.toContain("d".repeat(40));
    expect(existsSync(join(h.dataDir, "review-agent.json"))).toBe(true);
  });

  it("ohne Zustand fehlt das Feld", async () => {
    const { h, projectId } = await seed();
    const entry = fileOf(await post(h, { projects: [{ id: projectId, tasks: true }] })).projects[0]?.tasks?.[0];
    expect(entry?.state.reviewAgent).toBeUndefined();
  });
});
