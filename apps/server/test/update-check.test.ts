import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_COMMANDS,
  UpdateCheck,
  type BaseComparisonLike,
} from "../src/update-check.js";
import { asSession, authFakeState, loginAs, scmState, setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const DEPLOYED = "a".repeat(40);
const MAIN = "b".repeat(40);
const REPO = "https://github.com/acme/quine";

const comparison = (over: Partial<BaseComparisonLike> = {}): BaseComparisonLike => ({
  status: "ahead",
  aheadBy: 2,
  baseSha: MAIN,
  commits: [],
  pulls: [
    { number: 12, title: "web: Neu", url: "https://github.com/acme/quine/pull/12", body: "## Deploy\n- Worker neu starten" },
    { number: 11, title: "server: Alt", url: "https://github.com/acme/quine/pull/11", body: "## Deploy\n- Neue Umgebungsvariable QUINE_X\n- Sonst" },
  ],
  ...over,
});

function make(opts: { result?: () => Promise<BaseComparisonLike>; repoUrl?: string | undefined; sha?: string | undefined; noMethod?: boolean; noPlugin?: boolean } = {}) {
  let ms = Date.parse("2026-12-11T10:00:00Z");
  const calls: unknown[][] = [];
  const warnings: string[] = [];
  const log: Logger = { debug() {}, info() {}, error() {}, warn: (m) => void warnings.push(m) };
  const scm = {
    ...(opts.noMethod ? {} : { compareToBase: async (...args: unknown[]) => (calls.push(args), (opts.result ?? (async () => comparison()))()) }),
  };
  const check = new UpdateCheck({
    scm: () => (opts.noPlugin ? undefined : ({ scm: scm as never, defaultBase: "main" })),
    repo: { repoUrl: "repoUrl" in opts ? opts.repoUrl : REPO, scmName: "@quine/plugin-scm-github" },
    deployedSha: "sha" in opts ? opts.sha : DEPLOYED,
    now: () => new Date(ms),
    log,
  });
  return { check, calls, warnings, advance: (by: number) => void (ms += by) };
}

describe("UpdateCheck: Zustände", () => {
  it("hinter main: Zahl, PRs (neueste zuerst), Hinweise nach Art sortiert, feste Befehle", async () => {
    const { check, calls } = make();
    const r = await check.check();
    expect(calls).toEqual([[REPO, DEPLOYED, "main"]]);
    expect(r.state).toBe("behind");
    expect(r.behind).toBe(2);
    expect(r.deployedSha).toBe(DEPLOYED);
    expect(r.mainSha).toBe(MAIN);
    expect(r.checkedAt).toBe("2026-12-11T10:00:00.000Z");
    expect(r.changes.map((c) => c.number)).toEqual([12, 11]);
    expect(r.notes).toEqual([
      { kind: "env", text: "Neue Umgebungsvariable QUINE_X", number: 11 },
      { kind: "restart-worker", text: "Worker neu starten", number: 12 },
      { kind: "other", text: "Sonst", number: 11 },
    ]);
    expect(r.commands).toEqual(UPDATE_COMMANDS);
    expect(r.error).toBeUndefined();
  });

  it("identisch oder deployter Stand vor main: aktuell, nichts zu tun", async () => {
    for (const status of ["identical", "behind"] as const) {
      const r = await make({ result: async () => comparison({ status, aheadBy: 0, pulls: [] }) }).check.check();
      expect(r).toMatchObject({ state: "current", behind: 0, changes: [], notes: [] });
    }
  });

  it("divergent", async () => {
    const r = await make({ result: async () => comparison({ status: "diverged", aheadBy: 5 }) }).check.check();
    expect(r).toMatchObject({ state: "diverged", behind: 5 });
  });

  it("ohne Build-Commit: unbekannt, kein Abruf", async () => {
    const { check, calls } = make({ sha: undefined });
    expect(await check.check()).toMatchObject({ state: "unknown", reason: "no-build-sha", behind: 0 });
    expect(calls).toEqual([]);
  });

  it("nicht konfiguriert: kein Banner, kein Fehler, kein Abruf", async () => {
    const { check, calls } = make({ repoUrl: undefined });
    const r = await check.check();
    expect(r).toMatchObject({ state: "not-configured", changes: [] });
    expect(r.error).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("SCM-Plugin ohne Zusatzmethode oder nicht geladen: unbekannt (nicht prüfbar), kein Fehler", async () => {
    for (const opts of [{ noMethod: true }, { noPlugin: true }]) {
      const r = await make(opts).check.check();
      expect(r).toMatchObject({ state: "unknown", reason: "unsupported" });
      expect(r.error).toBeUndefined();
    }
  });

  it("verwirft Links, die kein https sind", async () => {
    const r = await make({ result: async () => comparison({ pulls: [{ number: 1, title: "x", url: "javascript:alert(1)", body: "" }] }) }).check.check();
    expect(r.changes[0]?.url).toBe("");
  });
});

describe("UpdateCheck: Zwischenspeicher und Fehler", () => {
  it("höchstens ein Abruf je 15 min, danach wieder", async () => {
    const { check, calls, advance } = make();
    await check.check();
    advance(UPDATE_CHECK_INTERVAL_MS - 1);
    await check.check();
    expect(calls).toHaveLength(1);
    advance(1);
    await check.check();
    expect(calls).toHaveLength(2);
  });

  it("gleichzeitige Aufrufe teilen eine Anfrage", async () => {
    let release: (v: BaseComparisonLike) => void = () => undefined;
    const { check, calls } = make({ result: () => new Promise((r) => (release = r)) });
    const all = [check.check(), check.check(), check.check()];
    release(comparison());
    const results = await Promise.all(all);
    expect(calls).toHaveLength(1);
    expect(results[1]).toBe(results[0]);
  });

  it("Fehler ohne früheren Stand: unbekannt mit Fehlertext; Wartezeit gilt auch jetzt", async () => {
    const { check, calls, warnings, advance } = make({ result: async () => Promise.reject(new Error("GitHub: HTTP 403\nzweite Zeile")) });
    const r = await check.check();
    expect(r).toMatchObject({ state: "unknown", reason: "error", error: "GitHub: HTTP 403" });
    await check.check();
    expect(calls).toHaveLength(1);
    advance(UPDATE_CHECK_INTERVAL_MS);
    await check.check();
    expect(calls).toHaveLength(2);
    expect(warnings).toHaveLength(1); // nur der erste Fehler warnt
  });

  it("Fehler nach gutem Stand: letzter Stand bleibt, Fehlertext kommt dazu; danach wieder gut", async () => {
    let fail = false;
    const { check, advance } = make({ result: async () => (fail ? Promise.reject(new Error("Netz weg")) : comparison()) });
    expect((await check.check()).state).toBe("behind");
    fail = true;
    advance(UPDATE_CHECK_INTERVAL_MS);
    const bad = await check.check();
    expect(bad).toMatchObject({ state: "behind", behind: 2, error: "Netz weg" });
    fail = false;
    advance(UPDATE_CHECK_INTERVAL_MS);
    expect((await check.check()).error).toBeUndefined();
  });
});

const REPORT = (over: Record<string, unknown> = {}) => ({
  workerId: "w1",
  effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 1000, source: "default" } },
  ...over,
});
interface VersionReply {
  server: { sha: string | null };
  workers: { workerId: string; sha: string | null; matchesServer: boolean | null }[];
  update: { state: string; behind: number; changes: { number: number }[]; reason?: string };
}

describe("GET /api/system/version", () => {
  const env = { QUINE_BUILD_SHA: DEPLOYED, QUINE_REPO_URL: REPO, QUINE_REPO_SCM: "fake" };

  it("Server- und Worker-Stand, Abweichung markiert; ältere Worker unbekannt, nicht abweichend", async () => {
    const h = await setup({ env, scmWithBaseCompare: true });
    scmState().baseCompare = { result: comparison() };
    await h.worker("/settings", REPORT({ workerId: "gleich", buildSha: DEPLOYED.slice(0, 10) }));
    await h.worker("/settings", REPORT({ workerId: "anders", buildSha: "c".repeat(40) }));
    await h.worker("/settings", REPORT({ workerId: "alt" }));
    const r = await h.api<VersionReply>("GET", "/api/system/version");
    expect(r.status).toBe(200);
    expect(r.json.server.sha).toBe(DEPLOYED);
    const byId = Object.fromEntries(r.json.workers.map((w) => [w.workerId, w]));
    expect(byId["gleich"]?.matchesServer).toBe(true);
    expect(byId["anders"]).toMatchObject({ sha: "c".repeat(40), matchesServer: false });
    expect(byId["alt"]).toMatchObject({ sha: null, matchesServer: null });
    expect(r.json.update).toMatchObject({ state: "behind", behind: 2 });
    expect(r.json.update.changes.map((c) => c.number)).toEqual([12, 11]);
  });

  it("wiederholte Aufrufe fragen das SCM nur einmal", async () => {
    const h = await setup({ env, scmWithBaseCompare: true });
    scmState().baseCompare = { result: comparison() };
    await h.api("GET", "/api/system/version");
    await h.api("GET", "/api/system/version");
    expect(scmState().calls.filter((c) => c.method === "compareToBase")).toHaveLength(1);
  });

  it("ohne QUINE_REPO_URL: nicht konfiguriert, ohne Fehler und ohne Abruf", async () => {
    const h = await setup({ env: { QUINE_BUILD_SHA: DEPLOYED, QUINE_REPO_SCM: "fake" }, scmWithBaseCompare: true });
    const r = await h.api<VersionReply>("GET", "/api/system/version");
    expect(r.json.update.state).toBe("not-configured");
    expect(scmState().calls.filter((c) => c.method === "compareToBase")).toEqual([]);
  });

  it("Fake-SCM ohne Zusatzmethode: nicht prüfbar; SCM-Fehler als Text im Ergebnis", async () => {
    const without = await setup({ env });
    expect((await without.api<VersionReply>("GET", "/api/system/version")).json.update).toMatchObject({ state: "unknown", reason: "unsupported" });
    const failing = await setup({ env, scmWithBaseCompare: true });
    scmState().baseCompare = { error: "HTTP 404" };
    expect((await failing.api<{ update: { error: string; reason: string } }>("GET", "/api/system/version")).json.update).toMatchObject({ reason: "error", error: "HTTP 404" });
  });

  it("nur admin: member und viewer bekommen 403", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob", "carol"] }, env: { ...env, QUINE_BOOTSTRAP_ADMIN: "ada" }, scmWithBaseCompare: true });
    scmState().baseCompare = { result: comparison() };
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" }, carol: { subject: "3", login: "carol" } });
    const admin = (await loginAs(h, "ada")).json;
    const member = (await loginAs(h, "bob")).json;
    const viewer = (await loginAs(h, "carol")).json;
    await h.quine.storage.auth?.users.update(member.user.id, { role: "member" });
    expect((await asSession(h, admin.sessionToken)("GET", "/api/system/version")).status).toBe(200);
    expect((await asSession(h, member.sessionToken)("GET", "/api/system/version")).status).toBe(403);
    expect((await asSession(h, viewer.sessionToken)("GET", "/api/system/version")).status).toBe(403);
    expect(scmState().calls.filter((c) => c.method === "compareToBase")).toHaveLength(1);
  });
});
