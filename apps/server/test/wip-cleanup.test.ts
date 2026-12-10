import { describe, expect, it, vi } from "vitest";
import type { Logger, ScmProvider, Task } from "@quine/plugin-sdk";
import { WipCleanup } from "../src/wip-cleanup.js";
import type { ScmRegistry } from "../src/pull-requests.js";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const NOW = new Date("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const ago = (days: number, extraMs = 0): string => new Date(NOW.getTime() - days * DAY - extraMs).toISOString();

interface Fake {
  scm: Partial<ScmProvider>;
  branches: { name: string; committedAt?: string }[];
  /** Branches, die nur in einem anderen Repo liegen (nach Name) */
  elsewhere: Set<string>;
  deleted: string[];
  failDelete: Set<string>;
  failList: boolean;
}

function fake(withMethods = true): Fake {
  const f: Fake = { scm: {}, branches: [], elsewhere: new Set(), deleted: [], failDelete: new Set(), failList: false };
  if (withMethods) {
    f.scm = {
      async listBranches(repo, prefix) {
        if (f.failList) throw new Error("Netz weg");
        return f.branches.filter((b) => b.name.startsWith(prefix) && f.elsewhere.has(b.name) === repo.includes("/other"));
      },
      async deleteBranch(_repo, branch) {
        if (f.failDelete.has(branch)) throw new Error("geschützt");
        f.deleted.push(branch);
        f.branches = f.branches.filter((b) => b.name !== branch);
      },
    };
  }
  return f;
}

function logger() {
  const warns: { msg: string; data?: unknown }[] = [];
  const infos: { msg: string; data?: unknown }[] = [];
  const log: Logger = { debug() {}, info: (msg, data) => void infos.push({ msg, data }), warn: (msg, data) => void warns.push({ msg, data }), error() {} };
  return { log, warns, infos };
}

async function env(f: Fake, now: () => Date = () => NOW) {
  const h = await setup();
  const l = logger();
  const errors: unknown[] = [];
  const registry = { get: () => ({ name: "@quine/plugin-scm-fake", scm: f.scm as ScmProvider, network: [], defaultBase: "main" }) } as unknown as Pick<ScmRegistry, "get">;
  const cleanup = new WipCleanup({ uow: h.quine.uow, settings: h.quine.settings, scm: registry, now, log: l.log, reportError: (e) => errors.push(e) });
  return { h, cleanup, errors, ...l };
}

/** Aufgabe im Zustand `status`, der seit `days` Tagen besteht, mit Sicherungs-Branch. */
async function aged(h: Harness, f: Fake, projectId: string, status: Task["status"], days: number, committedAt?: string): Promise<Task> {
  const t = await h.task(projectId);
  const updated = await h.quine.storage.tasks.update(t.id, { status, updatedAt: ago(days) });
  f.branches.push({ name: `quine-wip/${t.id}`, ...(committedAt ? { committedAt } : {}) });
  return updated;
}
const wip = (t: { id: string }) => `quine-wip/${t.id}`;

describe("WipCleanup: Fristen nach Zustand", () => {
  it.each(["done", "cancelled", "rejected"] as const)("%s: bei 6 Tagen bleibt der Branch, bei 7 Tagen wird er gelöscht", async (status) => {
    const f = fake();
    const { h, cleanup, infos } = await env(f);
    const p = await h.project();
    const young = await aged(h, f, p.id, status, 6);
    const old = await aged(h, f, p.id, status, 7);
    await cleanup.run();
    expect(f.deleted).toEqual([wip(old)]);
    expect(f.deleted).not.toContain(wip(young));
    expect(infos.some((i) => JSON.stringify(i.data).includes(wip(old)) && JSON.stringify(i.data).includes(old.id))).toBe(true); // Log: Branch, Aufgabe, Grund
    expect(JSON.stringify(infos[0]?.data)).toContain("reason");
  });

  it("failed: bleibt bei 7 und 29 Tagen, wird bei 30 gelöscht", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    const p = await h.project();
    await aged(h, f, p.id, "failed", 7);
    await aged(h, f, p.id, "failed", 29);
    const old = await aged(h, f, p.id, "failed", 30);
    await cleanup.run();
    expect(f.deleted).toEqual([wip(old)]);
  });

  it("Neustart (Statuswechsel) setzt die Frist zurück", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    const p = await h.project();
    const t = await aged(h, f, p.id, "failed", 40);
    await h.quine.storage.tasks.update(t.id, { status: "queued", updatedAt: NOW.toISOString() }); // wie `workflow.store`
    await cleanup.run();
    expect(f.deleted).toEqual([]);
    await h.quine.storage.tasks.update(t.id, { status: "failed", updatedAt: ago(1) });
    await cleanup.run();
    expect(f.deleted).toEqual([]); // erst 1 Tag in `failed`
  });

  it.each(["queued", "running", "planning", "awaiting-approval", "approved", "in-review"] as const)("Zustand %s: nie", async (status) => {
    const f = fake();
    const { h, cleanup } = await env(f);
    const p = await h.project();
    await aged(h, f, p.id, status, 400, ago(400));
    await cleanup.run();
    expect(f.deleted).toEqual([]);
  });

  it.each(["queued", "running", "limit-paused"] as const)("Lauf %s verhindert das Löschen", async (status) => {
    const f = fake();
    const { h, cleanup } = await env(f);
    const p = await h.project();
    const t = await aged(h, f, p.id, "done", 30);
    await h.quine.storage.runs.insert({ id: `run-${status}`, taskId: t.id, phase: "build", agent: "x", status });
    await cleanup.run();
    expect(f.deleted).toEqual([]);
    await h.quine.storage.runs.update(`run-${status}`, { status: "succeeded" });
    await cleanup.run();
    expect(f.deleted).toEqual([wip(t)]);
  });
});

