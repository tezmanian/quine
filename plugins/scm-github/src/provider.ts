import { Octokit } from "@octokit/rest";
import type { CheckRun, IsoDate, Logger, PullRequest, ReviewFeedback, ScmProvider } from "@quine/plugin-sdk";
import { ScmError, parseRepoUrl, type RepoRef } from "./repo.js";

export const TOKEN_SECRET = "GITHUB_TOKEN";
export const DEFAULT_BASE = "main";
const REQUEST_TIMEOUT_MS = 30_000;
/** Höchstzahl Seiten (je 100) bei Check-Runs und Workflow-Läufen. */
const MAX_PAGES = 10;
/** Höchstzahl Dateien eines PR (GitHub liefert nicht mehr; Entscheidung 0030). */
export const MAX_PR_FILES = 3000;
export const DIFF_MAX_FILES = 300;
export const DIFF_MAX_FILE_BYTES = 200 * 1024;
export const DIFF_MAX_TOTAL_BYTES = 2 * 1024 * 1024;

export interface PullRequestDiffFile {
  path: string;
  previousPath?: string;
  status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "other";
  additions: number;
  deletions: number;
  patch?: string;
  truncated?: boolean;
  binary?: boolean;
}
export interface PullRequestDiff {
  headSha: string;
  files: PullRequestDiffFile[];
  truncated: boolean;
  omittedFiles: number;
}

/** Schneidet einen Text auf höchstens `max` Bytes, an einer Zeilengrenze, wenn eine in Reichweite liegt. */
function cutBytes(text: string, max: number): string {
  const buf = Buffer.from(text).subarray(0, max);
  const cut = buf.toString("utf8").replace(/\uFFFD+$/, "");
  const nl = cut.lastIndexOf("\n");
  return nl > cut.length / 2 ? cut.slice(0, nl) : cut;
}
/** Der Vergleich liefert höchstens so viele Dateien (3 Seiten zu 100) */
const COMPARE_FILE_LIMIT = 300;
/** Höchstzahl Commits und PRs, die `compareToBase` liefert; der PR-Text wird auf so viele Zeichen gekürzt */
export const MAX_COMPARE_COMMITS = 250;
export const MAX_COMPARE_PULLS = 50;
export const MAX_COMPARE_BODY = 4000;

/** Ergebnis von `compareToBase` (Zusatz außerhalb des SDK) */
export interface BaseComparison {
  /** Stand des Basis-Branchs im Vergleich zu `sha`: ahead = Basis ist weiter, behind = `sha` ist weiter, diverged, identical */
  status: "ahead" | "behind" | "diverged" | "identical";
  /** Zahl der Commits, die der Basis-Branch seit `sha` hat */
  aheadBy: number;
  /** Kopf des Basis-Branchs */
  baseSha: string;
  /** Commits (älteste zuerst, höchstens `MAX_COMPARE_COMMITS`) mit der PR-Nummer aus „(#123)“ bzw. „Merge pull request #123“ */
  commits: { sha: string; message: string; pullNumber?: number }[];
  /** Die PRs dazu (neueste zuerst, höchstens `MAX_COMPARE_PULLS`); der Text ist gekürzt und nicht vertrauenswürdig */
  pulls: { number: number; title: string; url: string; body: string }[];
}

/** PR-Nummer aus der ersten Zeile einer Commit-Nachricht (Squash „… (#123)“ oder Merge-Commit) */
export function pullNumberOf(message: string): number | undefined {
  const first = message.split("\n", 1)[0] ?? "";
  const m = /\(#(\d{1,9})\)\s*$/.exec(first) ?? /^Merge pull request #(\d{1,9})\b/.exec(first);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

/** Nur diese `author_association` lässt das Plugin durch (Entscheidung 0022, Baustein B). */
const TRUSTED_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];
const REVIEW_STATES: Readonly<Record<string, NonNullable<ReviewFeedback["state"]>>> = {
  CHANGES_REQUESTED: "changes_requested",
  APPROVED: "approved",
  COMMENTED: "commented",
};
/** Hosts, zu denen GitHub beim Abruf eines Job-Logs weiterleitet (wie `permissions.network` im Manifest). Dorthin geht nie das Token. */
const LOG_REDIRECT_HOSTS: readonly string[] = ["*.actions.githubusercontent.com", "*.blob.core.windows.net"];
/** Mehr als so viele Bytes liest getCheckLog nie aus einer Antwort. */
const MAX_LOG_READ_BYTES = 64 * 1024 * 1024;

/** Sicherungs-Branches des Workers (Entscheidung 0031); nur diese darf das Plugin löschen. */
export const WIP_PREFIX = "quine-wip/";
const WIP_BRANCH = /^quine-wip\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
/** Höchstzahl Branches, die `listBranches` liefert. */
export const MAX_BRANCHES = 1000;

function assertWipBranch(branch: string): void {
  if (!WIP_BRANCH.test(branch)) throw new ScmError("GitHub: Branch löschen nur für quine-wip/<Aufgabe> (ungültiger Branch-Name)");
}

/** Entfernt ANSI-Escape-Sequenzen (Farben, Cursor, OSC) aus einem Text. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "") // OSC
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\u001b[@-Z\\-_]/g, ""); // übrige 2-Zeichen-Sequenzen
}

function hostAllowed(host: string): boolean {
  const h = host.toLowerCase();
  return LOG_REDIRECT_HOSTS.some((entry) => (entry.startsWith("*.") ? h.endsWith(entry.slice(1)) && h.length > entry.length - 1 : h === entry));
}

const CHECK_CONCLUSIONS: Readonly<Record<string, NonNullable<CheckRun["conclusion"]>>> = {
  success: "success",
  failure: "failure",
  startup_failure: "failure",
  cancelled: "cancelled",
  timed_out: "timed_out",
  skipped: "skipped",
  stale: "skipped",
  neutral: "neutral",
  action_required: "action_required",
};

function toCheckRun(data: { id: number; name: string; status: string; conclusion: string | null; html_url?: string | null; details_url?: string | null }): CheckRun {
  const status: CheckRun["status"] = data.status === "completed" ? "completed" : data.status === "in_progress" ? "in_progress" : "queued";
  const url = data.html_url ?? data.details_url ?? undefined;
  // Ein abgeschlossener Lauf ohne bekannte Schlussfolgerung zählt als „neutral“ (löst keine Reparatur aus).
  const conclusion = status === "completed" ? (CHECK_CONCLUSIONS[data.conclusion ?? ""] ?? "neutral") : undefined;
  return { id: String(data.id), name: data.name, status, ...(conclusion ? { conclusion } : {}), ...(url ? { url } : {}) };
}

/** Liest eine Antwort und behält nur die letzten `maxBytes` Bytes; `cut`: es wurde etwas abgeschnitten. */
async function readTail(response: Response, maxBytes: number): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), cut: false };
  let chunks: Uint8Array[] = [];
  let size = 0;
  let total = 0;
  let cut = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      chunks.push(value);
      size += value.length;
      if (size > maxBytes * 2) {
        const all = Buffer.concat(chunks);
        chunks = [all.subarray(all.length - maxBytes)];
        size = maxBytes;
        cut = true;
      }
      if (total > MAX_LOG_READ_BYTES) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const all = Buffer.concat(chunks);
  if (all.length > maxBytes) cut = true;
  return { bytes: all.subarray(Math.max(0, all.length - maxBytes)), cut };
}

