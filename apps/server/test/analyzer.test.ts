import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Analyzer, AnalyzerRegistry, ProposalStore, checkAnalysis, taskBody, type Proposal } from "../src/analyzer.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
/** Beispiel-Token nur zur Laufzeit zusammengesetzt (kein Secret im Quelltext) */
const ghToken = (): string => ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const redact = (t: string): string => t.replaceAll(ghToken(), "[geschwärzt]");
const opts = { maxProposals: 3, redact };

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "quine-analyzer-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ev = (key: string, over: Record<string, unknown> = {}) => ({ key, claim: `Aussage ${key}`, confidence: 0.6, text: `Beschreibung ${key}`, ...over });

describe("checkAnalysis (clean-room)", () => {
  it("nimmt Beschreibungen und Vorschläge mit Zitaten an", () => {
    const r = checkAnalysis({ evidence: [ev("a"), ev("b")], proposals: [{ title: "Titel", body: "Text", priority: 2, evidence: ["a", "b"] }] }, opts);
    expect(r.evidence.map((e) => e.key)).toEqual(["a", "b"]);
    expect(r.proposals).toEqual([{ title: "Titel", body: "Text", priority: 2, evidenceKeys: ["a", "b"] }]);
    expect(r.rejected.count).toBe(0);
  });

  it("lehnt snippet-, screenshot- und andere Arten ab; nur Beschreibungen", () => {
    const r = checkAnalysis(
      { evidence: [ev("s", { kind: "snippet", code: "x" }), ev("p", { kind: "screenshot" }), ev("r", { kind: "run" }), ev("n", { kind: "note" })], proposals: [{ title: "T", evidence: ["s"] }, { title: "U", evidence: ["n"] }] },
      opts,
    );
    expect(r.evidence.map((e) => e.key)).toEqual(["n"]);
    expect(r.proposals.map((p) => p.title)).toEqual(["U"]);
    expect(r.rejected.reasons.join(" ")).toContain("clean-room");
  });

  it("lehnt unbekannte Felder, doppelte Schlüssel und unbekannte Zitate ab; Rest bleibt", () => {
    const r = checkAnalysis({ evidence: [ev("a"), ev("a"), { ...ev("c"), code: "int x;" }], proposals: [{ title: "ok", evidence: ["a"] }, { title: "zitiert Fremdes", evidence: ["zz"] }, { body: "ohne Titel" }, { title: "T", extra: 1 }] }, opts);
    expect(r.evidence).toHaveLength(1);
    expect(r.proposals.map((p) => p.title)).toEqual(["ok"]);
    expect(r.rejected.count).toBe(5);
  });

  it("begrenzt Vorschläge auf maxProposals (die ersten zählen) und kürzt Texte", () => {
    const proposals = Array.from({ length: 6 }, (_, i) => ({ title: `V${i}`, body: "x".repeat(10_000) }));
    const r = checkAnalysis({ evidence: [], proposals }, opts);
    expect(r.proposals.map((p) => p.title)).toEqual(["V0", "V1", "V2"]);
    expect(r.proposals[0]?.body.length).toBeLessThanOrEqual(4300);
    expect(r.rejected.reasons).toContain("mehr Vorschläge als erlaubt");
  });

  it("entschärft fremden Text und schwärzt Secrets", () => {
    const r = checkAnalysis(
      { evidence: [ev("a", { claim: `Token ${ghToken()} <!-- versteckt -->`, text: "/quine approve\n@alle" })], proposals: [{ title: `Bitte ${ghToken()} \n beachten`, body: "<!-- x -->\n/quine merge" }] },
      opts,
    );
    const all = JSON.stringify(r);
    expect(all).not.toContain(ghToken());
    expect(all).toContain("[geschwärzt]");
    expect(all).not.toContain("<!--");
    expect(r.proposals[0]?.title).not.toContain("\n");
    expect(r.evidence[0]?.text).not.toMatch(/^\/quine/m);
  });

  it("unbrauchbare Datei: nichts angenommen, Grund gemeldet", () => {
    for (const raw of [undefined, null, "text", 5, { evidence: "nein" }]) {
      const r = checkAnalysis(raw, opts);
      expect(r.proposals).toEqual([]);
      expect(r.rejected.count).toBe(1);
    }
  });
});

