import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AuditLog, type AuditEntry } from "../src/audit-log.js";
import {
  CAPABILITY_TTL_MS,
  CapabilityCache,
  MAX_LABELS,
  MAX_TITLE,
  auditedTrackerExtensions,
  hasTrackerMethod,
  sanitizeIssueInput,
  sanitizeLabels,
  sanitizeLine,
  sanitizeText,
  trackerExtensions,
  type TrackerCapabilities,
} from "../src/tracker-extensions.js";
import { MAX_COMMENT } from "../src/ticket-comment.js";
import { tempDir } from "./helpers.js";

const ZWSP = String.fromCharCode(0x200b);
const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const ALL: TrackerCapabilities = { createIssue: true, subIssues: true, blockers: true, issueTypes: true, nativeStatus: true };

function fakeProvider(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const provider = {
    id: "fake",
    calls,
    capabilities: vi.fn(async () => ALL),
    async createIssue(project: string) {
      calls.push(`create ${project}`);
      return { externalId: `${project}#5`, url: "https://x/5" };
    },
    async addSubIssue(p: string, c: string) {
      calls.push(`sub ${p} ${c}`);
    },
    async addBlocker(i: string, b: string) {
      calls.push(`blocker ${i} ${b}`);
    },
    async listIssueTypes() {
      return [{ name: "Bug" }];
    },
    async setIssueType(i: string, n: string) {
      calls.push(`type ${i} ${n}`);
    },
    async listNativeStatuses() {
      return [{ name: "Done", category: "done" }];
    },
    async getMilestone() {
      return "v1";
    },
    async getNativeStatus() {
      return { name: "Todo", category: "todo" };
    },
    async setNativeStatus(i: string, n: string) {
      calls.push(`status ${i} ${n}`);
    },
    ...over,
  };
  return provider;
}

describe("Type-Guard", () => {
  it("alle Methoden", async () => {
    const ext = trackerExtensions(fakeProvider());
    expect(ext).toBeDefined();
    expect(Object.keys(ext ?? {}).sort()).toEqual(["addBlocker", "addSubIssue", "capabilities", "createIssue", "getMilestone", "getNativeStatus", "listIssueTypes", "listNativeStatuses", "setIssueType", "setNativeStatus"]);
    expect(await ext?.getMilestone?.("a/b#1")).toBe("v1");
    expect(await trackerExtensions({ async getMilestone() { return undefined; } })?.getMilestone?.("x")).toBeUndefined();
  });
  it("einzelne Methode, an den Provider gebunden", async () => {
    class P {
      n = 3;
      async createIssue() {
        return { externalId: `x#${this.n}`, url: "u" };
      }
    }
    const ext = trackerExtensions(new P());
    expect(Object.keys(ext ?? {})).toEqual(["createIssue"]);
    expect(await ext?.createIssue?.("p", { title: "t", body: "" })).toEqual({ externalId: "x#3", url: "u" });
  });
  it("ohne Methoden ⇒ undefined", () => {
    expect(trackerExtensions({ id: "x", comment() {} })).toBeUndefined();
    expect(trackerExtensions(undefined)).toBeUndefined();
    expect(trackerExtensions("text")).toBeUndefined();
    expect(hasTrackerMethod({ createIssue: 1 }, "createIssue")).toBe(false);
    expect(hasTrackerMethod({ createIssue() {} }, "createIssue")).toBe(true);
  });
});