export interface GithubDeps {
  secrets: (name: string) => Promise<string | undefined>;
  log: Logger;
  /** Nur für Tests: andere `fetch`-Funktion */
  fetch?: typeof fetch;
  /** Nur für Tests und GitHub Enterprise: andere API-Adresse (Standard https://api.github.com) */
  apiUrl?: string;
}

/** Ersetzt das Token (und seine Base64-Form aus dem Git-Header) in einem Text durch `***`. */
export function scrub(text: string, token: string | undefined): string {
  if (token === undefined || token === "") return text;
  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
  return text.split(token).join("***").split(encoded).join("***");
}

interface RequestErrorLike {
  status?: number;
  message?: string;
  response?: { data?: { message?: unknown; errors?: unknown } };
}

function firstLine(text: string): string {
  return (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 300);
}

/** Aus der Antwort der API eine klare, deutsche Meldung machen. Enthält nie das Token. */
export function describeError(error: unknown, action: string, token: string | undefined): ScmError {
  const e = error as RequestErrorLike;
  // Octokit macht aus Netzfehlern einen RequestError mit Status 500, aber ohne Antwort.
  if (typeof e.status !== "number" || e.response === undefined) {
    return new ScmError(`GitHub: ${action} nicht möglich, die API ist nicht erreichbar (${scrub(firstLine(error instanceof Error ? error.message : String(error)), token)})`);
  }
  const data = e.response?.data;
  const apiMessage = typeof data?.message === "string" ? data.message : (e.message ?? "");
  const details = Array.isArray(data?.errors)
    ? (data.errors as unknown[])
        .map((x) => (typeof x === "string" ? x : typeof (x as { message?: unknown })?.message === "string" ? (x as { message: string }).message : ""))
        .filter((x) => x !== "")
        .join("; ")
    : "";
  const hint =
    e.status === 401
      ? " – das Token ist ungültig oder abgelaufen (GITHUB_TOKEN)"
      : e.status === 403
        ? " – dem Token fehlt die Berechtigung (nötig: Contents und Pull requests je „Read and write“, zum Lesen von Reviews genügt Pull requests „Read“, für die CI-Reparatur auch Actions „Read and write“) oder das Limit der API ist erreicht"
        : e.status === 404
          ? " – Repo oder Pull Request nicht gefunden, oder das Token hat darauf keinen Zugriff"
          : "";
  const text = `GitHub: ${action} fehlgeschlagen (HTTP ${e.status}): ${firstLine(apiMessage)}${details ? ` (${details.slice(0, 300)})` : ""}${hint}`;
  return new ScmError(scrub(text, token), e.status);
}

function toPullRequest(data: { number: number; html_url: string; state: string; merged?: boolean | null; merged_at?: string | null; mergeable?: boolean | null }): PullRequest {
  const merged = data.merged === true || (data.merged_at !== null && data.merged_at !== undefined);
  const pr: PullRequest = { number: data.number, url: data.html_url, state: merged ? "merged" : data.state === "open" ? "open" : "closed" };
  // `mergeable` sagt nur etwas über Konflikte (nicht über Checks oder Regeln). `null`/fehlend: GitHub rechnet noch → unbekannt.
  if (typeof data.mergeable === "boolean") pr.mergeable = data.mergeable;
  return pr;
}

/** GitHub als Repo-Hoster (`ScmProvider`), Zugriff über Octokit mit dem Token aus dem Secret `GITHUB_TOKEN`. */
export class GithubProvider implements ScmProvider {
  readonly id = "github";

  constructor(private readonly deps: GithubDeps) {}

  private async token(): Promise<string> {
    const token = await this.deps.secrets(TOKEN_SECRET);
    if (token === undefined || token === "") throw new ScmError(`GitHub: Das Secret ${TOKEN_SECRET} ist nicht gesetzt (QUINE_DATA_DIR/.env)`);
    return token;
  }