describe("WipCleanup: verwaiste Branches", () => {
  it("alter Commit: gelöscht; jünger oder ohne Datum: bleibt", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    await h.project();
    f.branches.push({ name: "quine-wip/alt", committedAt: ago(7) }, { name: "quine-wip/jung", committedAt: ago(6) }, { name: "quine-wip/ohne" }, { name: "quine-wip/kaputt", committedAt: "gestern" });
    await cleanup.run();
    expect(f.deleted).toEqual(["quine-wip/alt"]);
  });

  it("ein Branch einer Aufgabe eines anderen Projekts mit gleichem Repo gilt nicht als verwaist", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    const t = await h.task(b.id);
    await h.quine.storage.tasks.update(t.id, { status: "running" });
    f.branches.push({ name: wip(t), committedAt: ago(100) });
    void a;
    await cleanup.run();
    expect(f.deleted).toEqual([]);
  });

  it("Aufgabe eines Projekts mit anderem Repo ordnet keinen Branch zu: Branch bleibt nicht verwechselt", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    await h.project({ name: "A" });
    const other = await h.project({ name: "B", repoUrl: "https://example.test/other.git" });
    const t = await h.task(other.id);
    await h.quine.storage.tasks.update(t.id, { status: "done", updatedAt: ago(100) });
    // Die Aufgabe gehört zum anderen Repo; im Repo von A zählt der Branch als verwaist, nur sein Commit-Datum entscheidet.
    f.branches.push({ name: wip(t), committedAt: ago(1) }); // liegt im Repo von A (der Fake liefert ihn dort)
    await cleanup.run();
    expect(f.deleted).toEqual([]);
  });
});

describe("WipCleanup: Einstellungen", () => {
  it("snapshot.cleanup = aus (global) löscht nichts", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    const p = await h.project();
    await aged(h, f, p.id, "done", 100);
    f.branches.push({ name: "quine-wip/waise", committedAt: ago(100) });
    expect((await h.api("PATCH", "/api/settings", { "snapshot.cleanup": false })).status).toBe(200);
    await cleanup.run();
    expect(f.deleted).toEqual([]);
  });

  it("snapshot.cleanup = aus je Projekt: nur dessen Aufgaben bleiben", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    const ta = await aged(h, f, a.id, "done", 100);
    const tb = await aged(h, f, b.id, "done", 100);
    expect((await h.api("PATCH", `/api/projects/${b.id}/settings`, { "snapshot.cleanup": false })).status).toBe(200);
    await cleanup.run();
    expect(f.deleted).toEqual([wip(ta)]);
    expect(f.deleted).not.toContain(wip(tb));
  });

  it("Fristen des Projekts gehen vor den globalen", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    expect((await h.api("PATCH", "/api/settings", { "snapshot.retentionDays": 3 })).status).toBe(200);
    expect((await h.api("PATCH", `/api/projects/${b.id}/settings`, { "snapshot.retentionDays": 10, "snapshot.retentionDaysFailed": 2 })).status).toBe(200);
    const ta = await aged(h, f, a.id, "done", 4); // global 3: weg
    await aged(h, f, b.id, "done", 4); // Projekt 10: bleibt
    const tf = await aged(h, f, b.id, "failed", 2); // Projekt 2: weg
    await cleanup.run();
    expect(f.deleted.sort()).toEqual([wip(ta), wip(tf)].sort());
  });
});

describe("WipCleanup: Namen, fehlende Methoden, Fehler", () => {
  it("ungültige Namen und fremde Branches werden nie gelöscht", async () => {
    const f = fake();
    const { h, cleanup } = await env(f);
    await h.project();
    for (const name of ["main", "quine/abc", "quine-wip/../x", "quine-wip/", "quine-wip/a/b", "quine-wip/-a", `quine-wip/${"a".repeat(101)}`, "quine-wip/a b"]) f.branches.push({ name, committedAt: ago(500) });
    await cleanup.run();
    expect(f.deleted).toEqual([]);
  });

  it("Plugin ohne deleteBranch/listBranches: Warnung einmal, kein Fehler", async () => {
    const f = fake(false);
    const { h, cleanup, warns, errors } = await env(f);
    await h.project();
    await cleanup.run();
    await cleanup.run();
    expect(warns).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("Fehler beim Löschen: Warnung einmal je Branch und Tag, Aufgabe unverändert, die übrigen Branches kommen dran", async () => {
    const f = fake();
    let now = NOW;
    const { h, cleanup, warns, errors } = await env(f, () => now);
    const p = await h.project();
    const bad = await aged(h, f, p.id, "done", 10);
    const good = await aged(h, f, p.id, "done", 10);
    f.failDelete.add(wip(bad));
    const before = await h.quine.storage.tasks.get(bad.id);
    await cleanup.run();
    await cleanup.run();
    expect(f.deleted).toEqual([wip(good)]);
    expect(warns).toHaveLength(1);
    expect(JSON.stringify(warns[0]?.data)).toContain(wip(bad));
    expect(errors).toEqual([]);
    expect(await h.quine.storage.tasks.get(bad.id)).toEqual(before);
    now = new Date(NOW.getTime() + DAY); // nächster Tag: wieder eine Warnung
    await cleanup.run();
    expect(warns).toHaveLength(2);
  });

  it("Fehler beim Auflisten: Warnung einmal je Tag, kein Fehler, kein Löschen", async () => {
    const f = fake();
    f.failList = true;
    const { h, cleanup, warns, errors } = await env(f);
    await h.project();
    await cleanup.run();
    await cleanup.run();
    expect(warns).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(f.deleted).toEqual([]);
  });
});
