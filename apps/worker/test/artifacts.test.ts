import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Run, Workspace } from "@quine/plugin-sdk";
import { collectArtifacts, matchGlob, matchSegment, parseArtifactGlobs, validateGlob, writeZip } from "../src/artifacts.js";
import { cloneOf, createStack, fakeSandbox, waitFor, type Stack } from "./stack.js";

const dir = (): string => mkdtempSync(join(tmpdir(), "quine-artifacts-w-"));
const put = (root: string, path: string, data: string | Buffer = "x"): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), data);
};
const MB = 1024 * 1024;
const base = { maxBytes: 50 * MB, maxFiles: 2000 };

/** Liest das ZIP des Sammlers (Mini-Leser nur für den Test) */
function entriesOf(zip: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const eocd = zip.length - 22;
  expect(zip.readUInt32LE(eocd)).toBe(0x06054b50);
  const count = zip.readUInt16LE(eocd + 10);
  let pos = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(pos + 10);
    const csize = zip.readUInt32LE(pos + 20);
    const nameLen = zip.readUInt16LE(pos + 28);
    const local = zip.readUInt32LE(pos + 42);
    const name = zip.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + csize);
    out[name] = (method === 8 ? inflateRawSync(raw) : raw).toString();
    pos += 46 + nameLen;
  }
  return out;
}

describe("Glob-Matcher", () => {
  it("* und ? bleiben im Segment, ** steht für null oder mehr Segmente", () => {
    expect(matchSegment("*.png", "a.png")).toBe(true);
    expect(matchSegment("*.png", "a.jpg")).toBe(false);
    expect(matchSegment("a?c", "abc")).toBe(true);
    expect(matchSegment("a?c", "ac")).toBe(false);
    expect(matchSegment("*", "")).toBe(true);
    expect(matchSegment("a*b*c", "aXXbYYc")).toBe(true);
    expect(matchGlob("report/**", "report/index.html")).toBe(true);
    expect(matchGlob("report/**", "report/a/b/c.js")).toBe(true);
    expect(matchGlob("report/**", "other/index.html")).toBe(false);
    expect(matchGlob("report/*", "report/a/b")).toBe(false);
    expect(matchGlob("**/shots/*.png", "shots/a.png")).toBe(true);
    expect(matchGlob("**/shots/*.png", "a/b/shots/a.png")).toBe(true);
    expect(matchGlob("a/**/z", "a/z")).toBe(true);
    expect(matchGlob("a/**/z", "a/b/c/z")).toBe(true);
    expect(matchGlob("a/**/z", "a/b/c/y")).toBe(false);
    expect(matchGlob("a.b", "aXb")).toBe(false); // der Punkt ist wörtlich
  });

  it("Muster: ungültige werden erkannt, die Liste fail closed", () => {
    for (const bad of ["../x", "/abs", "a/../b", "a\\b", ".git/**", "x/.quine/y", "a**b", "a b", "a/", "x".repeat(201)]) expect(validateGlob(bad), bad).not.toBeNull();
    for (const ok of ["a/**", "**", "a/*.png", "x.y-z_1/?"]) expect(validateGlob(ok), ok).toBeNull();
    expect(parseArtifactGlobs(undefined)).toEqual({ globs: [] });
    expect(parseArtifactGlobs("")).toEqual({ globs: [] });
    expect(parseArtifactGlobs(" a/** \n\nb/*\r\na/**")).toEqual({ globs: ["a/**", "b/*"] });
    expect(parseArtifactGlobs("a/**\n../x").globs).toEqual([]);
    expect(parseArtifactGlobs("a/**\n../x").error).toMatch(/ungültig/);
    expect(parseArtifactGlobs(Array.from({ length: 21 }, (_, i) => `d${i}`).join("\n")).error).toMatch(/mehr als 20/);
    expect(parseArtifactGlobs(42).error).toBeDefined();
  });
});