  /**
   * Octokit schreibt sonst selbst auf die Konsole (z. B. jede 4xx-Antwort als Fehler, auch die erwartete 422 bei einem
   * vorhandenen Pull Request). Alles geht stattdessen ins Logging des Plugins, ohne Token und nur auf Stufe `debug`;
   * Fehler meldet das Plugin selbst (`ScmError`), dort stehen sie mit klarer Meldung.
   */
  private octokitLog(token: string): { debug: (m: string) => void; info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void } {
    const to = (level: "debug" | "warn") => (message: string): void => this.deps.log[level]("Octokit", { message: scrub(firstLine(String(message)), token) });
    return { debug: to("debug"), info: to("debug"), warn: to("warn"), error: to("debug") };
  }

  private client(token: string): Octokit {
    return new Octokit({
      auth: token,
      userAgent: "quine",
      log: this.octokitLog(token),
      ...(this.deps.apiUrl ? { baseUrl: this.deps.apiUrl } : {}),
      ...(this.deps.fetch ? { request: { fetch: this.deps.fetch } } : {}),
    });
  }

  async cloneUrl(repoUrl: string): Promise<string> {
    const { owner, repo } = parseRepoUrl(repoUrl);
    return `https://github.com/${owner}/${repo}.git`;
  }

  async gitAuth(repoUrl: string): Promise<{ env: Record<string, string> }> {
    parseRepoUrl(repoUrl);
    const token = await this.token();
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    return {
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
      },
    };
  }

  /** Ruft die API auf; Fehler werden zu `ScmError` ohne Token. */
  private async call<T>(action: string, fn: (octokit: Octokit, signal: AbortSignal) => Promise<T>): Promise<T> {
    const token = await this.token();
    try {
      return await fn(this.client(token), AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    } catch (error) {
      throw describeError(error, action, token);
    }
  }

  async openPullRequest(input: { repoUrl: string; branch: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const ref = parseRepoUrl(input.repoUrl);
    try {
      return await this.call("Pull Request öffnen", async (octokit, signal) => {
        const res = await octokit.rest.pulls.create({ ...ref, head: input.branch, base: input.base, title: input.title, body: input.body, request: { signal } });
        return toPullRequest(res.data);
      });
    } catch (error) {
      // Gibt es für diesen Branch schon einen offenen PR, wird er weiterbenutzt (idempotent bei Wiederholung).
      if (error instanceof ScmError && error.status === 422) {
        const existing = await this.findOpen(ref, input.branch).catch(() => undefined);
        if (existing) return existing;
      }
      throw error;
    }
  }

  private findOpen(ref: RepoRef, branch: string): Promise<PullRequest | undefined> {
    return this.call("Pull Requests suchen", async (octokit, signal) => {
      const res = await octokit.rest.pulls.list({ ...ref, head: `${ref.owner}:${branch}`, state: "open", per_page: 1, request: { signal } });
      const first = res.data[0];
      return first ? toPullRequest(first) : undefined;
    });
  }

  async getPullRequest(repoUrl: string, number: number): Promise<PullRequest> {
    const ref = parseRepoUrl(repoUrl);
    return this.call("Pull Request abfragen", async (octokit, signal) => {
      const res = await octokit.rest.pulls.get({ ...ref, pull_number: number, request: { signal } });
      return toPullRequest(res.data);
    });
  }

  async comment(repoUrl: string, number: number, body: string): Promise<void> {
    const ref = parseRepoUrl(repoUrl);
    await this.call("Kommentar schreiben", async (octokit, signal) => {
      await octokit.rest.issues.createComment({ ...ref, issue_number: number, body, request: { signal } });
    });
  }

  // ---- Review (Entscheidung 0022, Baustein B) ------------------------------

  /**
   * Reviews, Zeilen-Kommentare und Kommentare der Unterhaltung eines PR (je höchstens MAX_PAGES Seiten zu 100). Nur Beiträge mit
   * `author_association` OWNER, MEMBER oder COLLABORATOR; PENDING und DISMISSED entfallen. `since` gilt für Reviews
   * (`submitted_at`) und Unterhaltungs-Kommentare (`created_at`; ein bearbeiteter alter Kommentar kommt nicht neu). Zeilen-Kommentare
   * kommen nur zu Reviews im Ergebnis, mit id `<reviewId>:<commentId>`. Unterhaltungs-Kommentare (`issues.listComments`) haben
   * `kind: "comment"`, keine Datei und die id `issue:<commentId>`; sie kommen auch, wenn es keine Reviews gibt (Entscheidung 0027, B).
   */
  async listReviewFeedback(repoUrl: string, number: number, opts?: { since?: IsoDate }): Promise<ReviewFeedback[]> {
    const ref = parseRepoUrl(repoUrl);
    const since = opts?.since === undefined ? undefined : Date.parse(opts.since);
    return this.call("Reviews abfragen", async (octokit, signal) => {
      const reviews: ReviewFeedback[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await octokit.rest.pulls.listReviews({ ...ref, pull_number: number, per_page: 100, page, request: { signal } });
        for (const r of res.data) {
          const state = REVIEW_STATES[r.state];
          if (!state || !r.user || !TRUSTED_ASSOCIATIONS.includes(r.author_association ?? "") || !r.submitted_at) continue;
          if (since !== undefined && !(Date.parse(r.submitted_at) >= since)) continue;
          reviews.push({ id: String(r.id), author: r.user.login, kind: "review", state, body: r.body ?? "", createdAt: r.submitted_at });
        }
        if (res.data.length < 100) break;
      }
      const comments: ReviewFeedback[] = [];
      if (reviews.length > 0) {
        const wanted = new Set(reviews.map((r) => r.id));
        for (let page = 1; page <= MAX_PAGES; page++) {
          const res = await octokit.rest.pulls.listReviewComments({ ...ref, pull_number: number, per_page: 100, page, request: { signal } });
          for (const c of res.data) {
            if (c.pull_request_review_id === null || c.pull_request_review_id === undefined) continue;
            if (!wanted.has(String(c.pull_request_review_id)) || !c.user || !TRUSTED_ASSOCIATIONS.includes(c.author_association ?? "")) continue;
            const line = c.line ?? c.original_line;
            comments.push({
              id: `${c.pull_request_review_id}:${c.id}`,
              author: c.user.login,
              kind: "comment",
              body: c.body ?? "",
              path: c.path,
              ...(typeof line === "number" ? { line } : {}),
              createdAt: c.created_at,
            });
          }
          if (res.data.length < 100) break;
        }
      }
      const conversation: ReviewFeedback[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await octokit.rest.issues.listComments({ ...ref, issue_number: number, per_page: 100, page, request: { signal } });
        for (const c of res.data) {
          if (!c.user || !TRUSTED_ASSOCIATIONS.includes(c.author_association ?? "")) continue;
          if (since !== undefined && !(Date.parse(c.created_at) >= since)) continue;
          conversation.push({ id: `issue:${c.id}`, author: c.user.login, kind: "comment", body: c.body ?? "", createdAt: c.created_at });
        }
        if (res.data.length < 100) break;
      }
      return [...reviews, ...comments, ...conversation];
    });
  }

  // ---- CI (Entscheidung 0022) --------------------------------------------

  /**
   * Kopf-Commit des PR und alle Check-Runs dazu (höchstens MAX_PAGES Seiten je 100). Fein granulierte Tokens können die
   * Check-Runs nicht lesen (das Recht „Checks“ gibt es dort nicht; GitHub antwortet mit 403). Dann kommen die Jobs der
   * Workflow-Läufe zum Kopf-Commit über die Actions-API (Recht Actions „Read“); bei GitHub Actions ist die ID eines Jobs
   * dieselbe wie die seines Check-Runs, `getCheckLog` funktioniert also mit beiden.
   */
  async getChecks(repoUrl: string, number: number): Promise<{ headSha: string; runs: CheckRun[] }> {
    const ref = parseRepoUrl(repoUrl);
    return this.call("CI-Läufe abfragen", async (octokit, signal) => {
      const headSha = (await octokit.rest.pulls.get({ ...ref, pull_number: number, request: { signal } })).data.head.sha;
      return { headSha, runs: await this.checksForSha(octokit, ref, headSha, signal) };
    });
  }

  /** CI-Läufe zu einem beliebigen Commit (z. B. dem Merge-Commit auf dem Standard-Branch; Entscheidung 0030), mit demselben Rückfall wie `getChecks`. */
  async getCommitChecks(repoUrl: string, sha: string): Promise<CheckRun[]> {
    const ref = parseRepoUrl(repoUrl);
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw new ScmError("GitHub: ungültige Commit-ID");
    return this.call("CI-Läufe des Commits abfragen", (octokit, signal) => this.checksForSha(octokit, ref, sha, signal));
  }

  /**
   * Annotations eines Check-Runs, nur Fehler (`failure`/`error`), höchstens MAX_PAGES Seiten zu 100 (Zusatzmethode ohne SDK-Eintrag:
   * Vorschlag in inbox/2026-12-15-check-annotations.md). vitest und Playwright schreiben `::error title=…`; der Titel nennt den Test.
   * Texte sind von Token-Mustern bereinigt. Fehler (403 bei fein granulierten Tokens ohne Recht „Checks“, 404) werfen; der Server
   * fällt dann auf den Namen des Laufs zurück.
   */
  async getCheckAnnotations(repoUrl: string, checkId: string): Promise<{ title?: string; message: string; path?: string; level: string }[]> {
    const ref = parseRepoUrl(repoUrl);
    if (!/^\d{1,20}$/.test(checkId)) throw new ScmError("GitHub: ungültige ID des CI-Laufs");
    const token = await this.token();
    const clean = (text: string): string => scrub(text, token).replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}|\bgithub_pat_[A-Za-z0-9_]{16,}/g, "[Token entfernt]");
    return this.call("Annotations des CI-Laufs abfragen", async (octokit, signal) => {
      const out: { title?: string; message: string; path?: string; level: string }[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await octokit.rest.checks.listAnnotations({ ...ref, check_run_id: Number(checkId), per_page: 100, page, request: { signal } });
        for (const a of res.data) {
          const level = a.annotation_level ?? "";
          if (level !== "failure" && level !== "error") continue;
          out.push({
            ...(typeof a.title === "string" && a.title !== "" ? { title: clean(a.title) } : {}),
            message: clean(a.message ?? ""),
            ...(typeof a.path === "string" && a.path !== "" ? { path: clean(a.path) } : {}),
            level,
          });
        }
        if (res.data.length < 100) break;
      }
      return out;
    });
  }

  /**
   * Kopf-Commit eines Branches; ohne `branch` der Standard-Branch des Repos (Zusatzmethode ohne SDK-Eintrag, der Server ruft sie per
   * Duck-Typing auf: Vorschlag in inbox/2026-12-10-ci-wackler-main-kopf.md). Ein unbekannter Branch oder ein Fehler der API wirft.
   */
  async getBranchHead(repoUrl: string, branch?: string): Promise<{ sha: string }> {
    const ref = parseRepoUrl(repoUrl);
    if (branch !== undefined && (branch === "" || branch.length > 250 || /[\u0000-\u001f\u007f]/.test(branch))) throw new ScmError("GitHub: ungültiger Branch-Name");
    return this.call("Kopf des Branches abfragen", async (octokit, signal) => {
      const name = branch ?? (await octokit.rest.repos.get({ ...ref, request: { signal } })).data.default_branch;
      const sha = (await octokit.rest.repos.getBranch({ ...ref, branch: name, request: { signal } })).data.commit.sha;
      if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw new ScmError("GitHub: ungültige Commit-ID im Branch");
      return { sha };
    });
  }

  /** Check-Runs zu einem Commit; bei 403 (fein granuliertes Token) die Jobs der Workflow-Läufe über die Actions-API. */
  private async checksForSha(octokit: Octokit, ref: RepoRef, sha: string, signal: AbortSignal): Promise<CheckRun[]> {
    const runs: CheckRun[] = [];
    try {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await octokit.rest.checks.listForRef({ ...ref, ref: sha, per_page: 100, page, request: { signal } });
        runs.push(...res.data.check_runs.map(toCheckRun));
        if (res.data.check_runs.length < 100 || runs.length >= res.data.total_count) break;
      }
      return runs;
    } catch (error) {
      // Octokit-Fehler tragen den HTTP-Status; nur 403 (fehlendes Recht) führt zum Weg über die Actions-API.
      if ((error as { status?: unknown }).status !== 403) throw error;
      this.deps.log.debug("GitHub: Check-Runs nicht lesbar (403), lese die Jobs der Workflow-Läufe über die Actions-API");
    }
    return this.workflowJobs(octokit, ref, sha, signal);
  }

  // ---- Auto-Merge (Entscheidung 0030) -----------------------------------------

  /**
   * Squash-Merge. `expectedHeadSha` geht als `sha` mit: Ist der Kopf des PR ein anderer, lehnt GitHub mit 409 ab. Schutzregeln des
   * Branches (fehlende Checks, Reviews, „aktuell halten“) liefern 405, fehlende Rechte 403, ein ungültiger Aufruf 422.
   */
  async mergePullRequest(repoUrl: string, number: number, opts: { method: "squash"; expectedHeadSha: string; title?: string }): Promise<{ sha: string }> {
    const ref = parseRepoUrl(repoUrl);
    const token = await this.token();
    try {
      return await this.call("Pull Request mergen", async (octokit, signal) => {
        const res = await octokit.rest.pulls.merge({
          ...ref,
          pull_number: number,
          merge_method: "squash",
          sha: opts.expectedHeadSha,
          ...(opts.title === undefined ? {} : { commit_title: opts.title }),
          request: { signal },
        });
        if (res.data.merged !== true || typeof res.data.sha !== "string" || res.data.sha === "") throw new ScmError("GitHub: Pull Request mergen: GitHub meldet keinen Merge");
        return { sha: res.data.sha };
      });
    } catch (error) {
      if (!(error instanceof ScmError)) throw error;
      const why: Readonly<Record<number, string>> = {
        403: "dem Token fehlt die Berechtigung (Contents und Pull requests „Read and write“)",
        405: "der Pull Request ist nicht mergebar (Schutzregeln des Branches, fehlende Freigabe oder Checks, Konflikt)",
        409: "der Kopf des Pull Requests hat sich geändert",
        422: "der Merge wurde abgelehnt (ungültige Anfrage)",
      };
      const reason = error.status === undefined ? undefined : why[error.status];
      if (reason === undefined) throw error;
      throw new ScmError(scrub(`GitHub: Pull Request mergen nicht möglich (HTTP ${error.status}): ${reason}`, token), error.status);
    }
  }