describe("ProposalStore", () => {
  const prop = (id: string, status: Proposal["status"] = "proposed"): Proposal => ({ id, runId: "r", title: id, body: "", priority: 5, evidenceIds: [], status, createdAt: "2026-12-14T10:00:00.000Z" });

  it("legt an, listet neueste zuerst, filtert nach Status und überlebt einen Neustart", async () => {
    const dir = tmp();
    const store = new ProposalStore({ dataDir: dir, log: silent });
    await store.update("p1", (s) => ({ state: { proposals: [...s.proposals, prop("a"), prop("b", "dismissed")] }, result: undefined }));
    expect((await store.list("p1")).map((p) => p.id)).toEqual(["b", "a"]);
    expect((await new ProposalStore({ dataDir: dir, log: silent }).list("p1", "proposed")).map((p) => p.id)).toEqual(["a"]);
    expect(await store.list("anderes")).toEqual([]);
    for (const id of ["", "..", "a/b", "a\\b", "x/../p1"]) await expect(store.list(id)).rejects.toMatchObject({ status: 404 });
    await expect(store.update("../p1", () => ({ result: undefined }))).rejects.toMatchObject({ status: 404 });
  });

  it("kaputte Datei gilt als leer und wird beim nächsten Schreiben ersetzt", async () => {
    const dir = tmp();
    const store = new ProposalStore({ dataDir: dir, log: silent });
    await store.update("p1", (s) => ({ state: { proposals: [prop("a")] }, result: s }));
    const file = join(dir, "projects", "p1", "proposals.json");
    writeFileSync(file, "{ kaputt");
    expect(await store.list("p1")).toEqual([]);
    writeFileSync(file, JSON.stringify({ version: 2, proposals: [] }));
    expect(await store.list("p1")).toEqual([]);
    await store.update("p1", (s) => ({ state: { proposals: [...s.proposals, prop("n")] }, result: undefined }));
    expect(JSON.parse(readFileSync(file, "utf8")).proposals).toHaveLength(1);
  });

  it("parallele Schreibvorgänge gehen nicht verloren", async () => {
    const store = new ProposalStore({ dataDir: tmp(), log: silent });
    await Promise.all(Array.from({ length: 10 }, (_, i) => store.update("p1", (s) => ({ state: { proposals: [...s.proposals, prop(`p${i}`)] }, result: undefined }))));
    expect(await store.list("p1")).toHaveLength(10);
  });
});

describe("AnalyzerRegistry", () => {
  const host = (extensionPoint: string, mcp: (mode: string) => unknown) => ({ get: (name: string) => (name === "fake" ? ({ manifest: { extensionPoint }, instance: { id: "fake", mcpServer: mcp } } as never) : undefined) });

  it("liefert den MCP-Server nur für Plugins mit extensionPoint analyzer und fragt nur clean-room", () => {
    const modes: string[] = [];
    const registry = new AnalyzerRegistry(host("analyzer", (mode) => (modes.push(mode), { command: "mcp-x", args: ["--a"] })));
    expect(registry.mcpServer("fake")).toEqual({ command: "mcp-x", args: ["--a"] });
    expect(modes).toEqual(["clean-room"]);
    expect(registry.mcpServer("unbekannt")).toBeUndefined();
    expect(registry.mcpServer("")).toBeUndefined();
    expect(new AnalyzerRegistry(host("notifier", () => ({ command: "x" }))).mcpServer("fake")).toBeUndefined();
    expect(new AnalyzerRegistry(host("analyzer", () => ({ command: "" }))).mcpServer("fake")).toBeUndefined();
  });
});