describe("collectArtifacts", () => {
  it("sammelt passende Dateien und baut ein lesbares ZIP; Unpassendes bleibt draußen", async () => {
    const d = dir();
    put(d, "playwright-report/index.html", "<html>");
    put(d, "playwright-report/data/a.json", "{}");
    put(d, "coverage/lcov-report/index.html", "cov");
    put(d, "src/a.ts", "nein");
    put(d, "big.txt", "a".repeat(5000));
    const r = await collectArtifacts({ dir: d, globs: ["playwright-report/**", "coverage/lcov-report/*.html"], ...base });
    expect(r.files).toBe(3);
    expect(r.bytes).toBe(6 + 2 + 3);
    expect(entriesOf(r.zip as Buffer)).toEqual({ "coverage/lcov-report/index.html": "cov", "playwright-report/data/a.json": "{}", "playwright-report/index.html": "<html>" });
    expect(r.notices).toEqual([]);
  });

  it("nichts gefunden oder keine Muster: kein ZIP", async () => {
    const d = dir();
    put(d, "a.txt");
    expect((await collectArtifacts({ dir: d, globs: ["gibt/es/nicht/**"], ...base })).zip).toBeUndefined();
    expect((await collectArtifacts({ dir: d, globs: [], ...base })).zip).toBeUndefined();
  });

  it("ungültige Muster (.., absolut) werden nie ausgewertet", async () => {
    const outside = dir();
    put(outside, "geheim.txt", "geheim");
    const d = join(dir(), "klon");
    put(d, "ok.txt", "ok");
    for (const glob of ["../*/geheim.txt", `${outside}/**`, "../**", "/**"]) {
      expect((await collectArtifacts({ dir: d, globs: [glob], ...base })).zip, glob).toBeUndefined();
    }
  });

  it("Symlinks (Datei und Ordner) werden ausgelassen, nie gefolgt – auch nicht aus dem Klon heraus", async () => {
    const outside = dir();
    put(outside, "geheim.txt", "geheim");
    const d = dir();
    put(d, "report/real.txt", "echt");
    symlinkSync(join(outside, "geheim.txt"), join(d, "report/link.txt"));
    symlinkSync(outside, join(d, "report/dirlink"));
    symlinkSync("real.txt", join(d, "report/intern.txt"));
    symlinkSync(outside, join(d, "linkdir"));
    const r = await collectArtifacts({ dir: d, globs: ["report/**", "linkdir/**", "**/geheim.txt"], ...base });
    expect(entriesOf(r.zip as Buffer)).toEqual({ "report/real.txt": "echt" });
  });

  it(".git, .quine und node_modules werden nie betreten", async () => {
    const d = dir();
    put(d, ".git/config", "git");
    put(d, ".quine/plan.json", "q");
    put(d, "node_modules/p/report.html", "nm");
    put(d, "sub/node_modules/p/report.html", "nm");
    put(d, "report.html", "ok");
    const r = await collectArtifacts({ dir: d, globs: ["**"], ...base });
    expect(Object.keys(entriesOf(r.zip as Buffer))).toEqual(["report.html"]);
  });

  it("Grenze: Rest wird ausgelassen und im Hinweis gezählt; genau die Grenze geht", async () => {
    const d = dir();
    put(d, "r/a.bin", "a".repeat(60));
    put(d, "r/b.bin", "b".repeat(40));
    put(d, "r/c.bin", "c".repeat(1));
    put(d, "r/d.bin", "d".repeat(1));
    const r = await collectArtifacts({ dir: d, globs: ["r/**"], maxBytes: 100, maxFiles: 2000 });
    expect(Object.keys(entriesOf(r.zip as Buffer))).toEqual(["r/a.bin", "r/b.bin"]);
    expect(r.bytes).toBe(100);
    expect(r.omittedByLimit).toBe(2);
    expect(r.notices[0]).toMatch(/Grenze erreicht.*2 Dateien ausgelassen/);
    const few = await collectArtifacts({ dir: d, globs: ["r/**"], maxBytes: 1000, maxFiles: 3 });
    expect(few.files).toBe(3);
    expect(few.omittedByLimit).toBe(1);
    const huge = await collectArtifacts({ dir: d, globs: ["r/a.bin"], maxBytes: 59, maxFiles: 10 });
    expect(huge.zip).toBeUndefined();
    expect(huge.omittedByLimit).toBe(1);
  });

  it("50-MB-Grenze (Standard der Aufrufer): eine zu große Datei wird nicht gelesen", async () => {
    const d = dir();
    put(d, "r/gross.bin", Buffer.alloc(50 * MB + 1));
    put(d, "r/klein.txt", "k");
    const r = await collectArtifacts({ dir: d, globs: ["r/**"], ...base });
    expect(r.zip).toBeUndefined(); // sortiert: gross.bin zuerst, überschreitet, Rest ausgelassen
    expect(r.omittedByLimit).toBe(2);
  });

  it("Dateien mit bekannten Secrets werden ausgelassen und nur namentlich gemeldet (nie der Wert)", async () => {
    const d = dir();
    const secret = "ghp_SuperGeheimerToken1234567890";
    put(d, "r/ok.txt", "harmlos");
    put(d, "r/leak.html", `<pre>${secret}</pre>`);
    put(d, "r/leak-b64.txt", Buffer.from(secret).toString("base64"));
    const r = await collectArtifacts({ dir: d, globs: ["r/**"], ...base, secrets: [{ name: "GITHUB_TOKEN", values: [secret, Buffer.from(secret).toString("base64")] }] });
    expect(Object.keys(entriesOf(r.zip as Buffer))).toEqual(["r/ok.txt"]);
    expect(r.omittedBySecret.map((s) => s.path).sort()).toEqual(["r/leak-b64.txt", "r/leak.html"]);
    expect(r.notices.join("\n")).toContain("GITHUB_TOKEN");
    expect(r.notices.join("\n")).not.toContain(secret);
  });

  it("Namen, die der Server ablehnt (Doppelpunkt, Backslash), werden übersprungen", async () => {
    const d = dir();
    put(d, "r/a:b.txt");
    put(d, "r/gut.txt");
    const r = await collectArtifacts({ dir: d, globs: ["r/*"], ...base });
    expect(Object.keys(entriesOf(r.zip as Buffer))).toEqual(["r/gut.txt"]);
    expect(r.omittedOther).toBe(1);
  });
});

