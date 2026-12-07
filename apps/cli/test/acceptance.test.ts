import { describe, expect, it } from "vitest";
import { checkPrFiles, taskFor, uniqueFunctionName, formatReport, runAcceptance, type AcceptanceOptions, type PrFile } from "../src/acceptance.js";

const NAME = "abnahme_20261207_a1b2c3";
const TASK_TITLE = taskFor(NAME).title;

const patch = (...added: string[]): string => `@@ -0,0 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}`;

const GOOD_ADD: PrFile[] = [{ filename: "src/add.ts", patch: patch("export function add(a, b) { return a + b; }") }];

describe("checkPrFiles: enthält der Pull Request add(a, b) und einen Test?", () => {
  it("TypeScript: Funktion in src/, Test in test/", () => {
    const v = checkPrFiles([
      { filename: "src/add.ts", patch: patch("export function add(a: number, b: number): number {", "  return a + b;", "}") },
      { filename: "test/add.test.ts", patch: patch('import { add } from "../src/add";', 'it("adds", () => { expect(add(1, 2)).toBe(3); });') },
    ]);
    expect(v).toMatchObject({ hasFunction: true, hasTest: true, functionFiles: ["src/add.ts"], testFiles: ["test/add.test.ts"] });
  });

  it("Pfeilfunktion, Python, Go, Rust, Java", () => {
    for (const code of ["export const add = (a: number, b: number) => a + b;", "const add = (a, b) => { return a + b; }", "def add(a, b):", "func Add(a int, b int) int {", "pub fn add(a: i32, b: i32) -> i32 {", "public static int add(int a, int b) {"]) {
      expect(checkPrFiles([{ filename: "x", patch: patch(code) }]).hasFunction, code).toBe(true);
    }
  });

  it("Python mit pytest: test_*.py und tests/", () => {
    const v = checkPrFiles([
      { filename: "calc.py", patch: patch("def add(a, b):", "    return a + b") },
      { filename: "tests/test_calc.py", patch: patch("from calc import add", "def test_add():", "    assert add(1, 2) == 3") },
    ]);
    expect(v).toMatchObject({ hasFunction: true, hasTest: true });
  });

  it("Test in derselben Datei (Rust #[test]) zählt", () => {
    const v = checkPrFiles([{ filename: "src/lib.rs", patch: patch("pub fn add(a: i32, b: i32) -> i32 { a + b }", "#[test]", "fn it_adds() { assert_eq!(add(1, 2), 3); }") }]);
    expect(v).toMatchObject({ hasFunction: true, hasTest: true });
  });

  it("nur die Funktion, kein Test: hasTest false", () => {
    const v = checkPrFiles([{ filename: "src/add.ts", patch: patch("export function add(a, b) { return a + b; }") }]);
    expect(v).toMatchObject({ hasFunction: true, hasTest: false });
  });

  it("eine Testdatei, die add nie aufruft, zählt nicht; eine Datei mit nur Entfernungen oder Beschreibung auch nicht", () => {
    expect(checkPrFiles([{ filename: "test/other.test.ts", patch: patch('it("x", () => { expect(1).toBe(1); });') }]).hasTest).toBe(false);
    expect(checkPrFiles([{ filename: "README.md", patch: patch("Die Funktion add(a, b) addiert.") }])).toMatchObject({ hasFunction: false, hasTest: false });
    expect(checkPrFiles([{ filename: "src/add.ts", patch: "@@ -1 +0,0 @@\n-export function add(a, b) {}" }]).hasFunction).toBe(false);
  });

  it("eigener Funktionsname; Sonderzeichen im Namen werden maskiert", () => {
    const files = [
      { filename: "src/abnahme/x.js", patch: patch(`export function ${NAME}(a, b) { return a + b; }`) },
      { filename: "src/abnahme/x.test.js", patch: patch(`it("x", () => { expect(${NAME}(1, 2)).toBe(3); });`) },
    ];
    expect(checkPrFiles(files, NAME)).toMatchObject({ hasFunction: true, hasTest: true });
    expect(checkPrFiles(GOOD_ADD, NAME)).toMatchObject({ hasFunction: false, hasTest: false });
    // „.“ im Namen ist kein Platzhalter
    expect(checkPrFiles([{ filename: "a.js", patch: patch("function addXb(a, b) {}") }], "add.b").hasFunction).toBe(false);
    expect(checkPrFiles([{ filename: "a.js", patch: patch("function add.b(a, b) {}") }], "add.b").hasFunction).toBe(true);
  });

  it("ohne Dateien und ohne patch (große Dateien) nichts gefunden, kein Absturz", () => {
    expect(checkPrFiles([])).toMatchObject({ hasFunction: false, hasTest: false });
    expect(checkPrFiles([{ filename: "src/add.ts" }]).hasFunction).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Ablauf gegen gespielten Server und gespieltes GitHub
// ---------------------------------------------------------------------------

interface Script {
  /** Zustände, die GET /api/tasks/:id nacheinander liefert (der letzte bleibt) */
  statuses: string[];
  files?: PrFile[];
  projects?: { id: string; repoUrl: string; automation: string; scmPlugin: string }[];
  pullRequest?: { number: number; url: string } | null;
  mergeStatus?: number;
  runSummary?: string;
  githubPush?: boolean;
  /** Prüfungen des Commits (Standard: eine erfolgreiche); `checksStatus` für Fehlerfälle. */
  checks?: { name: string; status: string; conclusion: string | null }[];
  checksStatus?: number;
  /** Läufe von GitHub Actions (Ersatz, wenn Check-Runs 403 liefern) */
  actionsRuns?: { name: string; status: string; conclusion: string | null }[];
  actionsStatus?: number;
  /** Dateien auf dem Standard-Branch des Test-Repos */
  tree?: string[];
  /** Antworten auf Aufräumen */
  patchStatus?: number;
  deleteStatus?: number;
  headRepo?: string | null;
  headRef?: string;
}

function fake(script: Script) {
  const calls: { method: string; url: string; body?: unknown; auth?: string | undefined }[] = [];
  let polled = 0;
  let merged = false;
  const f = (async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const auth = (init?.headers as Record<string, string> | undefined)?.["authorization"];
    calls.push({ method, url, body, auth });
    const json = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), { status });
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    if (url.startsWith("http://quine.test")) {
      if (path === "/health") return json({ ok: true });
      if (path === "/api/projects" && method === "GET") return json(script.projects ?? []);
      if (path === "/api/projects" && method === "POST") return json({ id: "p-neu", repoUrl: "https://github.com/acme/widgets", automation: "semi-auto", scmPlugin: "@quine/plugin-scm-github" }, 201);
      if (path.startsWith("/api/projects/") && method === "PATCH") return json({});
      if (path === "/api/tasks" && method === "POST") return json({ id: "t1", status: "planning", title: TASK_TITLE }, 201);
      if (path === "/api/tasks/t1" && method === "GET") {
        const status = script.statuses[Math.min(polled, script.statuses.length - 1)] as string;
        polled += 1;
        const task = { id: "t1", status: merged && status === "in-review" ? "done" : status, title: TASK_TITLE, ...(script.pullRequest === null ? {} : { pullRequest: script.pullRequest ?? { number: 7, url: "https://github.com/acme/widgets/pull/7" } }) };
        return json(task);
      }
      if (path === "/api/tasks/t1/plans") return json([{ id: "pl1", summary: "Funktion add anlegen" }]);
      if (path === "/api/tasks/t1/runs") return json(script.runSummary ? [{ phase: "build", summary: script.runSummary }] : []);
      if (path === "/api/plans/pl1/approve") return json({});
      if (path === "/api/tasks/t1/start") return json({});
      return json({ error: { message: `unerwartet ${method} ${path}` } }, 404);
    }
    if (url.startsWith("https://api.github.com")) {
      if (path === "/repos/acme/widgets") return json({ permissions: { push: script.githubPush ?? true }, default_branch: "main" });
      if (path.startsWith("/repos/acme/widgets/pulls/7/files")) return json(script.files ?? []);
      if (path === "/repos/acme/widgets/pulls/7" && method === "PATCH") return json({}, script.patchStatus ?? 200);
      if (path.startsWith("/repos/acme/widgets/git/refs/heads/") && method === "DELETE") return new Response(null, { status: script.deleteStatus ?? 204 });
      if (path === "/repos/acme/widgets/pulls/7") return json({ head: { sha: "abc123", ref: script.headRef ?? "quine/t1", repo: script.headRepo === null ? null : { full_name: script.headRepo ?? "acme/widgets" } } });
      if (path.startsWith("/repos/acme/widgets/git/trees/main")) {
        return json({ tree: (script.tree ?? ["README.md", "package.json", "test/smoke.test.js"]).map((p) => ({ path: p, type: "blob" })) });
      }
      if (path.startsWith("/repos/acme/widgets/actions/runs?head_sha=abc123")) {
        return json({ workflow_runs: script.actionsRuns ?? [{ name: "test", status: "completed", conclusion: "success" }] }, script.actionsStatus ?? 200);
      }
      if (path.startsWith("/repos/acme/widgets/commits/abc123/check-runs")) {
        return json({ check_runs: script.checks ?? [{ name: "test", status: "completed", conclusion: "success" }] }, script.checksStatus ?? 200);
      }
      if (path === "/repos/acme/widgets/pulls/7/merge" && method === "PUT") {
        merged = (script.mergeStatus ?? 200) === 200;
        return json({ merged, message: merged ? "ok" : "Pull Request is not mergeable" }, script.mergeStatus ?? 200);
      }
    }
    return json({ error: "unerwartet" }, 404);
  }) as unknown as typeof fetch;
  return { f, calls };
}

const GOOD_FILES: PrFile[] = [
  { filename: `src/abnahme/${NAME}.ts`, patch: patch(`export function ${NAME}(a: number, b: number) { return a + b; }`) },
  { filename: "test/abnahme.test.ts", patch: patch(`it("adds", () => { expect(${NAME}(1, 2)).toBe(3); });`) },
];

const base = (f: typeof fetch, over: Partial<AcceptanceOptions> = {}): AcceptanceOptions => ({
  repo: "acme/widgets",
  serverUrl: "http://quine.test",
  uiToken: "ui-geheim-5555",
  githubToken: "ghp_geheim_5555",
  merge: false,
  pollMs: 1,
  fetch: f,
  functionName: NAME,
  sleep: async () => undefined,
  ...over,
});

describe("runAcceptance", () => {
  it("bis zum Pull Request: Projekt anlegen, Aufgabe senden, Plan freigeben, PR prüfen; bestanden ohne Merge", async () => {
    const { f, calls } = fake({ statuses: ["planning", "awaiting-approval", "approved", "running", "in-review"], files: GOOD_FILES });
    const lines: string[] = [];
    const report = await runAcceptance(base(f, { log: (l) => lines.push(l) }));
    expect(report.ok).toBe(true);
    expect(report.steps.every((s) => s.ok)).toBe(true);
    expect(report).toMatchObject({ taskId: "t1", pullRequest: { number: 7 }, files: [`src/abnahme/${NAME}.ts`, "test/abnahme.test.ts"], verdict: { hasFunction: true, hasTest: true } });
    expect(report.merged).toBeUndefined();
    const created = calls.find((c) => c.method === "POST" && c.url.endsWith("/api/projects"));
    expect(created?.body).toMatchObject({ repoUrl: "https://github.com/acme/widgets", scmPlugin: "@quine/plugin-scm-github", automation: "semi-auto" });
    expect(calls.find((c) => c.url.endsWith("/api/tasks") && c.method === "POST")?.body).toMatchObject({ projectId: "p-neu", title: TASK_TITLE, body: expect.stringContaining(NAME) });
    expect(calls.some((c) => c.url.endsWith("/api/plans/pl1/approve"))).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/api/tasks/t1/start"))).toBe(true); // Stufe „Vorschlag“: der Status „approved“ braucht den Start
    expect(calls.some((c) => c.url.includes("/merge"))).toBe(false);
    expect(lines.some((l) => l.includes("Pull Request: https://github.com/acme/widgets/pull/7"))).toBe(true);
  });

  it("ein vorhandenes Projekt zum Repo wird wiederverwendet; Autopilot wird auf semi-auto gestellt, damit der Plan freigegeben werden kann", async () => {
    const { f, calls } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, projects: [{ id: "p-alt", repoUrl: "https://github.com/Acme/Widgets.git", automation: "autopilot", scmPlugin: "@quine/plugin-scm-github" }] });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(true);
    expect(report.projectId).toBe("p-alt");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/projects"))).toBe(false);
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ automation: "semi-auto" });
  });

  it("mit --merge: Pull Request wird gemergt und die Aufgabe wird done", async () => {
    const { f, calls } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES });
    const report = await runAcceptance(base(f, { merge: true }));
    expect(report.ok).toBe(true);
    expect(report.merged).toBe(true);
    expect(report.steps.map((s) => s.name)).toContain("Aufgabe wird done (Abfrage des Servers)");
    expect(calls.find((c) => c.url.endsWith("/pulls/7/merge"))?.method).toBe("PUT");
  });

  it("kein Test im Pull Request: nicht bestanden, mit den Dateinamen in der Meldung", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: [GOOD_FILES[0] as PrFile] });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(false);
    const last = report.steps.at(-1);
    expect(last).toMatchObject({ ok: false, name: "Pull Request enthält Funktion und Test" });
    expect(last?.detail).toContain("kein Test");
    expect(last?.detail).toContain(NAME);
  });

  it("Prüfungen des Pull Requests rot: nicht bestanden, mit Name und Ergebnis", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, checks: [{ name: "test", status: "completed", conclusion: "failure" }] });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({ ok: false, name: "Tests im Pull Request grün (CI des Test-Repos)" });
    expect(report.steps.at(-1)?.detail).toContain("test (failure)");
  });

  it("keine CI im Test-Repo: nicht bestanden", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, checks: [] });
    const report = await runAcceptance(base(f, { checksAppearMs: 0 }));
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)?.detail).toContain("keine CI");
  });

  it("Check-Runs 403 (fein granuliertes Token): Ersatz über die Läufe von GitHub Actions, grün", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, checksStatus: 403 });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(true);
  });

  it("Check-Runs 403 und Actions-Läufe rot: nicht bestanden", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, checksStatus: 403, actionsRuns: [{ name: "test", status: "completed", conclusion: "failure" }] });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)?.detail).toContain("test (failure)");
  });

  it("Token ohne Leserecht für Prüfungen und Actions: klare Meldung", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, checksStatus: 403, actionsStatus: 403 });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)?.detail).toContain("Actions: Read-only");
  });

  it("jeder Lauf bekommt einen eigenen Namen (Datum + Zufall) im gesendeten Titel und Text", async () => {
    const names = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const { f, calls } = fake({ statuses: ["awaiting-approval", "in-review"], files: [] });
      const { functionName: _omit, ...opts } = base(f);
      void _omit;
      await runAcceptance({ ...opts, now: () => Date.UTC(2026, 11, 7, 12) });
      const sent = calls.find((c) => c.url.endsWith("/api/tasks") && c.method === "POST")?.body as { title: string; body: string };
      const name = /(abnahme_20261207_[0-9a-f]{6})\(a, b\)/.exec(sent.title)?.[1];
      expect(name).toBeDefined();
      expect(sent.title).toContain("src/abnahme/");
      expect(sent.body).toContain(name as string);
      names.add(name as string);
    }
    expect(names.size).toBe(3);
    expect(uniqueFunctionName(new Date(Date.UTC(2026, 0, 2)), "abcdef")).toBe("abnahme_20260102_abcdef");
  });

  it("gelingt auch, wenn das Test-Repo schon add und divide enthält (keine Vorabprüfung, kein Baum-Abruf)", async () => {
    const { f, calls } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, tree: ["src/add.js", "src/divide.js", "test/add.test.js"] });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(true);
    expect(report.steps.map((s) => s.name)).not.toContain("Test-Repo enthält noch keine Funktion add");
    expect(calls.some((c) => c.url.includes("/git/trees/"))).toBe(false);
  });

  it("ohne --merge: erst PR schließen, dann Branch löschen, nie mergen", async () => {
    const { f, calls } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, headRef: "quine/t1" });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(true);
    expect(report.closed).toBe(true);
    expect(report.warnings).toBeUndefined();
    const close = calls.findIndex((c) => c.method === "PATCH" && c.url.endsWith("/pulls/7"));
    const del = calls.findIndex((c) => c.method === "DELETE" && c.url.endsWith("/git/refs/heads/quine/t1"));
    expect(calls[close]?.body).toEqual({ state: "closed" });
    expect(close).toBeGreaterThan(-1);
    expect(del).toBeGreaterThan(close);
    expect(calls.some((c) => c.url.includes("/merge"))).toBe(false);
    expect(formatReport(report)).toContain("ohne Merge, PR geschlossen, Branch gelöscht");
  });

  it("mit --merge: kein Schließen, kein Löschen", async () => {
    const { f, calls } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES });
    const report = await runAcceptance(base(f, { merge: true }));
    expect(report.ok).toBe(true);
    expect(report.closed).toBeUndefined();
    expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/pulls/"))).toBe(false);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("Aufräumfehler (403/422-Fremdfehler) lassen die Abnahme bestehen, mit Warnung", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, patchStatus: 403, deleteStatus: 403 });
    const lines: string[] = [];
    const report = await runAcceptance(base(f, { log: (l) => lines.push(l) }));
    expect(report.ok).toBe(true);
    expect(report.closed).toBe(false);
    expect(report.warnings?.join(" ")).toContain("HTTP 403");
    expect(lines.some((l) => l.startsWith("!") && l.includes("Warnung"))).toBe(true);
    expect(formatReport(report)).toContain("Warnung beim Aufräumen");
    // Branch schon weg (422) ist kein Fehler
    const gone = await runAcceptance(base(fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, deleteStatus: 422 }).f));
    expect(gone).toMatchObject({ ok: true, closed: true });
  });

  it("Fork-PR (head.repo abweichend) oder Standard-Branch: kein Löschen", async () => {
    const fork = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, headRepo: "fremd/widgets" });
    const r1 = await runAcceptance(base(fork.f));
    expect(r1.ok).toBe(true);
    expect(fork.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(r1.warnings?.join(" ")).toContain("Fork");
    const main = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, headRef: "main" });
    await runAcceptance(base(main.f));
    expect(main.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("Merge nicht möglich: nicht bestanden", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES, mergeStatus: 405 });
    const report = await runAcceptance(base(f, { merge: true }));
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)?.detail).toContain("Merge nicht möglich");
  });

  it("Aufgabe schlägt fehl: Abbruch mit der Meldung des Laufs", async () => {
    const { f } = fake({ statuses: ["planning", "running", "failed"], runSummary: "Der Build hat keine Dateien geändert" });
    const report = await runAcceptance(base(f));
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)?.detail).toContain("failed");
    expect(report.steps.at(-1)?.detail).toContain("Der Build hat keine Dateien geändert");
  });

  it("Zeitüberschreitung beim Warten auf den Plan", async () => {
    let t = 0;
    const { f } = fake({ statuses: ["planning"] });
    const report = await runAcceptance(base(f, { planTimeoutMs: 100, now: () => (t += 60), sleep: async () => undefined }));
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)?.detail).toContain("Zeitüberschreitung beim Warten auf den Plan");
  });

  it("Server nicht erreichbar, Repo ohne Schreibrecht, Aufgabe ohne Pull Request", async () => {
    const down = (async () => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
    expect((await runAcceptance(base(down))).steps.at(-1)?.detail).toContain("Läuft pnpm quine?");
    const readonly = await runAcceptance(base(fake({ statuses: ["x"], githubPush: false }).f));
    expect(readonly.steps.at(-1)?.detail).toContain("nicht schreiben");
    const noPr = await runAcceptance(base(fake({ statuses: ["awaiting-approval", "in-review"], pullRequest: null }).f));
    expect(noPr.ok).toBe(false);
    expect(noPr.steps.at(-1)?.detail).toContain("keinen Pull Request");
  });

  it("Tokens stehen weder im Bericht noch in der Ausgabe, auch wenn sie in Fehlermeldungen vorkommen", async () => {
    const lines: string[] = [];
    const leaky = (async (input: string) => {
      if (String(input).endsWith("/health")) return new Response("{}");
      if (String(input).startsWith("https://api.github.com")) return new Response(JSON.stringify({ message: "Bad credentials ghp_geheim_5555" }), { status: 401 });
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;
    const report = await runAcceptance(base(leaky, { log: (l) => lines.push(l) }));
    expect(report.ok).toBe(false);
    const all = JSON.stringify(report) + lines.join("\n") + formatReport(report);
    expect(all).not.toContain("ghp_geheim_5555");
    expect(all).not.toContain("ui-geheim-5555");
  });
});

describe("formatReport", () => {
  it("Markdown mit Ergebnis, PR, Dateien und einer Zeile je Schritt; senkrechte Striche in Meldungen werden maskiert", async () => {
    const { f } = fake({ statuses: ["awaiting-approval", "in-review"], files: GOOD_FILES });
    const text = formatReport(await runAcceptance(base(f)));
    expect(text).toContain("## Lauf ");
    expect(text).toContain("Ergebnis: **bestanden** (ohne Merge, PR geschlossen, Branch gelöscht)");
    expect(text).toContain("https://github.com/acme/widgets/pull/7");
    expect(text).toContain(`\`src/abnahme/${NAME}.ts\``);
    expect(text).toMatch(/\| Server erreichbar \| ok \|/);
    expect(formatReport({ ok: false, repo: "a/b", startedAt: "t", steps: [{ name: "X", ok: false, ms: 5, detail: "a|b" }] })).toContain("a\\|b");
  });
});
