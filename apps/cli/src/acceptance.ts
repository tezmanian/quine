import { randomBytes } from "node:crypto";
import { githubRepoOf } from "./doctor.js";

/**
 * Abnahme von Phase 1 (`scripts/e2e-phase1.ts`): gegen eine laufende Quine-Instanz und ein Test-Repo von der Chat-Aufgabe
 * bis zum (gemergten) Pull Request. Der echte Lauf braucht Token, Docker und Abo; hier steht die Ablauflogik, die ohne
 * all das testbar ist (Server und GitHub sind austauschbar: `fetch`).
 */

/** Eindeutiger Funktionsname je Lauf: `abnahme_<YYYYMMDD>_<6 Hex-Zeichen>` (gültiger Bezeichner in gängigen Sprachen). */
export function uniqueFunctionName(date: Date, random: string = randomBytes(3).toString("hex")): string {
  const day = date.toISOString().slice(0, 10).replace(/-/g, "");
  return `abnahme_${day}_${random}`;
}

/** Aufgabe der Abnahme für den Funktionsnamen dieses Laufs; unabhängig vom Stand des Test-Repos. */
export function taskFor(name: string): { title: string; body: string } {
  return {
    title: `Füge in src/abnahme/ die Funktion ${name}(a, b) mit Test hinzu`,
    body: `Lege in src/abnahme/ eine Funktion ${name}(a, b) an, die die Summe zweier Zahlen zurückgibt, und einen automatisierten Test dazu, der ${name} aufruft. Passe vorhandene Dateien nur an, wenn es nötig ist.`,
  };
}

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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function functionPatterns(name: string): RegExp[] {
  const n = escapeRegExp(name);
  const cap = escapeRegExp(name.charAt(0).toUpperCase() + name.slice(1));
  return [
    new RegExp(`\\bfunction\\s+${n}\\s*\\(`), // JavaScript/TypeScript
    new RegExp(`\\b(?:const|let|var)\\s+${n}\\s*=\\s*(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=>`), // Pfeilfunktion
    new RegExp(`\\bexport\\s+(?:const|function)\\s+${n}\\b`),
    new RegExp(`\\bdef\\s+${n}\\s*\\(`), // Python
    new RegExp(`\\bfunc\\s+(?:${n}|${cap})\\s*\\(`), // Go
    new RegExp(`\\bfn\\s+${n}\\s*\\(`), // Rust
    new RegExp(`\\b(?:public\\s+)?(?:static\\s+)?\\w+\\s+${n}\\s*\\([^)]*\\)\\s*\\{`), // Java/C#/C
  ];
}
const TEST_NAME = /(^|[\\/._-])(test|tests|spec|__tests__)([\\/._-]|$)|_test\.|\.test\.|\.spec\./i;
const TEST_CONTENT = /\b(expect|assert|assertEqual|assertEquals|toBe|toEqual|should)\b|\b(it|test|describe)\s*\(|\bdef\s+test_|\bfunc\s+Test\w+|#\[test\]/;

/** Enthält der PR die Funktion `name` (Standard `add`) und einen Test dafür? Prüft die Dateien des Pull Requests (Namen und eingefügte Zeilen); der Pfad wird nicht geprüft. */
export function checkPrFiles(files: readonly PrFile[], name = "add"): PrVerdict {
  const patterns = functionPatterns(name);
  const callsName = new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`);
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
    if (TEST_NAME.test(file.filename)) {
      if (callsName.test(text) && TEST_CONTENT.test(text)) testFiles.push(file.filename);
      continue;
    }
    if (patterns.some((re) => re.test(text))) functionFiles.push(file.filename);
    // Ein Test in derselben Datei wie die Funktion (z. B. Rust `#[test]`, Python doctest) zählt auch.
    if (callsName.test(text) && TEST_CONTENT.test(text)) testFiles.push(file.filename);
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
  /** Funktionsname dieses Laufs (Standard: `abnahme_<datum>_<zufall>`); für Tests. */
  functionName?: string;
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
  /** Ohne Merge: Pull Request geschlossen und Branch gelöscht */
  closed?: boolean;
  functionName?: string;
  /** Aufräumen unvollständig (die Abnahme gilt trotzdem als bestanden) */
  warnings?: string[];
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
  const functionName = options.functionName ?? uniqueFunctionName(new Date(now()));
  const task = taskFor(functionName);
  report.functionName = functionName;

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

  /** Ohne Merge: Pull Request schließen und Branch löschen. Fehler sind nur Warnungen, der Nachweis ist schon erbracht. */
  async function cleanup(prNumber: number): Promise<void> {
    const start = now();
    const name = "Pull Request schließen und Branch löschen";
    const warnings: string[] = [];
    try {
      const r = await gh<{ head?: { ref?: string; repo?: { full_name?: string } | null } }>("GET", `/repos/${options.repo}/pulls/${prNumber}`);
      const ref = r.json?.head?.ref;
      if (r.status !== 200 || !ref) throw new Error(`HTTP ${r.status} beim Lesen des Pull Requests`);
      const sameRepo = r.json.head?.repo?.full_name?.toLowerCase() === options.repo.toLowerCase();
      const closedRes = await gh<unknown>("PATCH", `/repos/${options.repo}/pulls/${prNumber}`, { state: "closed" });
      if (closedRes.status !== 200) warnings.push(`Pull Request nicht geschlossen: HTTP ${closedRes.status} (Recht „Pull requests: Read and write“?)`);
      const repoInfo = await gh<{ default_branch?: string }>("GET", `/repos/${options.repo}`);
      if (!sameRepo) warnings.push("Branch nicht gelöscht: er liegt nicht in diesem Repo (Fork)");
      else if (ref === (repoInfo.json?.default_branch ?? "main")) warnings.push("Branch nicht gelöscht: er ist der Standard-Branch");
      else {
        const del = await gh<unknown>("DELETE", `/repos/${options.repo}/git/refs/heads/${ref.split("/").map(encodeURIComponent).join("/")}`);
        if (![204, 404, 422].includes(del.status)) warnings.push(`Branch nicht gelöscht: HTTP ${del.status} (Recht „Contents: Read and write“?)`);
      }
      report.closed = warnings.length === 0;
    } catch (error) {
      warnings.push(scrub(error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "");
    }
    if (warnings.length > 0) report.warnings = warnings;
    const detail = warnings.length > 0 ? `Warnung: ${warnings.join("; ")}` : "";
    report.steps.push({ name, ok: true, ms: now() - start, detail });
    log(warnings.length > 0 ? `! ${name}: ${detail}` : `✔ ${name}`);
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

    const created = await step("Aufgabe senden", () => api<TaskView>("POST", "/api/tasks", { projectId: project.id, title: task.title, body: task.body }));
    report.taskId = created.id;
    log(`  Funktion dieses Laufs: ${functionName}`);

    await step("Plan abwarten", () => waitFor(created.id, ["awaiting-approval"], options.planTimeoutMs ?? 20 * 60_000, "den Plan"));
    await step("Plan freigeben", async () => {
      const plans = await api<{ id: string; summary: string; approval?: unknown }[]>("GET", `/api/tasks/${created.id}/plans`);
      const plan = [...plans].reverse().find((p) => p.approval === undefined);
      if (!plan) throw new StepFailed("Kein Plan ohne Entscheidung gefunden");
      log(`  Plan: ${plan.summary}`);
      await api("POST", `/api/plans/${plan.id}/approve`, { by: "abnahme", comment: "Abnahme Phase 1" });
      const after = await api<TaskView>("GET", `/api/tasks/${created.id}`);
      if (after.status === "approved") await api("POST", `/api/tasks/${created.id}/start`);
    });

    const inReview = await step("Pull Request abwarten", () => waitFor(created.id, ["in-review", "done"], options.buildTimeoutMs ?? 45 * 60_000, "den Pull Request"));
    const pr = inReview.pullRequest ?? (await api<TaskView>("GET", `/api/tasks/${created.id}`)).pullRequest;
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
      const v = checkPrFiles(r.json, functionName);
      report.verdict = v;
      if (!v.hasFunction) throw new StepFailed(`keine Funktion ${functionName} gefunden (Dateien: ${report.files.join(", ") || "keine"})`);
      if (!v.hasTest) throw new StepFailed(`kein Test für ${functionName} gefunden (Dateien: ${report.files.join(", ")})`);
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
        const r = await gh<{ merged?: boolean; message?: string }>("PUT", `/repos/${options.repo}/pulls/${pr.number}/merge`, { merge_method: "merge", commit_title: `Quine: ${task.title}` });
        if (r.status !== 200 || r.json.merged !== true) throw new StepFailed(`Merge nicht möglich: HTTP ${r.status} ${r.json?.message ?? ""}`.trim());
        report.merged = true;
      });
      await step("Aufgabe wird done (Abfrage des Servers)", () => waitFor(created.id, ["done"], options.mergeTimeoutMs ?? 5 * 60_000, "den Merge"));
    }
    if (!options.merge) await cleanup(pr.number);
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
    `- Ergebnis: **${report.ok ? "bestanden" : "nicht bestanden"}**${report.merged === undefined ? (report.closed ? " (ohne Merge, PR geschlossen, Branch gelöscht)" : " (ohne Merge)") : report.merged ? " (mit Merge, Aufgabe done)" : ""}`,
    ...(report.functionName ? [`- Funktion dieses Laufs: \`${report.functionName}\``] : []),
    ...(report.warnings?.length ? [`- Warnung beim Aufräumen: ${report.warnings.join("; ")}`] : []),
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
