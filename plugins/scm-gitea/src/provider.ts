import type { CheckRun, IsoDate, Logger, PullRequest, ReviewFeedback, ScmProvider } from "@quine/plugin-sdk";
import { GiteaClient, baseOf, encodePath, firstLine, scrub } from "./client.js";
import { ScmError, parseRepoUrl, type RepoRef } from "./repo.js";

export { scrub } from "./client.js";

export const TOKEN_SECRET = "GITEA_TOKEN";
export const DEFAULT_BASE = "main";
/** Höchstzahl Dateien eines PR (Entscheidung 0030). */
export const MAX_PR_FILES = 3000;
/** Höchstzahl Branches, die `listBranches` liefert. */
export const MAX_BRANCHES = 1000;
export const MAX_COMPARE_COMMITS = 250;
export const MAX_COMPARE_PULLS = 50;
export const MAX_COMPARE_BODY = 4000;
/** Höchstzahl Einträge je Liste bei Reviews, Kommentaren, Läufen und Status. */
const MAX_LIST = 500;
/** Mehr Jobs eines Laufs liest `getCheckLog` nicht. */
const MAX_LOG_JOBS = 10;

/** Sicherungs-Branches des Workers (Entscheidung 0031); nur diese darf das Plugin löschen. */
export const WIP_PREFIX = "quine-wip/";
const WIP_BRANCH = /^quine-wip\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const SHA = /^[0-9a-f]{40,64}$/i;

const RIGHTS = "Repository „Lesen und Schreiben“ (Scope write:repository), für Kommentare auch write:issue";

function assertWipBranch(branch: string): void {
  if (!WIP_BRANCH.test(branch)) throw new ScmError("Gitea: Branch löschen nur für quine-wip/<Aufgabe> (ungültiger Branch-Name)");
}