describe("writeZip", () => {
  it("DEFLATE für Kompressibles, STORE sonst; leere Dateien gehen", () => {
    const zip = writeZip([{ path: "a.txt", data: Buffer.alloc(1000, 97) }, { path: "leer.txt", data: Buffer.alloc(0) }, { path: "ü/b.bin", data: Buffer.from([1, 2, 3]) }]);
    expect(zip.length).toBeLessThan(500);
    expect(entriesOf(zip)).toEqual({ "a.txt": "a".repeat(1000), "leer.txt": "", "ü/b.bin": "\u0001\u0002\u0003" });
  });
});

// ---------------------------------------------------------------------------
// Im Job: echter Test-Server, Worker, Fake-Agent und Fake-Sandbox
// ---------------------------------------------------------------------------

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
const GLOBS = "playwright-report/**\ncoverage/lcov-report/**";

function writeInClone(ws: Workspace): void {
  const root = cloneOf(ws);
  put(root, "src/a.ts", "export const a = 1;\n");
  put(root, "playwright-report/index.html", "<html>Bericht</html>");
  put(root, "coverage/lcov-report/index.html", "Coverage");
  put(root, "unrelated/x.txt", "nein");
}

async function build(opts: { globs?: string; ok?: boolean; throwing?: boolean; fetch?: typeof fetch }) {
  const s = await createStack({
    server: { maxAttempts: 1 },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    agent: {
      script: async function* (task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
        if (task.phase === "plan") {
          fakeSandbox().planFile = PLAN;
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
          return;
        }
        writeInClone(ws);
        if (opts.throwing) throw new Error("Agent kaputt");
        yield { type: "done", ok: opts.ok ?? true, summary: opts.ok === false ? "Tests rot" : "Umgesetzt" };
      },
    },
    sandbox: { gitStatus: " M src/a.ts\0" },
  });
  const p = await s.project({ automation: "autopilot" });
  if (opts.globs !== undefined) expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "artifacts.paths": opts.globs })).status).toBe(200);
  const t = await s.task(p.id, { title: "Bauen", body: "" });
  await s.start();
  await waitFor(async () => ["in-review", "failed"].includes((await s.getTask(t.id)).status), 30_000, "Aufgabe beendet");
  const run = (await s.runsOf(t.id)).find((r) => r.phase === "build") as Run;
  return { s, t, run };
}
const messages = (s: Stack, runId: string): string[] => s.events.flatMap((e) => (e.type === "run.event" && e.runId === runId && e.event.type === "message" ? [e.event.text] : []));
const order = (s: Stack): string[] => s.requests.filter((r) => /\/(artifacts|fail|complete)$/.test(r.path)).map((r) => r.path.split("/").pop() as string).slice(1);