// ---- Sicherungs-Branches aufräumen (Entscheidung 0031) ----------------------

  /** Löscht `refs/heads/<branch>`; nur `quine-wip/*`. Ein fehlender Branch (404/422) gilt als gelöscht. */
  async deleteBranch(repoUrl: string, branch: string): Promise<void> {
    const ref = parseRepoUrl(repoUrl);
    assertWipBranch(branch);
    try {
      await this.call("Branch löschen", async (octokit, signal) => {
        await octokit.rest.git.deleteRef({ ...ref, ref: `heads/${branch}`, request: { signal } });
      });
    } catch (error) {
      if (error instanceof ScmError && (error.status === 404 || error.status === 422)) return;
      throw error;
    }
  }

  /**
   * Branches mit dem Präfix `quine-wip/` (höchstens `MAX_BRANCHES`) und dem Datum des letzten Commits (`committer.date`). Ein
   * Aufruf je Branch für das Datum; schlägt er fehl oder fehlt das Datum, bleibt `committedAt` leer.
   */
  async listBranches(repoUrl: string, prefix: string): Promise<{ name: string; committedAt?: string }[]> {
    const ref = parseRepoUrl(repoUrl);
    if (prefix !== WIP_PREFIX) throw new ScmError(`GitHub: Branches auflisten nur mit dem Präfix ${WIP_PREFIX}`);
    return this.call("Branches abfragen", async (octokit, signal) => {
      const heads: { name: string; sha: string }[] = [];
      for (let page = 1; page <= MAX_BRANCHES / 100 && heads.length < MAX_BRANCHES; page++) {
        const res: { data: { ref: string; object: { sha: string } }[] } = await octokit.rest.git.listMatchingRefs({ ...ref, ref: `heads/${prefix}`, per_page: 100, page, request: { signal } });
        for (const r of res.data) {
          const name = r.ref.replace(/^refs\/heads\//, "");
          if (name.startsWith(prefix)) heads.push({ name, sha: r.object.sha });
        }
        if (res.data.length < 100) break;
      }
      const out: { name: string; committedAt?: string }[] = [];
      for (const h of heads.slice(0, MAX_BRANCHES)) {
        let committedAt: string | undefined;
        try {
          const commit = await octokit.rest.git.getCommit({ ...ref, commit_sha: h.sha, request: { signal } });
          const date = commit.data.committer?.date;
          if (typeof date === "string" && !Number.isNaN(Date.parse(date))) committedAt = date;
        } catch {
          // Datum unbekannt: der Server löscht dann nicht.
        }
        out.push({ name: h.name, ...(committedAt === undefined ? {} : { committedAt }) });
      }
      return out;
    });
  }

  /** Geänderte Dateien eines PR, höchstens `MAX_PR_FILES` (GitHub liefert ohnehin nicht mehr). Bei Umbenennungen auch der alte Pfad. */
  async listPullRequestFiles(repoUrl: string, number: number): Promise<string[]> {
    const ref = parseRepoUrl(repoUrl);
    return this.call("Dateien des Pull Requests abfragen", async (octokit, signal) => {
      const files: string[] = [];
      for (let page = 1; page <= MAX_PR_FILES / 100; page++) {
        const res = await octokit.rest.pulls.listFiles({ ...ref, pull_number: number, per_page: 100, page, request: { signal } });
        for (const f of res.data) {
          files.push(f.filename);
          if (f.status === "renamed" && typeof f.previous_filename === "string") files.push(f.previous_filename);
        }
        if (res.data.length < 100) break;
      }
      return files.slice(0, MAX_PR_FILES);
    });
  }

  /**
   * Zusatz außerhalb des SDK (siehe inbox/2026-12-12-review-diff-sdk.md): Dateien und Patch je Datei eines PR für den Reiter „Änderungen“.
   * Grenzen: höchstens `DIFF_MAX_FILES` Dateien, `DIFF_MAX_FILE_BYTES` je Datei, `DIFF_MAX_TOTAL_BYTES` insgesamt; was darüber liegt, fehlt
   * mit `truncated`. GitHub lässt `patch` bei sehr großen und bei Binärdateien weg.
   */
  async getPullRequestDiff(repoUrl: string, number: number, opts: { maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number } = {}): Promise<PullRequestDiff> {
    const ref = parseRepoUrl(repoUrl);
    const maxFiles = opts.maxFiles ?? DIFF_MAX_FILES;
    const maxFileBytes = opts.maxFileBytes ?? DIFF_MAX_FILE_BYTES;
    const maxTotalBytes = opts.maxTotalBytes ?? DIFF_MAX_TOTAL_BYTES;
    return this.call("Diff des Pull Requests abfragen", async (octokit, signal) => {
      const pr = (await octokit.rest.pulls.get({ ...ref, pull_number: number, request: { signal } })).data;
      const files: PullRequestDiffFile[] = [];
      let total = 0;
      let seen = 0;
      let truncated = false;
      for (let page = 1; page <= MAX_PR_FILES / 100; page++) {
        const res = await octokit.rest.pulls.listFiles({ ...ref, pull_number: number, per_page: 100, page, request: { signal } });
        for (const f of res.data) {
          seen += 1;
          if (files.length >= maxFiles) continue;
          const status = (["added", "modified", "removed", "renamed", "copied", "changed"] as const).find((s) => s === f.status) ?? "other";
          const entry: PullRequestDiffFile = { path: f.filename, status, additions: f.additions ?? 0, deletions: f.deletions ?? 0 };
          if (status === "renamed" && typeof f.previous_filename === "string") entry.previousPath = f.previous_filename;
          if (typeof f.patch !== "string" || f.patch === "") {
            // Ohne Patch: Binärdatei (keine Zeilen) oder vom Hoster weggelassen (zu groß).
            if (entry.additions + entry.deletions === 0) {
              if (status !== "renamed" && status !== "removed") entry.binary = true;
            } else {
              entry.truncated = true;
            }
          } else {
            let patch = f.patch;
            const room = Math.min(maxFileBytes, maxTotalBytes - total);
            if (Buffer.byteLength(patch) > room) {
              patch = cutBytes(patch, Math.max(0, room));
              entry.truncated = true;
            }
            if (patch !== "") entry.patch = patch;
            total += Buffer.byteLength(patch);
          }
          files.push(entry);
        }
        if (res.data.length < 100) break;
      }
      const omittedFiles = Math.max(0, seen - files.length);
      if (omittedFiles > 0 || files.some((f) => f.truncated === true)) truncated = true;
      return { headSha: pr.head.sha, files, truncated, omittedFiles };
    });
  }

  /**
   * Zusatz außerhalb des SDK (Entscheidung 0030, „aktuell zum Standard-Branch“): Wie viele Commits des Basis-Branchs dem Kopf des PR
   * fehlen (`behind_by` des Vergleichs) und welcher Kopf das war. 0 = der Basis-Branch ist Vorfahr des Kopfes.
   */
  async commitsBehindBase(repoUrl: string, number: number): Promise<{ headSha: string; behindBy: number }> {
    const ref = parseRepoUrl(repoUrl);
    return this.call("Abstand zum Basis-Branch abfragen", async (octokit, signal) => {
      const pr = (await octokit.rest.pulls.get({ ...ref, pull_number: number, request: { signal } })).data;
      const res = await octokit.rest.repos.compareCommitsWithBasehead({ ...ref, basehead: `${pr.base.ref}...${pr.head.sha}`, per_page: 1, request: { signal } });
      return { headSha: pr.head.sha, behindBy: res.data.behind_by };
    });
  }

  /**
   * Zusatz außerhalb des SDK („Hinweis auf neue Version“): Vergleicht `sha` (z. B. der deployte Stand) mit dem Basis-Branch und liefert die
   * Commits seitdem samt der PRs. Höchstens `MAX_COMPARE_COMMITS` Commits und `MAX_COMPARE_PULLS` PRs; Texte gekürzt.
   */
  async compareToBase(repoUrl: string, sha: string, base: string): Promise<BaseComparison> {
    const ref = parseRepoUrl(repoUrl);
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new ScmError("GitHub: ungültige Commit-ID für den Vergleich");
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(base) || base.includes("..")) throw new ScmError("GitHub: ungültiger Branch-Name für den Vergleich");
    return this.call("Stand mit dem Basis-Branch vergleichen", async (octokit, signal) => {
      const commits: BaseComparison["commits"] = [];
      let status: BaseComparison["status"] = "identical";
      let aheadBy = 0;
      for (let page = 1; page <= Math.min(MAX_PAGES, Math.ceil(MAX_COMPARE_COMMITS / 100)); page++) {
        const res = await octokit.rest.repos.compareCommitsWithBasehead({ ...ref, basehead: `${sha}...${base}`, per_page: 100, page, request: { signal } });
        status = res.data.status as BaseComparison["status"];
        aheadBy = res.data.ahead_by;
        for (const c of res.data.commits) {
          const number = pullNumberOf(c.commit.message);
          commits.push({ sha: c.sha, message: firstLine(c.commit.message).slice(0, 200), ...(number === undefined ? {} : { pullNumber: number }) });
        }
        if (res.data.commits.length < 100) break;
      }
      const baseSha = (await octokit.rest.repos.getBranch({ ...ref, branch: base, request: { signal } })).data.commit.sha;
      const numbers = [...new Set(commits.flatMap((c) => (c.pullNumber === undefined ? [] : [c.pullNumber])))].reverse().slice(0, MAX_COMPARE_PULLS);
      const pulls: BaseComparison["pulls"] = [];
      for (const number of numbers) {
        try {
          const pr = (await octokit.rest.pulls.get({ ...ref, pull_number: number, request: { signal } })).data;
          pulls.push({ number, title: pr.title.slice(0, 300), url: pr.html_url, body: (pr.body ?? "").slice(0, MAX_COMPARE_BODY) });
        } catch (error) {
          // Ein einzelner nicht lesbarer PR bricht den Vergleich nicht ab; Limit und fehlendes Recht gelten aber für alle.
          const code = (error as { status?: number }).status;
          if (code !== 404 && code !== 410) throw error;
        }
      }
      return { status, aheadBy, baseSha, commits: commits.slice(0, MAX_COMPARE_COMMITS), pulls };
    });
  }

  /**
   * Zusatz außerhalb des SDK (`merge.updateBranch`): Abstand des Kopfes zum Basis-Branch und die Dateien beider Seiten seit der Merge-Basis
   * (`base...head` = Dateien des PR, `head...base` = Dateien des Basis-Branchs). GitHub liefert im Vergleich höchstens 300 Dateien;
   * ist eine Liste so lang, steht `truncated` und der Server wertet konservativ als überschneidend. Umbenennungen liefern beide Pfade.
   */
  async staleness(repoUrl: string, number: number): Promise<{ headSha: string; behindBy: number; prFiles: string[]; mainFiles: string[]; truncated?: boolean }> {
    const ref = parseRepoUrl(repoUrl);
    return this.call("Aktualität des Pull Requests abfragen", async (octokit, signal) => {
      const pr = (await octokit.rest.pulls.get({ ...ref, pull_number: number, request: { signal } })).data;
      const files = async (basehead: string): Promise<{ behindBy: number; files: string[]; truncated: boolean }> => {
        const out: string[] = [];
        let behindBy = 0;
        let truncated = false;
        for (let page = 1; page <= COMPARE_FILE_LIMIT / 100; page++) {
          const res = await octokit.rest.repos.compareCommitsWithBasehead({ ...ref, basehead, per_page: 100, page, request: { signal } });
          behindBy = res.data.behind_by;
          const list = res.data.files ?? [];
          for (const f of list) {
            out.push(f.filename);
            if (f.status === "renamed" && typeof f.previous_filename === "string") out.push(f.previous_filename);
          }
          if (list.length < 100) break;
          if (page === COMPARE_FILE_LIMIT / 100) truncated = true;
        }
        return { behindBy, files: out, truncated };
      };
      const mine = await files(`${pr.base.ref}...${pr.head.sha}`);
      if (mine.behindBy === 0) return { headSha: pr.head.sha, behindBy: 0, prFiles: mine.files, mainFiles: [], ...(mine.truncated ? { truncated: true } : {}) };
      const main = await files(`${pr.head.sha}...${pr.base.ref}`);
      return { headSha: pr.head.sha, behindBy: mine.behindBy, prFiles: mine.files, mainFiles: main.files, ...(mine.truncated || main.truncated ? { truncated: true } : {}) };
    });
  }

  /** Jobs aller Workflow-Läufe zum Commit (je Lauf der neueste Versuch), abgebildet auf `CheckRun`; höchstens MAX_PAGES Seiten je Liste. */
  private async workflowJobs(octokit: Octokit, ref: RepoRef, headSha: string, signal: AbortSignal): Promise<CheckRun[]> {
    const runIds: number[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await octokit.rest.actions.listWorkflowRunsForRepo({ ...ref, head_sha: headSha, per_page: 100, page, request: { signal } });
      runIds.push(...res.data.workflow_runs.map((r) => r.id));
      if (res.data.workflow_runs.length < 100) break;
    }
    const jobs: CheckRun[] = [];
    for (const runId of runIds) {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await octokit.rest.actions.listJobsForWorkflowRun({ ...ref, run_id: runId, filter: "latest", per_page: 100, page, request: { signal } });
        jobs.push(...res.data.jobs.map(toCheckRun));
        if (res.data.jobs.length < 100) break;
      }
    }
    return jobs;
  }

  /**
   * Ende des Logs eines Jobs (bei GitHub ist die ID des Check-Runs die des Jobs). GitHub antwortet mit einer Weiterleitung auf
   * einen anderen Host mit vorab signierter Adresse: Sie wird von Hand verfolgt, nur über https und nur zu bekannten Hosts, und
   * die Anfrage dorthin geht **ohne** Authorization-Header. Das Token fließt nie zu einem anderen Host.
   */
  async getCheckLog(repoUrl: string, checkId: string, opts: { maxBytes: number }): Promise<string> {
    const ref = parseRepoUrl(repoUrl);
    if (!/^\d{1,20}$/.test(checkId)) throw new ScmError("GitHub: ungültige ID des CI-Laufs");
    const token = await this.token();
    const doFetch = this.deps.fetch ?? fetch;
    const maxBytes = Math.max(1, Math.floor(opts.maxBytes));
    const base = (this.deps.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
    const fail = (text: string, status?: number): ScmError => new ScmError(scrub(text, token), status);
    try {
      let response = await doFetch(`${base}/repos/${ref.owner}/${ref.repo}/actions/jobs/${checkId}/logs`, {
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "quine" },
      });
      if (response.status >= 300 && response.status < 400) {
        let target: URL;
        try {
          target = new URL(response.headers.get("location") ?? "");
        } catch {
          throw fail("GitHub: Log abrufen fehlgeschlagen: Weiterleitung ohne gültige Adresse");
        }
        if (target.protocol !== "https:") throw fail("GitHub: Log abrufen abgelehnt: Weiterleitung nicht über https");
        if (!hostAllowed(target.hostname)) throw fail(`GitHub: Log abrufen abgelehnt: Weiterleitung zu einem nicht erlaubten Host (${target.hostname})`);
        // Kein Authorization-Header: Die Adresse ist vorab signiert.
        response = await doFetch(target, {
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { range: `bytes=-${maxBytes}`, "user-agent": "quine" },
        });
        if (response.status >= 300 && response.status < 400) throw fail("GitHub: Log abrufen abgelehnt: weitere Weiterleitung");
      }
      if (response.status === 401 || response.status === 403) {
        throw fail(`GitHub: Log abrufen fehlgeschlagen (HTTP ${response.status}) – dem Token fehlt die Berechtigung Actions „Read“`, response.status);
      }
      if (response.status === 404 || response.status === 410) {
        throw fail(`GitHub: Log nicht gefunden (HTTP ${response.status}): abgelaufen oder der Lauf hat kein Job-Log`, response.status);
      }
      if (!response.ok) throw fail(`GitHub: Log abrufen fehlgeschlagen (HTTP ${response.status})`, response.status);
      const { bytes, cut } = await readTail(response, maxBytes);
      let text = new TextDecoder("utf-8").decode(bytes);
      // Am Anfang kann eine halbe Zeile (und ein halbes Zeichen) stehen: bis zum ersten Zeilenumbruch weg.
      if (cut || response.status === 206) {
        const nl = text.indexOf("\n");
        text = nl >= 0 ? text.slice(nl + 1) : text;
      }
      return scrub(stripAnsi(text), token);
    } catch (error) {
      if (error instanceof ScmError) throw error;
      throw describeError(error, "Log abrufen", token);
    }
  }

  /**
   * Startet die fehlgeschlagenen Jobs der Workflow-Läufe zum Kopf-Commit neu („Re-run failed jobs“). Ohne fehlgeschlagenen Lauf
   * passiert nichts. Fehlt dem Token das Recht Actions „Read and write“ (403), kommt eine klare Meldung.
   */
  async rerunFailedChecks(repoUrl: string, number: number): Promise<void> {
    await this.rerunFailed(repoUrl, async (octokit, ref, signal) => (await octokit.rest.pulls.get({ ...ref, pull_number: number, request: { signal } })).data.head.sha);
  }

  /**
   * Zusatz außerhalb des SDK (siehe inbox/2026-12-14-rerun-commit-checks.md): startet die fehlgeschlagenen Jobs der Workflow-Läufe
   * zu genau diesem Commit neu (z. B. dem Merge-Commit auf dem Standard-Branch). Rückgabe: Zahl der neu gestarteten Läufe (0 = keiner gefunden).
   */
  async rerunCommitChecks(repoUrl: string, sha: string): Promise<number> {
    return await this.rerunFailed(repoUrl, async () => sha);
  }

  private async rerunFailed(repoUrl: string, headOf: (octokit: Octokit, ref: ReturnType<typeof parseRepoUrl>, signal: AbortSignal) => Promise<string>): Promise<number> {
    const ref = parseRepoUrl(repoUrl);
    const token = await this.token();
    try {
      return await this.call("CI neu starten", async (octokit, signal) => {
        const headSha = await headOf(octokit, ref, signal);
        const failed: number[] = [];
        for (let page = 1; page <= MAX_PAGES; page++) {
          const res = await octokit.rest.actions.listWorkflowRunsForRepo({ ...ref, head_sha: headSha, per_page: 100, page, request: { signal } });
          for (const run of res.data.workflow_runs) {
            if (run.status === "completed" && (run.conclusion === "failure" || run.conclusion === "timed_out" || run.conclusion === "startup_failure")) failed.push(run.id);
          }
          if (res.data.workflow_runs.length < 100) break;
        }
        for (const id of failed) await octokit.rest.actions.reRunWorkflowFailedJobs({ ...ref, run_id: id, request: { signal } });
        return failed.length;
      });
    } catch (error) {
      if (error instanceof ScmError && error.status === 403) {
        throw new ScmError(scrub("GitHub: CI neu starten nicht erlaubt (HTTP 403) – dem Token fehlt die Berechtigung Actions „Read and write“", token), 403);
      }
      throw error;
    }
  }
}