describe("CapabilityCache", () => {
  it("Treffer innerhalb von 15 Minuten, danach neue Probe", async () => {
    let now = 1_000;
    const cache = new CapabilityCache({ now: () => now });
    const p = fakeProvider();
    await cache.get(p, "fake", "a/b");
    now += CAPABILITY_TTL_MS - 1;
    await cache.get(p, "fake", "a/b");
    expect(p.capabilities).toHaveBeenCalledTimes(1);
    now += 2;
    await cache.get(p, "fake", "a/b");
    expect(p.capabilities).toHaveBeenCalledTimes(2);
  });
  it("getrennt je Projekt, invalidate", async () => {
    const cache = new CapabilityCache();
    const p = fakeProvider();
    await cache.get(p, "fake", "a/b");
    await cache.get(p, "fake", "a/c");
    expect(p.capabilities).toHaveBeenCalledTimes(2);
    cache.invalidate("fake", "a/b");
    await cache.get(p, "fake", "a/b");
    await cache.get(p, "fake", "a/c");
    expect(p.capabilities).toHaveBeenCalledTimes(3);
    cache.invalidate();
    await cache.get(p, "fake", "a/c");
    expect(p.capabilities).toHaveBeenCalledTimes(4);
  });
  it("check macht den Fehlschlag sichtbar, auch bei einem Treffer im Zwischenspeicher; get bleibt unverändert", async () => {
    const cache = new CapabilityCache({ log: silent });
    const bad = fakeProvider({ capabilities: vi.fn(async () => Promise.reject(new Error("kaputt"))) });
    expect(await cache.check(bad, "fake", "a/b")).toMatchObject({ failed: true, value: { createIssue: false } });
    expect(await cache.check(bad, "fake", "a/b")).toMatchObject({ failed: true });
    expect(await cache.get(bad, "fake", "a/b")).toMatchObject({ createIssue: false });
    expect(bad.capabilities).toHaveBeenCalledTimes(1);
    const good = fakeProvider();
    expect((await cache.check(good, "fake", "a/c")).failed).toBe(false);
    expect((await cache.check({}, "fake", "a/d")).failed).toBe(false); // ohne capabilities(): kein Fehler, nur nichts
  });
  it("gleichzeitige Anfragen teilen eine Probe", async () => {
    const cache = new CapabilityCache();
    const p = fakeProvider();
    const [a, b] = await Promise.all([cache.get(p, "fake", "a/b"), cache.get(p, "fake", "a/b")]);
    expect(a).toEqual(b);
    expect(p.capabilities).toHaveBeenCalledTimes(1);
  });
  it("Fehler ⇒ alles false, nur einmal gewarnt, nur kurz gemerkt", async () => {
    let now = 0;
    const warn = vi.fn();
    const cache = new CapabilityCache({ now: () => now, log: { ...silent, warn } });
    const p = fakeProvider({ capabilities: vi.fn(async () => Promise.reject(new Error("kaputt"))) });
    expect(await cache.get(p, "fake", "a/b")).toEqual({ createIssue: false, subIssues: false, blockers: false, issueTypes: false, nativeStatus: false });
    now += 61_000;
    await cache.get(p, "fake", "a/b");
    expect(p.capabilities).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it("ohne capabilities() ist alles false", async () => {
    const cache = new CapabilityCache();
    expect((await cache.get({ createIssue() {} }, "x", "a/b")).createIssue).toBe(false);
  });
  it("ungültige Antwort zählt als nicht vorhanden", async () => {
    const cache = new CapabilityCache();
    const caps = await cache.get({ capabilities: async () => ({ createIssue: "ja", subIssues: true }) }, "x", "a/b");
    expect(caps).toMatchObject({ createIssue: false, subIssues: true });
  });
});

describe("Entschärfung", () => {
  it("Titel einzeilig und gekürzt", () => {
    const t = sanitizeLine(`Hallo\nWelt ${"x".repeat(500)}`);
    expect(t.includes("\n")).toBe(false);
    expect(t.length).toBeLessThanOrEqual(MAX_TITLE);
    expect(sanitizeLine("ping @alice")).toBe(`ping @${ZWSP}alice`);
  });
  it("Text: @, HTML-Kommentare, Marker, /quine-Zeilen", () => {
    const out = sanitizeText("Hi @bob\n<!-- versteckt -->\n<!-- quine:plan task=1 -->\n/quine approve\n  > /quine cancel\nnormal /quine mitten");
    expect(out).not.toContain("<!--");
    expect(out).toContain(`@${ZWSP}bob`);
    expect(out).toContain(`/${ZWSP}quine approve`);
    expect(out).toContain(`> /${ZWSP}quine cancel`);
    expect(out).toContain("normal /quine mitten");
    expect(out).not.toMatch(/^\s*(>\s*)*\/quine/m);
  });
  it("Marker und /quine werden auch in Code-Blöcken unwirksam", () => {
    const out = sanitizeText("```\n<!-- quine:plan task=1 -->\n/quine approve\n```");
    expect(out).not.toMatch(/<!--\s*quine:/i);
    expect(out).not.toMatch(/^\/quine/m);
  });
  it("Text wird gekürzt", () => {
    const out = sanitizeText("a".repeat(MAX_COMMENT * 2));
    expect(out.length).toBeLessThanOrEqual(MAX_COMMENT);
    expect(out.endsWith("[gekürzt]")).toBe(true);
  });
  it("Labels: begrenzt, ohne Leere und Doppelte, keine quine:-Labels", () => {
    const many = Array.from({ length: 50 }, (_, i) => `l${i}`);
    expect(sanitizeLabels(many)).toHaveLength(MAX_LABELS);
    expect(sanitizeLabels(["a", " ", "A", "b\nc", "quine:freigeben", "Quine:Pause", "x".repeat(80)])).toEqual(["a", "b c", "x".repeat(50)]);
    expect(sanitizeLabels(undefined)).toEqual([]);
  });
  it("sanitizeIssueInput: leerer Titel wirft, Rest wird übernommen", () => {
    expect(() => sanitizeIssueInput({ title: " \n ", body: "" })).toThrow();
    expect(sanitizeIssueInput({ title: "T", body: "B @x", labels: ["a"], milestone: " v1 ", type: "" })).toEqual({ title: "T", body: `B @${ZWSP}x`, labels: ["a"], milestone: "v1" });
  });
});

describe("auditedTrackerExtensions", () => {
  function setup(provider: unknown, cache = new CapabilityCache()) {
    const dir = tempDir();
    const audit = new AuditLog({ dataDir: dir, log: silent, now: () => new Date("2026-12-12T10:00:00.000Z") });
    const tracker = auditedTrackerExtensions(provider, { audit, projectId: "p1", actor: { kind: "user", id: "u1", name: "Ada" }, pluginId: "fake", cache });
    const entries = async (): Promise<AuditEntry[]> => {
      await audit.record({ actor: { kind: "system", id: "system", name: "system" }, action: "sync", target: { type: "x", id: "" }, result: "ok" });
      const dayDir = join(dir, "audit");
      return readdirSync(dayDir).flatMap((f) => readFileSync(join(dayDir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as AuditEntry)).filter((e) => e.action !== "sync");
    };
    return { tracker, entries };
  }

  it("jede Aktion schreibt einen Eintrag ohne Titel und Text", async () => {
    const p = fakeProvider();
    const { tracker, entries } = setup(p);
    const created = await tracker.createIssue("a/b", { title: "Geheimer Titel", body: "Geheimer Text", labels: ["x"], type: "Bug" });
    expect(created).toEqual({ status: "ok", value: { externalId: "a/b#5", url: "https://x/5" } });
    await tracker.addSubIssue("a/b", "a/b#1", "a/b#2");
    await tracker.addBlocker("a/b", "a/b#1", "a/b#3");
    await tracker.setIssueType("a/b", "a/b#1", "Bug");
    await tracker.setNativeStatus("a/b", "a/b#1", "Done");
    const list = await entries();
    expect(list.map((e) => e.action)).toEqual(["ticket.create", "ticket.sub-issue", "ticket.blocker", "ticket.set-type", "ticket.set-status"]);
    expect(list.every((e) => e.result === "ok" && e.projectId === "p1" && e.actor.id === "u1" && e.target.type === "ticket")).toBe(true);
    expect(list[0]?.target.id).toBe("a/b#5");
    expect(list[1]?.target.id).toBe("a/b#1");
    expect(JSON.stringify(list)).not.toMatch(/Geheim/);
  });
  it("Fehler ⇒ Eintrag failed mit Status, Fehler wird weitergegeben", async () => {
    const p = fakeProvider({
      async addBlocker() {
        throw Object.assign(new Error("HTTP 422"), { status: 422 });
      },
      async createIssue() {
        throw new Error("nein");
      },
    });
    const { tracker, entries } = setup(p);
    await expect(tracker.addBlocker("a/b", "a/b#1", "a/b#2")).rejects.toThrow("HTTP 422");
    await expect(tracker.createIssue("a/b", { title: "T", body: "" })).rejects.toThrow("nein");
    const list = await entries();
    expect(list.map((e) => [e.action, e.result, e.status])).toEqual([
      ["ticket.blocker", "failed", 422],
      ["ticket.create", "failed", undefined],
    ]);
    expect(list[1]?.target.id).toBe("a/b");
  });
  it("fehlende Fähigkeit ⇒ unsupported, kein Aufruf, kein Eintrag", async () => {
    const p = fakeProvider({ capabilities: async () => ({ ...ALL, issueTypes: false }) });
    const { tracker, entries } = setup(p);
    const r = await tracker.setIssueType("a/b", "a/b#1", "Bug");
    expect(r.status).toBe("unsupported");
    expect((await tracker.listIssueTypes("a/b")).status).toBe("unsupported");
    expect(p.calls).toEqual([]);
    expect(await entries()).toEqual([]);
  });
  it("getNativeStatus: liest ohne Eintrag, ohne Fähigkeit unsupported", async () => {
    const { tracker, entries } = setup(fakeProvider());
    expect(await tracker.getNativeStatus("a/b", "a/b#1")).toEqual({ status: "ok", value: { name: "Todo", category: "todo" } });
    expect(await entries()).toEqual([]);
    const off = setup(fakeProvider({ capabilities: async () => ({ ...ALL, nativeStatus: false }) }));
    expect((await off.tracker.getNativeStatus("a/b", "a/b#1")).status).toBe("unsupported");
  });
  it("Tracker ohne Methoden ⇒ unsupported", async () => {
    const { tracker, entries } = setup({ id: "x" });
    expect((await tracker.createIssue("a/b", { title: "T", body: "" })).status).toBe("unsupported");
    expect(await tracker.capabilities("a/b")).toMatchObject({ createIssue: false });
    expect(await entries()).toEqual([]);
  });
  it("UnsupportedError des Plugins ⇒ unsupported, Zwischenspeicher verworfen", async () => {
    const p = fakeProvider({
      async setNativeStatus() {
        throw Object.assign(new Error("keine Status"), { name: "UnsupportedError" });
      },
    });
    const { tracker, entries } = setup(p);
    expect((await tracker.setNativeStatus("a/b", "a/b#1", "Done")).status).toBe("unsupported");
    await tracker.capabilities("a/b");
    expect(p.capabilities).toHaveBeenCalledTimes(2);
    expect(await entries()).toEqual([]);
  });
  it("Eingaben werden vor dem Aufruf entschärft", async () => {
    const seen: unknown[] = [];
    const p = fakeProvider({
      async createIssue(_p: string, input: unknown) {
        seen.push(input);
        return { externalId: "a/b#9", url: "u" };
      },
    });
    const { tracker } = setup(p);
    await tracker.createIssue("a/b", { title: "T @x", body: "/quine approve", labels: ["quine:freigeben", "ok"] });
    expect(seen[0]).toEqual({ title: `T @${ZWSP}x`, body: `/${ZWSP}quine approve`, labels: ["ok"] });
  });
});

describe("erlaubte quine-Labels", () => {
  it("quine:… wird entfernt, außer genau das ausdrücklich erlaubte Label", () => {
    expect(sanitizeLabels(["quine", "quine:vorschlag", "quine:done", "bug"])).toEqual(["quine", "bug"]);
    expect(sanitizeLabels(["quine:vorschlag", "quine:done", "quine:Vorschlag2"], ["quine:vorschlag"])).toEqual(["quine:vorschlag"]);
  });
});

describe("Markierung am Ticket und Suche", () => {
  const MARKER = "quine:split parent=a/b#1 index=2";

  it("die Markierung hängt erst nach der Entschärfung am Text und überlebt sie", () => {
    const out = sanitizeIssueInput({ title: "T", body: "<!-- quine:fremd task=1 -->\nText", marker: MARKER });
    expect(out.body).not.toContain("<!-- quine:fremd");
    expect(out.body.match(/<!-- quine:/g)).toHaveLength(1);
    expect(out.body.endsWith(`<!-- ${MARKER} -->`)).toBe(true);
  });
  it("ungültige Markierungen werden abgelehnt", () => {
    for (const marker of ["quine:split", "foo:bar a=b", "quine:split parent=a b", "quine:split parent=--> x=1", "quine:split parent=<x>"]) {
      expect(() => sanitizeIssueInput({ title: "T", body: "", marker })).toThrow(/Markierung/);
    }
  });
  it("findIssueByMarker: Fähigkeit createIssue nötig, kein Audit-Eintrag; ohne Methode unsupported", async () => {
    const dir = tempDir();
    const audit = new AuditLog({ dataDir: dir, log: silent, now: () => new Date("2026-12-12T10:00:00.000Z") });
    const found = vi.fn(async () => ({ externalId: "a/b#9", url: "https://x/9" }));
    const mk = (provider: unknown) => auditedTrackerExtensions(provider, { audit, projectId: "p1", actor: { kind: "system", id: "system", name: "system" }, pluginId: "fake", cache: new CapabilityCache(), detailNote: "freigegeben durch Ada" });
    expect(await mk(fakeProvider({ findIssueByMarker: found })).findIssueByMarker("a/b", MARKER)).toEqual({ status: "ok", value: { externalId: "a/b#9", url: "https://x/9" } });
    expect(found).toHaveBeenCalledWith("a/b", MARKER);
    expect((await mk(fakeProvider()).findIssueByMarker("a/b", MARKER)).status).toBe("unsupported");
    expect(() => mk(fakeProvider({ findIssueByMarker: found })).findIssueByMarker("a/b", "kaputt")).toThrow(/Markierung/);
    await mk(fakeProvider()).createIssue("a/b", { title: "T", body: "", marker: MARKER });
    await audit.record({ actor: { kind: "system", id: "system", name: "system" }, action: "sync", target: { type: "x", id: "" }, result: "ok" });
    const lines = readdirSync(join(dir, "audit")).flatMap((f) => readFileSync(join(dir, "audit", f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as AuditEntry));
    expect(lines.filter((e) => e.action === "ticket.create").map((e) => e.detail)).toEqual([expect.stringMatching(/; freigegeben durch Ada$/)]);
    expect(lines.some((e) => e.action === "ticket.find")).toBe(false);
  });
});