describe("Im Job: Artefakte", () => {
  it("erfolgreicher Lauf: Sammeln nach dem Agent, Upload vor complete, der Server hat genau die passenden Dateien", async () => {
    const { s, t, run } = await build({ globs: GLOBS });
    expect((await s.getTask(t.id)).status).toBe("in-review");
    expect(order(s)).toEqual(["artifacts", "complete"]);
    const upload = s.requests.find((r) => r.path.endsWith("/artifacts"));
    expect(upload?.headers["content-type"]).toBe("application/zip");
    expect(upload?.headers["x-quine-lock-token"]).toBeTruthy();
    expect(upload?.status).toBe(200);
    const listing = await s.quine.artifacts.list(run.id);
    expect(listing?.files.map((f) => f.path)).toEqual(["coverage/lcov-report/index.html", "playwright-report/index.html"]);
    expect(messages(s, run.id).some((m) => m.startsWith("Artefakte hochgeladen (2 Dateien"))).toBe(true);
  });

  it("gescheiterter Lauf (done ok=false und Ausnahme): Artefakte kommen trotzdem, vor fail", async () => {
    for (const mode of [{ ok: false }, { throwing: true }]) {
      const { s, run } = await build({ globs: GLOBS, ...mode });
      expect(order(s)).toEqual(expect.arrayContaining(["artifacts", "fail"]));
      expect(order(s).indexOf("artifacts")).toBeLessThan(order(s).indexOf("fail"));
      expect((await s.quine.artifacts.list(run.id))?.files).toHaveLength(2);
    }
  });

  it("ohne Einstellung: kein Aufruf", async () => {
    const { s, run } = await build({});
    expect(s.calls("/artifacts")).toHaveLength(0);
    expect(await s.quine.artifacts.list(run.id)).toBeNull();
  });

  it("Muster ohne Treffer: kein Aufruf", async () => {
    const { s } = await build({ globs: "gibt-es-nicht/**" });
    expect(s.calls("/artifacts")).toHaveLength(0);
  });

  it("Upload abgelehnt: Ergebnis unverändert (in-review), Hinweis im Live-Log", async () => {
    const reject: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/artifacts")) return new Response(JSON.stringify({ error: { code: "artifacts_too_large", message: "zu groß" } }), { status: 413, headers: { "content-type": "application/json" } });
      return fetch(input, init);
    };
    const { s, t, run } = await build({ globs: GLOBS, fetch: reject });
    expect((await s.getTask(t.id)).status).toBe("in-review");
    expect(messages(s, run.id)).toContain("Artefakte zu groß für den Server");
    expect(await s.quine.artifacts.list(run.id)).toBeNull();
  });

  it("ungültiger Wert beim Worker (nicht über den Server möglich, hier per Antwort): keine Sammlung, Hinweis", async () => {
    const bad: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname !== "/worker/settings") return res;
      const json = (await res.json()) as { projects?: Record<string, Record<string, unknown>> };
      for (const values of Object.values(json.projects ?? {})) values["artifacts.paths"] = "../../etc/**";
      return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
    };
    const { s, run } = await build({ globs: GLOBS, fetch: bad });
    expect(s.calls("/artifacts")).toHaveLength(0);
    expect(messages(s, run.id).some((m) => m.startsWith("Artefakte nicht gesammelt: artifacts.paths: ungültiges Muster"))).toBe(true);
  });
});