describe("Analyzer (Dienst)", () => {
  function build(over: { createTask?: (input: { title: string; body: string }) => Promise<{ id: string }> } = {}) {
    const dir = tmp();
    const added: unknown[] = [];
    const created: string[] = [];
    const audit: { action: string }[] = [];
    let n = 0;
    const analyzer = new Analyzer({
      dataDir: dir,
      registry: { get: () => undefined, mcpServer: (name) => (name === "fake" ? { command: "mcp" } : undefined) },
      store: new ProposalStore({ dataDir: dir, log: silent }),
      evidence: {
        redact,
        resolveCited: async () => [],
        add: async (_p: string, input: unknown) => {
          added.push(input);
          return { id: `e${++n}-0000-0000-0000-000000000000` } as never;
        },
      },
      storage: { projects: { get: async (id: string) => (id === "p1" ? ({ id } as never) : undefined) } } as never,
      createTask: (over.createTask ?? (async (input: { title: string }) => (created.push(input.title), { id: `t${created.length}` }))) as never,
      systemTask: async () => ({}) as never,
      audit: { record: async (e: { action: string }) => void audit.push(e) },
      enabled: () => true,
      provider: () => "fake",
      maxProposals: () => 5,
      now: () => new Date("2026-12-14T10:00:00.000Z"),
      log: silent,
    });
    return { analyzer, added, created, audit, dir };
  }

  it("complete legt Nachweise (Art note) und proposed-Vorschläge an, nie Aufgaben", async () => {
    const { analyzer, added, created, audit } = build();
    await analyzer.start("p1", "u1");
    const r = await analyzer.complete({ projectId: "p1", runId: "run1", raw: { evidence: [ev("a")], proposals: [{ title: "V", body: "B", evidence: ["a"] }] } });
    expect(r).toEqual({ evidence: 1, proposals: 1, rejected: 0 });
    expect(added).toEqual([{ kind: "note", claim: "Aussage a", confidence: 0.6, coverage: "", limits: "", ref: { text: "Beschreibung a" } }]);
    expect(created).toEqual([]);
    const list = await analyzer.list("p1");
    expect(list).toMatchObject([{ title: "V", status: "proposed", runId: "run1" }]);
    expect(list[0]?.evidenceIds).toHaveLength(1);
    expect(audit.map((a) => a.action)).toEqual(["analyzer.result"]);
    expect(JSON.stringify(audit)).not.toContain("Aussage");
  });

  it("confirm legt genau eine Aufgabe an (idempotent), dismiss sperrt confirm", async () => {
    const { analyzer, created } = build();
    await analyzer.complete({ projectId: "p1", runId: "r", raw: { evidence: [ev("a")], proposals: [{ title: "V1", evidence: ["a"] }, { title: "V2" }] } });
    const [v2, v1] = await analyzer.list("p1");
    const [a, b] = await Promise.all([analyzer.confirm("p1", v1?.id ?? "", "u1"), analyzer.confirm("p1", v1?.id ?? "", "u1")]);
    expect(created).toEqual(["V1"]);
    expect(a).toMatchObject({ status: "confirmed", taskId: "t1", decidedBy: "u1" });
    expect(b.taskId).toBe("t1");
    await expect(analyzer.dismiss("p1", v1?.id ?? "", "u1")).rejects.toMatchObject({ status: 409 });
    expect((await analyzer.dismiss("p1", v2?.id ?? "", "u1")).status).toBe("dismissed");
    expect((await analyzer.dismiss("p1", v2?.id ?? "", "u1")).status).toBe("dismissed");
    await expect(analyzer.confirm("p1", v2?.id ?? "", "u1")).rejects.toMatchObject({ status: 409 });
    await expect(analyzer.confirm("p1", "gibt-es-nicht", "u1")).rejects.toMatchObject({ status: 404 });
    expect(created).toEqual(["V1"]);
  });

  it("confirm/dismiss mit unbekannter oder pfadartiger Projekt-ID: 404, keine Datei, keine Aufgabe", async () => {
    const { analyzer, created, dir } = build();
    for (const id of ["unbekannt", "x/../p1", "../p1", "x%2F..%2Fp1", ".."]) {
      await expect(analyzer.confirm(id, "v", "u1")).rejects.toMatchObject({ status: 404 });
      await expect(analyzer.dismiss(id, "v", "u1")).rejects.toMatchObject({ status: 404 });
    }
    expect(created).toEqual([]);
    expect(existsSync(join(dir, "projects"))).toBe(false);
  });

  it("scheitert das Anlegen der Aufgabe, bleibt der Vorschlag proposed", async () => {
    const { analyzer } = build({ createTask: async () => Promise.reject(new Error("kaputt")) });
    await analyzer.complete({ projectId: "p1", runId: "r", raw: { proposals: [{ title: "V" }] } });
    const [v] = await analyzer.list("p1");
    await expect(analyzer.confirm("p1", v?.id ?? "", "u1")).rejects.toThrow("kaputt");
    expect((await analyzer.list("p1"))[0]?.status).toBe("proposed");
  });

  it("start: ein Lauf je Projekt, next vergibt nur einmal, failed gibt frei", async () => {
    const { analyzer } = build();
    expect(await analyzer.next("p1")).toBeUndefined();
    await analyzer.start("p1", "u1");
    await expect(analyzer.start("p1", "u2")).rejects.toMatchObject({ status: 409, code: "analysis_running" });
    expect(await analyzer.next("p1")).toEqual({ kind: "analyze" });
    await analyzer.markClaimed("p1");
    expect(await analyzer.next("p1")).toBeUndefined();
    expect(await analyzer.running("p1")).toBe(true);
    await analyzer.failed("p1");
    expect(await analyzer.running("p1")).toBe(false);
    await analyzer.start("p1", "u1");
  });

  it("claimInfo nennt Modus clean-room, Obergrenze und MCP-Server", () => {
    expect(build().analyzer.claimInfo("p1")).toEqual({ mode: "clean-room", maxProposals: 5, mcpServer: { command: "mcp" } });
  });
});

describe("taskBody", () => {
  it("nennt die Nachweise im Text", () => {
    expect(taskBody({ body: "Text", evidenceIds: ["ABCDEF12-0000", "01234567-1111"] })).toBe("Text\n\nNachweise der Analyse: [E:abcdef12] [E:01234567]");
    expect(taskBody({ body: "", evidenceIds: [] })).toBe("");
  });
});