/** Entfernt ANSI-Escape-Sequenzen (Farben, Cursor, OSC) aus einem Text. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "") // OSC
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\u001b[@-Z\\-_]/g, ""); // übrige 2-Zeichen-Sequenzen
}

/** PR-Nummer aus der ersten Zeile einer Commit-Nachricht (Squash „… (#123)“, Merge „Merge pull request '…' (#123) from …“). */
export function pullNumberOf(message: string): number | undefined {
  const first = message.split("\n", 1)[0] ?? "";
  const m = /\(#(\d{1,9})\)\s*$/.exec(first) ?? /^Merge pull request .*\(#(\d{1,9})\) from /.exec(first) ?? /^Merge pull request #(\d{1,9})\b/.exec(first);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

/** Ergebnis von `compareToBase` (Zusatz außerhalb des SDK, wie beim GitHub-Plugin) */
export interface BaseComparison {
  status: "ahead" | "behind" | "diverged" | "identical";
  aheadBy: number;
  baseSha: string;
  commits: { sha: string; message: string; pullNumber?: number }[];
  pulls: { number: number; title: string; url: string; body: string }[];
}

export interface GiteaDeps {
  secrets: (name: string) => Promise<string | undefined>;
  log: Logger;
  /** Basis-Adresse der Instanz (Konfiguration `baseUrl`); fehlt sie, schlägt jeder Aufruf mit klarer Meldung fehl. */
  baseUrl?: unknown;
  /** Eigenes CA-Zertifikat (PEM) für selbst betriebene Instanzen */
  caFile?: string | undefined;
  /** Nur für Tests: andere `fetch`-Funktion */
  fetch?: typeof fetch;
}

interface PullData {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean | null;
  merged_at?: string | null;
  mergeable?: boolean | null;
  merge_commit_sha?: string | null;
  head: { sha: string; ref?: string };
  base?: { ref?: string };
}

function toPullRequest(data: PullData): PullRequest {
  const merged = data.merged === true || (typeof data.merged_at === "string" && data.merged_at !== "");
  const pr: PullRequest = { number: data.number, url: data.html_url, state: merged ? "merged" : data.state === "open" ? "open" : "closed" };
  // `mergeable` sagt nur etwas über Konflikte; bei einem gemergten oder geschlossenen PR ist es ohne Bedeutung.
  if (pr.state === "open" && typeof data.mergeable === "boolean") pr.mergeable = data.mergeable;
  return pr;
}

const REVIEW_STATES: Readonly<Record<string, NonNullable<ReviewFeedback["state"]>>> = {
  REQUEST_CHANGES: "changes_requested",
  APPROVED: "approved",
  COMMENT: "commented",
};

const STATUS_CONCLUSIONS: Readonly<Record<string, NonNullable<CheckRun["conclusion"]>>> = {
  success: "success",
  failure: "failure",
  error: "failure",
  warning: "neutral",
  skipped: "skipped",
};

const RUN_CONCLUSIONS: Readonly<Record<string, NonNullable<CheckRun["conclusion"]>>> = {
  success: "success",
  failure: "failure",
  cancelled: "cancelled",
  skipped: "skipped",
};

interface StatusData {
  id: number;
  context?: string;
  status?: string;
  state?: string;
  target_url?: string | null;
}

interface RunData {
  id: number;
  name?: string;
  display_title?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string | null;
  /** Lauf-Nummer im Repo (der Index in der Web-Adresse); je nach Gitea-/Forgejo-Version `run_number` oder `index_in_repo` */
  run_number?: number;
  index_in_repo?: number;
}

/** `/actions/runs/<run>/jobs/<index>` aus der Adresse eines Commit-Status, wie Gitea Actions sie setzt. */
function actionsTarget(url: string | null | undefined): { run: number; job: number } | undefined {
  const m = /\/actions\/runs\/(\d+)\/jobs\/(\d+)(?:[/?#]|$)/.exec(url ?? "");
  return m ? { run: Number(m[1]), job: Number(m[2]) } : undefined;
}

function statusToCheck(s: StatusData, sha: string): CheckRun {
  const state = s.status ?? s.state ?? "";
  const target = actionsTarget(s.target_url);
  // Der Index in der Web-Adresse ist die Lauf-Nummer im Repo, nicht die API-ID; die SHA erlaubt es, die ID später aufzulösen.
  const id = target ? `status:${target.run}:${target.job}:${sha}` : `status:${sha}:${s.id}`;
  const done = state in STATUS_CONCLUSIONS;
  const conclusion = done ? STATUS_CONCLUSIONS[state] : undefined;
  // Ein abgeschlossener Status mit unbekanntem Wert zählt nie als Fehler; „pending“ ist unterwegs.
  return { id, name: s.context ?? "status", status: done ? "completed" : "in_progress", ...(conclusion ? { conclusion } : {}), ...(s.target_url ? { url: s.target_url } : {}) };
}

function runToCheck(r: RunData): CheckRun {
  const status: CheckRun["status"] = r.status === "completed" ? "completed" : r.status === "in_progress" || r.status === "running" ? "in_progress" : "queued";
  const conclusion = status === "completed" ? (RUN_CONCLUSIONS[r.conclusion ?? ""] ?? "neutral") : undefined;
  return { id: `run:${r.id}`, name: r.name ?? r.display_title ?? `Lauf ${r.id}`, status, ...(conclusion ? { conclusion } : {}), ...(r.html_url ? { url: r.html_url } : {}) };
}

/** Gitea als Repo-Hoster (`ScmProvider`), Zugriff über die REST-API (`/api/v1`) mit dem Token aus `GITEA_TOKEN`. Forgejo ohne Gewähr. */
export class GiteaProvider implements ScmProvider {
  readonly id = "gitea";
  private readonly client: GiteaClient;
  private warnedTrust = false;

  constructor(private readonly deps: GiteaDeps) {
    this.client = new GiteaClient({
      secrets: deps.secrets,
      tokenSecret: TOKEN_SECRET,
      baseUrl: deps.baseUrl,
      caFile: deps.caFile,
      fetch: deps.fetch,
      makeError: (message, status) => new ScmError(message, status),
      rightsHint: RIGHTS,
    });
  }

  private ref(repoUrl: string): RepoRef {
    return parseRepoUrl(repoUrl, this.client.baseUrl);
  }

  private repoPath(ref: RepoRef): string {
    return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
  }

  async cloneUrl(repoUrl: string): Promise<string> {
    const { owner, repo } = this.ref(repoUrl);
    return `${baseOf(this.client.baseUrl)}/${owner}/${repo}.git`;
  }

  async gitAuth(repoUrl: string): Promise<{ env: Record<string, string> }> {
    this.ref(repoUrl);
    const token = await this.client.token();
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    return {
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${baseOf(this.client.baseUrl)}/.extraheader`,
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
      },
    };
  }

  async openPullRequest(input: { repoUrl: string; branch: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const ref = this.ref(input.repoUrl);
    try {
      return await this.client.call("Pull Request öffnen", async (signal) => {
        const res = await this.client.json<PullData>("POST", `${this.repoPath(ref)}/pulls`, { body: { head: input.branch, base: input.base, title: input.title, body: input.body }, signal });
        return toPullRequest(res.data);
      });
    } catch (error) {
      // Gibt es für diesen Branch schon einen offenen PR (Gitea: 409, je Version auch 422), wird er weiterbenutzt.
      if (error instanceof ScmError && (error.status === 409 || error.status === 422)) {
        const existing = await this.findOpen(ref, input.branch).catch(() => undefined);
        if (existing) return existing;
      }
      throw error;
    }
  }

  private findOpen(ref: RepoRef, branch: string): Promise<PullRequest | undefined> {
    return this.client.call("Pull Requests suchen", async (signal) => {
      const items = await this.client.paginate<PullData>(`${this.repoPath(ref)}/pulls`, { state: "open" }, { maxItems: MAX_LIST, signal });
      const found = items.find((p) => p.head.ref === branch);
      return found ? toPullRequest(found) : undefined;
    });
  }

  private getPull(ref: RepoRef, number: number, signal: AbortSignal): Promise<PullData> {
    return this.client.get<PullData>(`${this.repoPath(ref)}/pulls/${number}`, undefined, signal).then((r) => r.data);
  }

  async getPullRequest(repoUrl: string, number: number): Promise<PullRequest> {
    const ref = this.ref(repoUrl);
    return this.client.call("Pull Request abfragen", async (signal) => toPullRequest(await this.getPull(ref, number, signal)));
  }

  async comment(repoUrl: string, number: number, body: string): Promise<void> {
    const ref = this.ref(repoUrl);
    await this.client.call("Kommentar schreiben", async (signal) => {
      await this.client.json("POST", `${this.repoPath(ref)}/issues/${number}/comments`, { body: { body }, signal });
    });
  }

  // ---- Review ----------------------------------------------------------------

  /** Darf ein Konto mitreden? Gitea kennt kein `author_association`: der Eigentümer des Repos und Konten mit Schreibrecht zählen. */
  private async trusted(ref: RepoRef, login: string, cache: Map<string, boolean>, signal: AbortSignal): Promise<boolean> {
    const key = login.toLowerCase();
    const known = cache.get(key);
    if (known !== undefined) return known;
    let ok = key === ref.owner.toLowerCase();
    if (!ok) {
      try {
        const res = await this.client.get<{ permission?: string }>(`${this.repoPath(ref)}/collaborators/${encodeURIComponent(login)}/permission`, undefined, signal);
        ok = res.data?.permission === "admin" || res.data?.permission === "write" || res.data?.permission === "owner";
      } catch (error) {
        // Nicht prüfbar (z. B. dem Token fehlt das Recht dafür): das Konto gilt nicht als berechtigt.
        if (!this.warnedTrust) {
          this.warnedTrust = true;
          this.deps.log.warn("Gitea: Berechtigung eines Review-Kontos nicht prüfbar, Beiträge werden ausgelassen", { reason: String((error as Error).message).slice(0, 100) });
        }
      }
    }
    cache.set(key, ok);
    return ok;
  }

  /**
   * Reviews, Zeilen-Kommentare und Kommentare der Unterhaltung eines PR. Nur Beiträge von Konten mit Schreibrecht (oder dem
   * Eigentümer); ausstehende, zurückgezogene und angeforderte Reviews entfallen. `since` gilt für Reviews (`submitted_at`) und
   * Unterhaltungs-Kommentare. Zeilen-Kommentare kommen nur zu gelieferten Reviews (id `<review>:<kommentar>`); Kommentare der
   * Unterhaltung haben die id `issue:<id>`.
   */
  async listReviewFeedback(repoUrl: string, number: number, opts?: { since?: IsoDate }): Promise<ReviewFeedback[]> {
    const ref = this.ref(repoUrl);
    const since = opts?.since === undefined ? undefined : Date.parse(opts.since);
    return this.client.call("Reviews abfragen", async (signal) => {
      const cache = new Map<string, boolean>();
      const base = `${this.repoPath(ref)}/pulls/${number}`;
      const reviews: ReviewFeedback[] = [];
      const raw = await this.client.paginate<{ id: number; user?: { login?: string } | null; state?: string; body?: string; submitted_at?: string; dismissed?: boolean }>(`${base}/reviews`, {}, { maxItems: MAX_LIST, signal });
      for (const r of raw) {
        const state = REVIEW_STATES[r.state ?? ""];
        const login = r.user?.login;
        if (!state || !login || r.dismissed === true || !r.submitted_at) continue;
        if (since !== undefined && !(Date.parse(r.submitted_at) >= since)) continue;
        if (!(await this.trusted(ref, login, cache, signal))) continue;
        reviews.push({ id: String(r.id), author: login, kind: "review", state, body: r.body ?? "", createdAt: r.submitted_at });
      }
      const comments: ReviewFeedback[] = [];
      for (const review of reviews) {
        const items = await this.client.paginate<{ id: number; user?: { login?: string } | null; body?: string; path?: string; position?: number; original_position?: number; created_at?: string }>(`${base}/reviews/${review.id}/comments`, {}, { maxItems: MAX_LIST, signal });
        for (const c of items) {
          const login = c.user?.login;
          if (!login || !c.created_at || !(await this.trusted(ref, login, cache, signal))) continue;
          const line = [c.position, c.original_position].find((n): n is number => typeof n === "number" && n > 0);
          comments.push({ id: `${review.id}:${c.id}`, author: login, kind: "comment", body: c.body ?? "", ...(c.path ? { path: c.path } : {}), ...(line !== undefined ? { line } : {}), createdAt: c.created_at });
        }
      }
      const conversation: ReviewFeedback[] = [];
      const talk = await this.client.paginate<{ id: number; user?: { login?: string } | null; body?: string; created_at?: string }>(`${this.repoPath(ref)}/issues/${number}/comments`, {}, { maxItems: MAX_LIST, signal });
      for (const c of talk) {
        const login = c.user?.login;
        if (!login || !c.created_at) continue;
        if (since !== undefined && !(Date.parse(c.created_at) >= since)) continue;
        if (!(await this.trusted(ref, login, cache, signal))) continue;
        conversation.push({ id: `issue:${c.id}`, author: login, kind: "comment", body: c.body ?? "", createdAt: c.created_at });
      }
      return [...reviews, ...comments, ...conversation];
    });
  }

  // ---- CI ----------------------------------------------------------------------

  async getChecks(repoUrl: string, number: number): Promise<{ headSha: string; runs: CheckRun[] }> {
    const ref = this.ref(repoUrl);
    return this.client.call("CI-Läufe abfragen", async (signal) => {
      const headSha = (await this.getPull(ref, number, signal)).head.sha;
      return { headSha, runs: await this.checksForSha(ref, headSha, signal) };
    });
  }

  async getCommitChecks(repoUrl: string, sha: string): Promise<CheckRun[]> {
    const ref = this.ref(repoUrl);
    if (!SHA.test(sha)) throw new ScmError("Gitea: ungültige Commit-ID");
    return this.client.call("CI-Läufe des Commits abfragen", (signal) => this.checksForSha(ref, sha, signal));
  }

  /**
   * Commit-Status des Commits (`/commits/{sha}/status`, je Kontext der neueste). Gitea Actions setzt für jeden Job einen solchen Status;
   * gibt es keinen (andere CI ohne Status, oder noch nicht gesetzt), kommen die Actions-Läufe (`/actions/runs?head_sha=`), wo die Version sie kennt.
   */
  private async checksForSha(ref: RepoRef, sha: string, signal: AbortSignal): Promise<CheckRun[]> {
    const statuses = await this.client.paginate<StatusData>(`${this.repoPath(ref)}/commits/${sha}/status`, {}, { maxItems: MAX_LIST, signal, pick: (d) => ((d as { statuses?: unknown[] } | null)?.statuses ?? []) });
    if (statuses.length > 0) return statuses.map((s) => statusToCheck(s, sha));
    return (await this.runsForSha(ref, sha, signal)).map(runToCheck);
  }

  /** Actions-Läufe zu einem Commit; 404 und 405 heißen: diese Gitea-Version hat die Schnittstelle nicht. */
  private async runsForSha(ref: RepoRef, sha: string, signal: AbortSignal): Promise<RunData[]> {
    try {
      return await this.client.paginate<RunData>(`${this.repoPath(ref)}/actions/runs`, { head_sha: sha }, { maxItems: MAX_LIST, signal, pick: (d) => ((d as { workflow_runs?: unknown[] } | null)?.workflow_runs ?? []) });
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 404 || status === 405 || status === 501) return [];
      throw error;
    }
  }

  /**
   * Ende des Logs eines Laufs: `run:<id>` (alle fehlgeschlagenen Jobs, sonst alle) oder `status:<lauf-nummer>:<job-index>:<sha>` (der Job,
   * auf den der Commit-Status zeigt; die API-Lauf-ID wird über die Läufe zur SHA aufgelöst). Das ältere Format `status:<lauf>:<job>` gilt als API-ID. Braucht die Actions-Schnittstelle der Instanz; ohne sie wirft es eine klare Meldung.
   */
  async getCheckLog(repoUrl: string, checkId: string, opts: { maxBytes: number }): Promise<string> {
    const ref = this.ref(repoUrl);
    const run = /^run:(\d{1,12})$/.exec(checkId);
    const status = /^status:(\d{1,12}):(\d{1,6})(?::([0-9a-f]{40,64}))?$/i.exec(checkId);
    if (!run && !status) throw new ScmError("Gitea: Für diesen Eintrag gibt es kein Log (nur Actions-Läufe)");
    let runId = Number((run ?? status)?.[1]);
    const maxBytes = Math.max(1, Math.floor(opts.maxBytes));
    const token = await this.client.token();
    try {
      return await this.client.call("Log abrufen", async (signal) => {
        if (status?.[3] !== undefined) {
          const runs = await this.runsForSha(ref, status[3], signal);
          const number = Number(status[1]);
          const hit = runs.find((r) => r.run_number === number || r.index_in_repo === number) ?? (runs.length === 1 ? runs[0] : undefined);
          if (!hit) throw new ScmError(`Gitea: Zu diesem Status (Lauf ${number}) wurde kein Actions-Lauf für den Commit gefunden; das Log ist nicht abrufbar`);
          runId = hit.id;
        }
        const res = await this.client.get<{ jobs?: { id: number; name?: string; conclusion?: string | null }[] }>(`${this.repoPath(ref)}/actions/runs/${runId}/jobs`, undefined, signal);
        const jobs = res.data?.jobs ?? [];
        const chosen = status ? jobs.slice(Number(status[2]), Number(status[2]) + 1) : jobs.some((j) => j.conclusion === "failure") ? jobs.filter((j) => j.conclusion === "failure") : jobs;
        if (chosen.length === 0) throw new ScmError("Gitea: Kein Job zu diesem Lauf gefunden");
        const parts: string[] = [];
        for (const job of chosen.slice(0, MAX_LOG_JOBS)) {
          const log = await this.client.tailText(`${this.repoPath(ref)}/actions/jobs/${job.id}/logs`, maxBytes, signal);
          let text = log.text;
          // Eine angeschnittene erste Zeile ist unvollständig.
          if (log.cut) text = text.slice(text.indexOf("\n") + 1);
          parts.push(chosen.length > 1 ? `== ${job.name ?? job.id} ==\n${text}` : text);
        }
        const joined = stripAnsi(scrub(parts.join("\n"), token));
        const bytes = Buffer.from(joined);
        return bytes.length <= maxBytes ? joined : bytes.subarray(bytes.length - maxBytes).toString("utf8").replace(/^\uFFFD+/, "");
      });
    } catch (error) {
      if (error instanceof ScmError && (error.status === 404 || error.status === 405 || error.status === 501)) {
        throw new ScmError("Gitea: Das Log ist nicht abrufbar (die Instanz kennt die Actions-Schnittstelle für Logs nicht, oder der Lauf ist gelöscht)", error.status);
      }
      throw error;
    }
  }

  /** Fehlgeschlagene Actions-Läufe zum Kopf des PR neu starten (`POST …/actions/runs/{id}/rerun`). Ohne solchen Lauf passiert nichts. */
  async rerunFailedChecks(repoUrl: string, number: number): Promise<void> {
    const ref = this.ref(repoUrl);
    await this.rerunFailed(ref, async (signal) => (await this.getPull(ref, number, signal)).head.sha);
  }

  /** Zusatz außerhalb des SDK (siehe inbox/2026-12-14-rerun-commit-checks.md): fehlgeschlagene Actions-Läufe zu genau diesem Commit neu starten */
  async rerunCommitChecks(repoUrl: string, sha: string): Promise<number> {
    return await this.rerunFailed(this.ref(repoUrl), async () => sha);
  }

  private async rerunFailed(ref: RepoRef, headOf: (signal: AbortSignal) => Promise<string>): Promise<number> {
    try {
      return await this.client.call("CI neu starten", async (signal) => {
        const head = await headOf(signal);
        const runs = (await this.runsForSha(ref, head, signal)).filter((r) => r.status === "completed" && r.conclusion === "failure");
        for (const run of runs) await this.client.json("POST", `${this.repoPath(ref)}/actions/runs/${run.id}/rerun`, { signal });
        return runs.length;
      });
    } catch (error) {
      if (error instanceof ScmError && (error.status === 404 || error.status === 405 || error.status === 501)) {
        throw new ScmError("Gitea: Der Neustart ist nicht möglich (die Instanz kennt den Neustart von Läufen nicht)", error.status);
      }
      throw error;
    }
  }

  // ---- Merge ---------------------------------------------------------------------

  /**
   * Squash-Merge. Gitea prüft den erwarteten Kopf selbst (`head_commit_id`); vorher wird er zusätzlich gelesen, damit ein geänderter
   * Kopf auch bei älteren Versionen nie gemergt wird. Der Merge-Commit steht erst im PR danach (`merge_commit_sha`).
   */
  async mergePullRequest(repoUrl: string, number: number, opts: { method: "squash"; expectedHeadSha: string; title?: string }): Promise<{ sha: string }> {
    const ref = this.ref(repoUrl);
    const token = await this.client.token();
    try {
      return await this.client.call("Pull Request mergen", async (signal) => {
        const pr = await this.getPull(ref, number, signal);
        if (pr.head.sha !== opts.expectedHeadSha) throw new ScmError("Gitea: Pull Request mergen nicht möglich (HTTP 409): der Kopf des Pull Requests hat sich geändert", 409);
        await this.client.json("POST", `${this.repoPath(ref)}/pulls/${number}/merge`, {
          body: { Do: "squash", head_commit_id: opts.expectedHeadSha, delete_branch_after_merge: false, ...(opts.title === undefined ? {} : { MergeTitleField: opts.title }) },
          signal,
        });
        const merged = await this.getPull(ref, number, signal);
        if (merged.merged !== true || typeof merged.merge_commit_sha !== "string" || merged.merge_commit_sha === "") throw new ScmError("Gitea: Pull Request mergen: Gitea meldet keinen Merge");
        return { sha: merged.merge_commit_sha };
      });
    } catch (error) {
      if (!(error instanceof ScmError)) throw error;
      const why: Readonly<Record<number, string>> = {
        403: "dem Token fehlt die Berechtigung (Repository „Lesen und Schreiben“) oder der Branch ist geschützt",
        405: "der Pull Request ist nicht mergebar (Schutzregeln des Branches, fehlende Freigabe oder Checks)",
        409: "der Kopf des Pull Requests hat sich geändert, oder es gibt Konflikte",
        422: "der Merge wurde abgelehnt (ungültige Anfrage)",
      };
      const reason = error.status === undefined ? undefined : why[error.status];
      if (reason === undefined || error.message.includes("nicht möglich (HTTP")) throw error;
      throw new ScmError(scrub(`Gitea: Pull Request mergen nicht möglich (HTTP ${error.status}): ${reason}`, token), error.status);
    }
  }

  /** Geänderte Dateien eines PR, höchstens `MAX_PR_FILES`. Bei Umbenennungen auch der alte Pfad. */
  async listPullRequestFiles(repoUrl: string, number: number): Promise<string[]> {
    const ref = this.ref(repoUrl);
    return this.client.call("Dateien des Pull Requests abfragen", async (signal) => {
      const items = await this.client.paginate<{ filename: string; status?: string; previous_filename?: string }>(`${this.repoPath(ref)}/pulls/${number}/files`, {}, { maxItems: MAX_PR_FILES, signal });
      const files: string[] = [];
      for (const f of items) {
        files.push(f.filename);
        if (f.status === "renamed" && typeof f.previous_filename === "string" && f.previous_filename !== "") files.push(f.previous_filename);
      }
      return files.slice(0, MAX_PR_FILES);
    });
  }

  // ---- Sicherungs-Branches aufräumen (Entscheidung 0031) ---------------------------

  /** Löscht den Branch; nur `quine-wip/*`. Ein fehlender Branch (404/422) gilt als gelöscht. */
  async deleteBranch(repoUrl: string, branch: string): Promise<void> {
    const ref = this.ref(repoUrl);
    assertWipBranch(branch);
    try {
      await this.client.call("Branch löschen", async (signal) => {
        await this.client.json("DELETE", `${this.repoPath(ref)}/branches/${encodePath(branch)}`, { signal });
      });
    } catch (error) {
      if (error instanceof ScmError && (error.status === 404 || error.status === 422)) return;
      throw error;
    }
  }

  /** Branches mit dem Präfix `quine-wip/` (höchstens `MAX_BRANCHES`) mit dem Datum des letzten Commits. Gitea kennt keinen Präfixfilter: es wird hier gefiltert. */
  async listBranches(repoUrl: string, prefix: string): Promise<{ name: string; committedAt?: string }[]> {
    const ref = this.ref(repoUrl);
    if (prefix !== WIP_PREFIX) throw new ScmError(`Gitea: Branches auflisten nur mit dem Präfix ${WIP_PREFIX}`);
    return this.client.call("Branches abfragen", async (signal) => {
      const all = await this.client.paginate<{ name: string; commit?: { timestamp?: string } }>(`${this.repoPath(ref)}/branches`, {}, { maxItems: 20 * MAX_BRANCHES, signal });
      const out: { name: string; committedAt?: string }[] = [];
      for (const b of all) {
        if (!b.name.startsWith(prefix)) continue;
        const date = b.commit?.timestamp;
        out.push({ name: b.name, ...(typeof date === "string" && !Number.isNaN(Date.parse(date)) ? { committedAt: date } : {}) });
        if (out.length >= MAX_BRANCHES) break;
      }
      return out;
    });
  }

  // ---- Zusatzmethoden außerhalb des SDK (wie beim GitHub-Plugin) ------------------------

  /** Kopf eines Branches; ohne `branch` der Standard-Branch des Repos. Ein unbekannter Branch oder ein Fehler der API wirft. */
  async getBranchHead(repoUrl: string, branch?: string): Promise<{ sha: string }> {
    const ref = this.ref(repoUrl);
    if (branch !== undefined && (branch === "" || branch.length > 250 || /[\u0000-\u001f\u007f]/.test(branch))) throw new ScmError("Gitea: ungültiger Branch-Name");
    return this.client.call("Kopf des Branches abfragen", async (signal) => {
      const name = branch ?? (await this.client.get<{ default_branch: string }>(this.repoPath(ref), undefined, signal)).data.default_branch;
      const sha = (await this.client.get<{ commit: { id: string } }>(`${this.repoPath(ref)}/branches/${encodePath(name)}`, undefined, signal)).data.commit.id;
      if (!SHA.test(sha)) throw new ScmError("Gitea: ungültige Commit-ID im Branch");
      return { sha };
    });
  }

  /**
   * Vergleicht `sha` (z. B. der deployte Stand) mit dem Basis-Branch und liefert die Commits seitdem samt der PRs (höchstens
   * `MAX_COMPARE_COMMITS` Commits, `MAX_COMPARE_PULLS` PRs; Texte gekürzt). Gitea liefert keinen Status: er ergibt sich aus dem Vergleich in beide Richtungen.
   */
  async compareToBase(repoUrl: string, sha: string, base: string): Promise<BaseComparison> {
    const ref = this.ref(repoUrl);
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new ScmError("Gitea: ungültige Commit-ID für den Vergleich");
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(base) || base.includes("..")) throw new ScmError("Gitea: ungültiger Branch-Name für den Vergleich");
    return this.client.call("Stand mit dem Basis-Branch vergleichen", async (signal) => {
      type Compare = { total_commits?: number; commits?: { sha: string; commit?: { message?: string } }[] };
      const forward = (await this.client.get<Compare>(`${this.repoPath(ref)}/compare/${encodePath(sha)}...${encodePath(base)}`, undefined, signal)).data;
      const backward = (await this.client.get<Compare>(`${this.repoPath(ref)}/compare/${encodePath(base)}...${encodePath(sha)}`, undefined, signal)).data;
      const aheadBy = forward.total_commits ?? forward.commits?.length ?? 0;
      const behindBy = backward.total_commits ?? backward.commits?.length ?? 0;
      const status: BaseComparison["status"] = aheadBy === 0 && behindBy === 0 ? "identical" : behindBy === 0 ? "ahead" : aheadBy === 0 ? "behind" : "diverged";
      const commits: BaseComparison["commits"] = (forward.commits ?? []).slice(0, MAX_COMPARE_COMMITS).map((c) => {
        const message = c.commit?.message ?? "";
        const number = pullNumberOf(message);
        return { sha: c.sha, message: firstLine(message).slice(0, 200), ...(number === undefined ? {} : { pullNumber: number }) };
      });
      const baseSha = (await this.client.get<{ commit: { id: string } }>(`${this.repoPath(ref)}/branches/${encodePath(base)}`, undefined, signal)).data.commit.id;
      const numbers = [...new Set(commits.flatMap((c) => (c.pullNumber === undefined ? [] : [c.pullNumber])))].reverse().slice(0, MAX_COMPARE_PULLS);
      const pulls: BaseComparison["pulls"] = [];
      for (const number of numbers) {
        try {
          const pr = (await this.client.get<{ title: string; html_url: string; body?: string | null }>(`${this.repoPath(ref)}/pulls/${number}`, undefined, signal)).data;
          pulls.push({ number, title: pr.title.slice(0, 300), url: pr.html_url, body: (pr.body ?? "").slice(0, MAX_COMPARE_BODY) });
        } catch (error) {
          // Ein einzelner nicht lesbarer PR bricht den Vergleich nicht ab; Limit und fehlendes Recht gelten aber für alle.
          const code = (error as { status?: number }).status;
          if (code !== 404 && code !== 410) throw error;
        }
      }
      return { status, aheadBy, baseSha, commits, pulls };
    });
  }
}
