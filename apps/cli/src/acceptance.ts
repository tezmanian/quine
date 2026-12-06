import { githubRepoOf } from "./doctor.js";

/**
 * Abnahme von Phase 1 (`scripts/e2e-phase1.ts`): gegen eine laufende Quine-Instanz und ein Test-Repo von der Chat-Aufgabe
 * bis zum (gemergten) Pull Request. Der echte Lauf braucht Token, Docker und Abo; hier steht die Ablauflogik, die ohne
 * all das testbar ist (Server und GitHub sind austauschbar: `fetch`).
 */

export const TASK_TITLE = "Füge eine Funktion add(a, b) mit Test hinzu";
export const TASK_BODY = "Lege eine Funktion add(a, b) an, die die Summe zweier Zahlen zurückgibt, und einen automatisierten Test dazu. Passe vorhandene Dateien nur an, wenn es nötig ist.";

export interface PrFile {
  filename: string;
  status?: string;
  patch?: string;
}

export interface PrVerdict {
  hasFunction: boolean;
  hasTest: boolean;
  functionFiles: string[];
  testFiles: string[];
}

const FUNCTION_PATTERNS = [
  /\bfunction\s+add\s*\(/, // JavaScript/TypeScript
  /\b(?:const|let|var)\s+add\s*=\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/, // Pfeilfunktion
  /\bexport\s+(?:const|function)\s+add\b/,
  /\bdef\s+add\s*\(/, // Python
  /\bfunc\s+[Aa]dd\s*\(/, // Go
  /\bfn\s+add\s*\(/, // Rust
  /\b(?:public\s+)?(?:static\s+)?\w+\s+add\s*\([^)]*\)\s*\{/, // Java/C#/C
];
const TEST_NAME = /(^|[\\/._-])(test|tests|spec|__tests__)([\\/._-]|$)|_test\.|\.test\.|\.spec\./i;
const TEST_CONTENT = /\b(expect|assert|assertEqual|assertEquals|toBe|toEqual|should)\b|\b(it|test|describe)\s*\(|\bdef\s+test_|\bfunc\s+Test\w+|#\[test\]/;
const CALLS_ADD = /\badd\s*\(/;

/** Enthält der PR die Funktion `add` und einen Test dafür? Prüft die Dateien des Pull Requests (Namen und eingefügte Zeilen). */
export function checkPrFiles(files: readonly PrFile[]): PrVerdict {
  const added = (f: PrFile): string =>
    (f.patch ?? "")
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .map((l) => l.slice(1))
      .join("\n");
  const functionFiles: string[] = [];
  const testFiles: string[] = [];
  for (const file of files) {
    const text = added(file);
    const isTestFile = TEST_NAME.test(file.filename);
    if (isTestFile) {
      if (CALLS_ADD.test(text) && TEST_CONTENT.test(text)) testFiles.push(file.filename);
      continue;
    }
    if (FUNCTION_PATTERNS.some((re) => re.test(text))) functionFiles.push(file.filename);
    // Ein Test in derselben Datei wie die Funktion (z. B. Rust `#[test]`, Python doctest) zählt auch.
    else if (CALLS_ADD.test(text) && TEST_CONTENT.test(text)) testFiles.push(file.filename);
    if (FUNCTION_PATTERNS.some((re) => re.test(text)) && TEST_CONTENT.test(text) && CALLS_ADD.test(text)) testFiles.push(file.filename);
  }
  return { hasFunction: functionFiles.length > 0, hasTest: testFiles.length > 0, functionFiles, testFiles: [...new Set(testFiles)] };
}

export interface StepReport {
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
}

export interface AcceptanceOptions {
  /** `owner/name` des Test-Repos */
  repo: string;
  serverUrl: string;
  uiToken?: string | undefined;
  githubToken: string;
  merge: boolean;
  /** Höchstdauer je Warteschritt in Millisekunden */
  planTimeoutMs?: number;
  buildTimeoutMs?: number;
  mergeTimeoutMs?: number;
  /** Warten auf die Prüfungen (CI) des Pull Requests, Standard 15 Minuten. */
  checksTimeoutMs?: number;
  /** Spätestens dann muss mindestens eine Prüfung erschienen sein, Standard 2 Minuten. */
  checksAppearMs?: number;
  pollMs?: number;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface AcceptanceReport {
  ok: boolean;
  repo: string;
  startedAt: string;
  steps: StepReport[];
  taskId?: string;
  projectId?: string;
  pullRequest?: { number: number; url: string };
  verdict?: PrVerdict;
  files?: string[];
  merged?: boolean;
}

class StepFailed extends Error {}

interface TaskView {
  id: string;
  status: string;
  title: string;
  pullRequest?: { number: number; url: string };
}

/** Secrets werden nie ausgegeben: alles, was in den Bericht kommt, läuft hier durch. */
function scrubber(secrets: (string | undefined)[]): (text: string) => string {
  const list = secrets.filter((s): s is string => s !== undefined && s.length >= 4);
  return (text) => list.reduce((t, s) => t.split(s).join("***"), text);
}

export async function runAcceptance(options: AcceptanceOptions): Promise<AcceptanceReport> {
  const f = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const poll = options.pollMs ?? 5000;
  const scrub = scrubber([options.githubToken, options.uiToken]);
  const log = (line: string): void => options.log?.(scrub(line));
  const report: AcceptanceReport = { ok: false, repo: options.repo, startedAt: new Date(now()).toISOString(), steps: [] };
  const repoUrl = `https://github.com/${options.repo}`;

  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await f(`${options.serverUrl}${path}`, {
      method,
      headers: { ...(options.uiToken ? { authorization: `Bearer ${options.uiToken}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    const json = text === "" ? undefined : (JSON.parse(text) as unknown);
    if (!res.ok) throw new StepFailed(`${method} ${path}: HTTP ${res.status} ${(json as { error?: { message?: string } } | undefined)?.error?.message ?? ""}`.trim());
    return json as T;
  };
  const gh = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> => {
    const res = await f(`https://api.github.com${path}`, {
      method,
      headers: { authorization: `Bearer ${options.githubToken}`, accept: "application/vnd.github+json", "user-agent": "quine-acceptance", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    return { status: res.status, json: (text === "" ? undefined : JSON.parse(text)) as T };
  };

  async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const start = now();
    log(`… ${name}`);
    try {
      const value = await fn();
      report.steps.push({ name, ok: true, ms: now() - start, detail: "" });
      log(`✔ ${name} (${Math.round((now() - start) / 1000)} s)`);
      return value;
    } catch (error) {
      const detail = scrub((error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "");
      report.steps.push({ name, ok: false, ms: now() - start, detail });
      log(`✘ ${name}: ${detail}`);
      throw new StepFailed(detail);
    }
  }

  /** Wartet, bis die Aufgabe einen der Zustände erreicht; `failed` und `cancelled` brechen ab (mit der Meldung des letzten Laufs). */
  async function waitFor(taskId: string, targets: string[], timeoutMs: number, what: string): Promise<TaskView> {
    const until = now() + timeoutMs;
    let last = "";
    for (;;) {
      const task = await api<TaskView>("GET", `/api/tasks/${taskId}`);
      if (task.status !== last) {
        log(`  Aufgabe: ${task.status}`);
        last = task.status;
      }
      if (targets.includes(task.status)) return task;
      if (task.status === "failed" || task.status === "cancelled") {
        const runs = await api<{ phase: string; summary?: string }[]>("GET", `/api/tasks/${taskId}/runs`).catch(() => []);
        const why = runs.filter((r) => r.summary).at(-1);
        throw new StepFailed(`Aufgabe ${task.status} (${why ? `${why.phase}: ${why.summary}` : "ohne Meldung"})`);
      }
      if (now() > until) throw new StepFailed(`Zeitüberschreitung beim Warten auf ${what} (letzter Zustand: ${task.status})`);
      await sleep(poll);
    }
  }

  try {
    await step("Server erreichbar", async () => {
      const res = await f(`${options.serverUrl}/health`, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      if (!res?.ok) throw new StepFailed(`${options.serverUrl}/health antwortet nicht: Läuft pnpm quine?`);
    });

    await step("Zugriff auf das Test-Repo", async () => {
      const r = await gh<{ permissions?: { push?: boolean }; default_branch?: string }>("GET", `/repos/${options.repo}`);
      if (r.status !== 200) throw new StepFailed(`GitHub: HTTP ${r.status} für ${options.repo} (Token ohne Zugriff oder falscher Name)`);
      if (r.json.permissions?.push === false) throw new StepFailed("Das Token darf in das Repo nicht schreiben");
    });

    await step("Test-Repo enthält noch keine Funktion add", async () => {
      // Sonst ändert der Agent richtig nichts, und der Lauf scheitert als „Build ohne Änderungen“ (Entscheidung 0010).
      const repo = await gh<{ default_branch?: string }>("GET", `/repos/${options.repo}`);
      const branch = repo.json?.default_branch ?? "main";
      const tree = await gh<{ tree?: { path: string; type: string }[] }>("GET", `/repos/${options.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      if (tree.status !== 200) return; // ohne Baum keine Vorabprüfung; der Lauf zeigt es dann
      const found = (tree.json.tree ?? []).filter((t) => t.type === "blob" && /(^|\/)add(\.test|\.spec|_test)?\.(js|mjs|cjs|ts|py|go|rs|java)$/i.test(t.path)).map((t) => t.path);
      if (found.length > 0) {
        throw new StepFailed(`Im Test-Repo gibt es schon ${found.join(", ")} (vermutlich aus einem früheren, gemergten Lauf). Für einen neuen Lauf diese Dateien auf ${branch} entfernen.`);
      }
    });

    const project = await step("Projekt anlegen oder wiederverwenden", async () => {
      const projects = await api<{ id: string; repoUrl: string; automation: string; scmPlugin: string }[]>("GET", "/api/projects");
      const existing = projects.find((p) => githubRepoOf(p.repoUrl)?.toLowerCase() === options.repo.toLowerCase());
      if (existing) {
        if (existing.automation === "autopilot") await api("PATCH", `/api/projects/${existing.id}`, { automation: "semi-auto" }); // der Plan soll freigegeben werden
        return existing;
      }
      return api<{ id: string; repoUrl: string; automation: string; scmPlugin: string }>("POST", "/api/projects", {
        name: `Abnahme ${options.repo}`,
        repoUrl,
        scmPlugin: "@quine/plugin-scm-github",
        automation: "semi-auto",
      });
    });
    report.projectId = project.id;

    const task = await step("Aufgabe senden", () => api<TaskView>("POST", "/api/tasks", { projectId: project.id, title: TASK_TITLE, body: TASK_BODY }));
    report.taskId = task.id;

    await step("Plan abwarten", () => waitFor(task.id, ["awaiting-approval"], options.planTimeoutMs ?? 20 * 60_000, "den Plan"));
    await step("Plan freigeben", async () => {
      const plans = await api<{ id: string; summary: string; approval?: unknown }[]>("GET", `/api/tasks/${task.id}/plans`);
      const plan = [...plans].reverse().find((p) => p.approval === undefined);
      if (!plan) throw new StepFailed("Kein Plan ohne Entscheidung gefunden");
      log(`  Plan: ${plan.summary}`);
      await api("POST", `/api/plans/${plan.id}/approve`, { by: "abnahme", comment: "Abnahme Phase 1" });
      const after = await api<TaskView>("GET", `/api/tasks/${task.id}`);
      if (after.status === "approved") await api("POST", `/api/tasks/${task.id}/start`);
    });

    const inReview = await step("Pull Request abwarten", () => waitFor(task.id, ["in-review", "done"], options.buildTimeoutMs ?? 45 * 60_000, "den Pull Request"));
    const pr = inReview.pullRequest ?? (await api<TaskView>("GET", `/api/tasks/${task.id}`)).pullRequest;
    if (!pr) {
      report.steps.push({ name: "Pull Request vorhanden", ok: false, ms: 0, detail: "Die Aufgabe ist in Prüfung, hat aber keinen Pull Request" });
      throw new StepFailed("kein Pull Request");
    }
    report.pullRequest = pr;
    log(`  Pull Request: ${pr.url}`);

    const verdict = await step("Pull Request enthält Funktion und Test", async () => {
      const r = await gh<PrFile[]>("GET", `/repos/${options.repo}/pulls/${pr.number}/files?per_page=100`);
      if (r.status !== 200) throw new StepFailed(`GitHub: HTTP ${r.status} beim Lesen der Dateien des Pull Requests`);
      report.files = r.json.map((x) => x.filename);
      const v = checkPrFiles(r.json);
      report.verdict = v;
      if (!v.hasFunction) throw new StepFailed(`keine Funktion add gefunden (Dateien: ${report.files.join(", ") || "keine"})`);
      if (!v.hasTest) throw new StepFailed(`kein Test für add gefunden (Dateien: ${report.files.join(", ")})`);
      return v;
    });
    void verdict;

    await step("Tests im Pull Request grün (CI des Test-Repos)", async () => {
      // Tor Phase 1: ein Pull Request mit grünen Tests (Entscheidung 0015, Punkt 9).
      const head = await gh<{ head?: { sha?: string } }>("GET", `/repos/${options.repo}/pulls/${pr.number}`);
      const sha = head.json?.head?.sha;
      if (head.status !== 200 || !sha) throw new StepFailed(`GitHub: HTTP ${head.status} beim Lesen des Pull Requests`);
      const deadline = now() + (options.checksTimeoutMs ?? 15 * 60_000);
      const firstSeenBy = now() + (options.checksAppearMs ?? 2 * 60_000);
      for (;;) {
        const r = await gh<{ check_runs?: { name: string; status: string; conclusion: string | null }[] }>(
          "GET",
          `/repos/${options.repo}/commits/${sha}/check-runs?per_page=100`,
        );
        let runs: { name: string; status: string; conclusion: string | null }[];
        if (r.status === 403 || r.status === 404) {
          // Check-Runs lesen nur GitHub-App-Tokens zuverlässig. Fein granulierte Tokens lesen stattdessen die
          // Läufe von GitHub Actions zum Commit (Recht „Actions: Read-only“).
          const a = await gh<{ workflow_runs?: { name: string; status: string; conclusion: string | null }[] }>(
            "GET",
            `/repos/${options.repo}/actions/runs?head_sha=${sha}&per_page=100`,
          );
          if (a.status === 403 || a.status === 404) {
            throw new StepFailed(`GitHub: HTTP ${a.status} beim Lesen der Prüfungen; das Token braucht zusätzlich „Actions: Read-only“`);
          }
          if (a.status !== 200) throw new StepFailed(`GitHub: HTTP ${a.status} beim Lesen der Läufe von GitHub Actions`);
          runs = a.json.workflow_runs ?? [];
        } else if (r.status !== 200) {
          throw new StepFailed(`GitHub: HTTP ${r.status} beim Lesen der Prüfungen`);
        } else {
          runs = r.json.check_runs ?? [];
        }
        if (runs.length === 0 && now() > firstSeenBy) throw new StepFailed("keine CI im Test-Repo: der Pull Request hat keine Prüfungen");
        if (runs.length > 0 && runs.every((c) => c.status === "completed")) {
          const bad = runs.filter((c) => !["success", "neutral", "skipped"].includes(c.conclusion ?? ""));
          if (bad.length > 0) throw new StepFailed(`Prüfungen nicht grün: ${bad.map((c) => `${c.name} (${c.conclusion})`).join(", ")}`);
          log(`  Prüfungen grün: ${runs.map((c) => c.name).join(", ")}`);
          return;
        }
        if (now() > deadline) throw new StepFailed("Zeitüberschreitung beim Warten auf die Prüfungen des Pull Requests");
        await sleep(poll);
      }
    });

    if (options.merge) {
      await step("Pull Request mergen", async () => {
        const r = await gh<{ merged?: boolean; message?: string }>("PUT", `/repos/${options.repo}/pulls/${pr.number}/merge`, { merge_method: "merge", commit_title: `Quine: ${TASK_TITLE}` });
        if (r.status !== 200 || r.json.merged !== true) throw new StepFailed(`Merge nicht möglich: HTTP ${r.status} ${r.json?.message ?? ""}`.trim());
        report.merged = true;
      });
      await step("Aufgabe wird done (Abfrage des Servers)", () => waitFor(task.id, ["done"], options.mergeTimeoutMs ?? 5 * 60_000, "den Merge"));
    }
    report.ok = true;
  } catch (error) {
    if (!(error instanceof StepFailed)) report.steps.push({ name: "Unerwarteter Fehler", ok: false, ms: 0, detail: scrub(error instanceof Error ? error.message : String(error)) });
  }
  return report;
}

/** Bericht als Markdown für `docs/phase-1-abnahme.md`. */
export function formatReport(report: AcceptanceReport): string {
  const seconds = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);
  const lines = [
    `## Lauf ${report.startedAt}`,
    "",
    `- Repo: \`${report.repo}\``,
    `- Ergebnis: **${report.ok ? "bestanden" : "nicht bestanden"}**${report.merged === undefined ? " (ohne Merge)" : report.merged ? " (mit Merge, Aufgabe done)" : ""}`,
    ...(report.taskId ? [`- Aufgabe: \`${report.taskId}\``] : []),
    ...(report.pullRequest ? [`- Pull Request: ${report.pullRequest.url}`] : []),
    ...(report.files ? [`- Dateien im Pull Request: ${report.files.map((f) => `\`${f}\``).join(", ") || "keine"}`] : []),
    ...(report.verdict ? [`- Funktion: ${report.verdict.hasFunction ? report.verdict.functionFiles.join(", ") : "nicht gefunden"}; Test: ${report.verdict.hasTest ? report.verdict.testFiles.join(", ") : "nicht gefunden"}`] : []),
    "",
    "| Schritt | Ergebnis | Dauer | Anmerkung |",
    "| --- | --- | --- | --- |",
    ...report.steps.map((s) => `| ${s.name} | ${s.ok ? "ok" : "**fehlgeschlagen**"} | ${seconds(s.ms)} | ${s.detail.replace(/\|/g, "\\|")} |`),
    "",
  ];
  return lines.join("\n");
}
