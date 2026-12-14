import type { CheckRun, IsoDate, Logger, PullRequest, ReviewFeedback, ScmProvider } from "@quine/plugin-sdk";
import { GitLabClient, baseOf, firstLine, scrub } from "./client.js";
import { ScmError, parseRepoUrl, type RepoRef } from "./repo.js";

export { scrub } from "./client.js";

export const TOKEN_SECRET = "GITLAB_TOKEN";
export const DEFAULT_BASE = "main";
/** Höchstzahl Dateien eines MR (Entscheidung 0030). */
export const MAX_PR_FILES = 3000;
/** Höchstzahl Branches, die `listBranches` liefert. */
export const MAX_BRANCHES = 1000;
export const MAX_COMPARE_COMMITS = 250;
export const MAX_COMPARE_PULLS = 50;
export const MAX_COMPARE_BODY = 4000;
/** Höchstzahl Einträge je Liste bei Diskussionen, Pipelines und Jobs. */
const MAX_LIST = 500;
/** Mehr Pipelines (je Ref und Quelle die neueste) und mehr Jobs eines Laufs liest `getCheckLog` bzw. `getChecks` nicht. */
const MAX_PIPELINES = 10;
const MAX_LOG_JOBS = 10;
/** Mindest-Rolle für Beiträge im Review: Developer (30), Maintainer (40), Owner (50). */
const MIN_ACCESS_LEVEL = 30;
/** Wie oft und wie lange `getPullRequest` nachfragt, solange GitLab die Mergebarkeit noch berechnet. */
const RECHECKS = 3;
const RECHECK_DELAY_MS = 700;

/** Sicherungs-Branches des Workers (Entscheidung 0031); nur diese darf das Plugin löschen. */
export const WIP_PREFIX = "quine-wip/";
const WIP_BRANCH = /^quine-wip\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const SHA = /^[0-9a-f]{40,64}$/i;

const RIGHTS = "persönliches Token oder Projekt-Token mit dem Scope api und der Rolle Developer (oder höher) im Projekt";

function assertWipBranch(branch: string): void {
  if (!WIP_BRANCH.test(branch)) throw new ScmError("GitLab: Branch löschen nur für quine-wip/<Aufgabe> (ungültiger Branch-Name)");
}

/** Entfernt ANSI-Escape-Sequenzen (Farben, Cursor, OSC) und die Abschnittsmarken von GitLab-Job-Logs aus einem Text. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "") // OSC
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\u001b[@-Z\\-_]/g, "") // übrige 2-Zeichen-Sequenzen
    .replace(/section_(?:start|end):\d+:[A-Za-z0-9_.-]+(?:\[[^\]\r\n]*\])?\r?/g, ""); // GitLab-Abschnittsmarken
}

/** MR-Nummer aus einer Commit-Nachricht („… See merge request group/projekt!123“ im Merge-Commit, „Titel (!123)“ in der ersten Zeile). */
export function pullNumberOf(message: string): number | undefined {
  const first = message.split("\n", 1)[0] ?? "";
  const m = /\(!(\d{1,9})\)\s*$/.exec(first) ?? /(?:^|\n)See merge request \S*!(\d{1,9})\s*$/m.exec(message);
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

export interface GitLabDeps {
  secrets: (name: string) => Promise<string | undefined>;
  log: Logger;
  /** Basis-Adresse der Instanz (Konfiguration `baseUrl`); fehlt sie, schlägt jeder Aufruf mit klarer Meldung fehl. */
  baseUrl?: unknown;
  /** Eigenes CA-Zertifikat (PEM) für selbst betriebene Instanzen */
  caFile?: string | undefined;
  /** Nur für Tests: andere `fetch`-Funktion */
  fetch?: typeof fetch;
  /** Nur für Tests: Wartezeit, solange GitLab die Mergebarkeit berechnet */
  sleep?: (ms: number) => Promise<void>;
}

interface MrData {
  iid: number;
  web_url: string;
  state: string;
  title?: string;
  description?: string | null;
  sha?: string | null;
  source_branch?: string;
  target_branch?: string;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  has_conflicts?: boolean | null;
  merge_status?: string | null;
  detailed_merge_status?: string | null;
}

/**
 * Mergebarkeit im Sinne des SDK: `false` nur bei Konflikten, `undefined` solange GitLab rechnet (oder ein Rebase nötig ist, was nichts
 * über Konflikte sagt). Andere Sperren (Pipeline läuft, Diskussionen offen, Draft) sind keine Konflikte: `true`.
 */
function mergeableOf(data: MrData): boolean | undefined {
  const detailed = data.detailed_merge_status;
  if (data.has_conflicts === true || detailed === "conflict" || data.merge_status === "cannot_be_merged") return false;
  if (typeof detailed === "string" && detailed !== "") {
    if (detailed === "checking" || detailed === "unchecked" || detailed === "preparing" || detailed === "need_rebase") return undefined;
    return true;
  }
  if (data.merge_status === "can_be_merged") return true;
  return undefined;
}

function isChecking(data: MrData): boolean {
  const d = data.detailed_merge_status;
  return d === "checking" || d === "unchecked" || d === "preparing" || ((d === undefined || d === null) && (data.merge_status === "checking" || data.merge_status === "unchecked"));
}

function toPullRequest(data: MrData): PullRequest {
  const merged = data.state === "merged" || (typeof data.merged_at === "string" && data.merged_at !== "");
  // „locked“: GitLab führt den Merge gerade aus; das gilt noch als offen.
  const open = data.state === "opened" || data.state === "locked";
  const pr: PullRequest = { number: data.iid, url: data.web_url, state: merged ? "merged" : open ? "open" : "closed" };
  if (pr.state === "open") {
    const mergeable = mergeableOf(data);
    if (mergeable !== undefined) pr.mergeable = mergeable;
  }
  return pr;
}

const JOB_CONCLUSIONS: Readonly<Record<string, NonNullable<CheckRun["conclusion"]>>> = {
  success: "success",
  failed: "failure",
  canceled: "cancelled",
  canceling: "cancelled",
  skipped: "skipped",
};

interface JobData {
  id: number;
  name?: string;
  stage?: string;
  status?: string;
  allow_failure?: boolean;
  web_url?: string | null;
}

interface PipelineData {
  id: number;
  status?: string;
  ref?: string;
  source?: string;
  sha?: string;
  web_url?: string | null;
}

/** Ein Job oder eine Pipeline als Lauf. `manual` heißt: wartet auf einen Klick, das Ergebnis steht noch aus. */
function toCheck(id: string, name: string, status: string | undefined, allowFailure: boolean, url: string | null | undefined): CheckRun {
  const s = status ?? "";
  let run: { status: CheckRun["status"]; conclusion?: CheckRun["conclusion"] };
  if (s === "running") run = { status: "in_progress" };
  else if (s === "manual") run = { status: "completed", conclusion: allowFailure ? "neutral" : "action_required" };
  else if (s in JOB_CONCLUSIONS) {
    // Ein fehlgeschlagener Job mit `allow_failure` blockiert die Pipeline nicht: kein Fehler.
    const conclusion = s === "failed" && allowFailure ? "neutral" : JOB_CONCLUSIONS[s];
    run = { status: "completed", ...(conclusion ? { conclusion } : {}) };
  } else run = { status: "queued" };
  return { id, name, ...run, ...(url ? { url } : {}) };
}

/** GitLab als Repo-Hoster (`ScmProvider`), Zugriff über die REST-API (`/api/v4`) mit dem Token aus `GITLAB_TOKEN`. Ein Pull Request ist ein Merge Request. */
export class GitLabProvider implements ScmProvider {
  readonly id = "gitlab";
  private readonly client: GitLabClient;
  private warnedTrust = false;

  constructor(private readonly deps: GitLabDeps) {
    this.client = new GitLabClient({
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

  /** `/projects/<namespace%2Fprojekt>`; die Projekt-ID ist der URL-kodierte Pfad. */
  private repoPath(ref: RepoRef): string {
    return `/projects/${encodeURIComponent(ref.path)}`;
  }

  private mrPath(ref: RepoRef, number: number): string {
    if (!Number.isInteger(number) || number < 1) throw new ScmError("GitLab: ungültige Merge-Request-Nummer");
    return `${this.repoPath(ref)}/merge_requests/${number}`;
  }

  async cloneUrl(repoUrl: string): Promise<string> {
    const { path } = this.ref(repoUrl);
    return `${baseOf(this.client.baseUrl)}/${path}.git`;
  }

  async gitAuth(repoUrl: string): Promise<{ env: Record<string, string> }> {
    this.ref(repoUrl);
    const token = await this.client.token();
    const basic = Buffer.from(`oauth2:${token}`).toString("base64");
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
      return await this.client.call("Merge Request öffnen", async (signal) => {
        const res = await this.client.json<MrData>("POST", `${this.repoPath(ref)}/merge_requests`, {
          body: { source_branch: input.branch, target_branch: input.base, title: input.title, description: input.body, remove_source_branch: false },
          signal,
        });
        return toPullRequest(res.data);
      });
    } catch (error) {
      // Gibt es für diesen Branch schon einen offenen MR (GitLab: 409, je Version auch 422), wird er weiterbenutzt.
      if (error instanceof ScmError && (error.status === 409 || error.status === 422)) {
        const existing = await this.findOpen(ref, input.branch, input.base).catch(() => undefined);
        if (existing) return existing;
      }
      throw error;
    }
  }

  private findOpen(ref: RepoRef, branch: string, base: string): Promise<PullRequest | undefined> {
    return this.client.call("Merge Requests suchen", async (signal) => {
      const items = await this.client.paginate<MrData>(`${this.repoPath(ref)}/merge_requests`, { state: "opened", source_branch: branch, target_branch: base }, { maxItems: MAX_LIST, signal });
      const found = items.find((m) => m.source_branch === branch && (m.target_branch === undefined || m.target_branch === base));
      return found ? toPullRequest(found) : undefined;
    });
  }

  private getMr(ref: RepoRef, number: number, signal: AbortSignal, recheck = false): Promise<MrData> {
    return this.client.get<MrData>(this.mrPath(ref, number), recheck ? { with_merge_status_recheck: "true" } : undefined, signal).then((r) => r.data);
  }

  async getPullRequest(repoUrl: string, number: number): Promise<PullRequest> {
    const ref = this.ref(repoUrl);
    return this.client.call("Merge Request abfragen", async (signal) => {
      let data = await this.getMr(ref, number, signal);
      // GitLab berechnet die Mergebarkeit nachträglich; ein paar Mal nachfragen, dann bleibt `mergeable` unbekannt.
      for (let i = 0; i < RECHECKS && (data.state === "opened" || data.state === "locked") && isChecking(data); i++) {
        await (this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(RECHECK_DELAY_MS);
        data = await this.getMr(ref, number, signal, true);
      }
      return toPullRequest(data);
    });
  }

  async comment(repoUrl: string, number: number, body: string): Promise<void> {
    const ref = this.ref(repoUrl);
    await this.client.call("Kommentar schreiben", async (signal) => {
      await this.client.json("POST", `${this.mrPath(ref, number)}/notes`, { body: { body }, signal });
    });
  }

  // ---- Review ----------------------------------------------------------------

  /**
   * Darf ein Konto mitreden? GitLab Free kennt kein `author_association`: wer im Projekt (auch geerbt über Gruppen) mindestens
   * Developer ist, zählt. Nicht prüfbar (z. B. dem Token fehlt das Recht): das Konto gilt nicht als berechtigt, einmal eine Warnung.
   */
  private async trusted(ref: RepoRef, user: { id?: number; username?: string }, cache: Map<number, boolean>, signal: AbortSignal): Promise<boolean> {
    const id = user.id;
    if (typeof id !== "number") return false;
    const known = cache.get(id);
    if (known !== undefined) return known;
    let ok = false;
    try {
      const res = await this.client.get<{ access_level?: number; state?: string }>(`${this.repoPath(ref)}/members/all/${id}`, undefined, signal);
      ok = typeof res.data?.access_level === "number" && res.data.access_level >= MIN_ACCESS_LEVEL && (res.data.state === undefined || res.data.state === "active");
    } catch (error) {
      // 404: kein Mitglied. Alles andere: nicht prüfbar.
      if ((error as { status?: number }).status !== 404 && !this.warnedTrust) {
        this.warnedTrust = true;
        this.deps.log.warn("GitLab: Rolle eines Review-Kontos nicht prüfbar, Beiträge werden ausgelassen", { reason: String((error as Error).message).slice(0, 100) });
      }
    }
    cache.set(id, ok);
    return ok;
  }

  /**
   * Diskussionen eines MR (Zeilen-Kommentare und Kommentare der Unterhaltung); System-Notizen („hat gemergt“, „approved“) entfallen. Nur
   * Beiträge von Konten mit mindestens der Rolle Developer. Ids: `<diskussion>:<notiz>` bei Zeilen-Kommentaren, `note:<notiz>` sonst.
   * GitLab Free kennt keine Reviews mit Urteil (`state`): alle Beiträge sind `kind: "comment"`.
   */
  async listReviewFeedback(repoUrl: string, number: number, opts?: { since?: IsoDate }): Promise<ReviewFeedback[]> {
    const ref = this.ref(repoUrl);
    const since = opts?.since === undefined ? undefined : Date.parse(opts.since);
    return this.client.call("Diskussionen abfragen", async (signal) => {
      type Note = {
        id: number;
        type?: string | null;
        body?: string;
        system?: boolean;
        author?: { id?: number; username?: string } | null;
        created_at?: string;
        position?: { new_path?: string; old_path?: string; new_line?: number | null; old_line?: number | null } | null;
      };
      const discussions = await this.client.paginate<{ id: string; notes?: Note[] }>(`${this.mrPath(ref, number)}/discussions`, {}, { maxItems: MAX_LIST, signal });
      const cache = new Map<number, boolean>();
      const out: ReviewFeedback[] = [];
      for (const d of discussions) {
        for (const n of d.notes ?? []) {
          const login = n.author?.username;
          if (n.system === true || !login || !n.created_at) continue;
          if (since !== undefined && !(Date.parse(n.created_at) >= since)) continue;
          if (!(await this.trusted(ref, n.author ?? {}, cache, signal))) continue;
          const pos = n.type === "DiffNote" ? n.position : undefined;
          const path = pos?.new_path ?? pos?.old_path;
          const line = [pos?.new_line, pos?.old_line].find((x): x is number => typeof x === "number" && x > 0);
          out.push({
            id: pos ? `${d.id}:${n.id}` : `note:${n.id}`,
            author: login,
            kind: "comment",
            body: n.body ?? "",
            ...(path ? { path } : {}),
            ...(line !== undefined ? { line } : {}),
            createdAt: n.created_at,
          });
        }
      }
      return out;
    });
  }

  // ---- CI ----------------------------------------------------------------------

  async getChecks(repoUrl: string, number: number): Promise<{ headSha: string; runs: CheckRun[] }> {
    const ref = this.ref(repoUrl);
    return this.client.call("CI-Läufe abfragen", async (signal) => {
      const headSha = (await this.getMr(ref, number, signal)).sha;
      if (typeof headSha !== "string" || !SHA.test(headSha)) throw new ScmError("GitLab: Der Merge Request hat keinen Kopf-Commit (noch keine Commits?)");
      return { headSha, runs: await this.checksForSha(ref, headSha, signal) };
    });
  }

  async getCommitChecks(repoUrl: string, sha: string): Promise<CheckRun[]> {
    const ref = this.ref(repoUrl);
    if (!SHA.test(sha)) throw new ScmError("GitLab: ungültige Commit-ID");
    return this.client.call("CI-Läufe des Commits abfragen", (signal) => this.checksForSha(ref, sha, signal));
  }

  /** Je Ref und Quelle die neueste Pipeline des Commits (ältere Läufe sind überholt), höchstens `MAX_PIPELINES`. */
  private async latestPipelines(ref: RepoRef, sha: string, signal: AbortSignal): Promise<PipelineData[]> {
    const all = await this.client.paginate<PipelineData>(`${this.repoPath(ref)}/pipelines`, { sha }, { maxItems: MAX_LIST, signal });
    const latest = new Map<string, PipelineData>();
    for (const p of all) {
      const key = `${p.ref ?? ""}|${p.source ?? ""}`;
      const have = latest.get(key);
      if (!have || p.id > have.id) latest.set(key, p);
    }
    return [...latest.values()].sort((a, b) => b.id - a.id).slice(0, MAX_PIPELINES);
  }

  /**
   * Pipelines des Commits mit ihren Jobs: jeder Job ist ein Lauf (`job:<id>`). Hat eine Pipeline keine Jobs (z. B. Konfigurationsfehler),
   * steht die Pipeline selbst als Lauf da (`pipeline:<id>`). Ohne Pipeline (keine CI eingerichtet) ist die Liste leer.
   */
  private async checksForSha(ref: RepoRef, sha: string, signal: AbortSignal): Promise<CheckRun[]> {
    const runs: CheckRun[] = [];
    for (const p of await this.latestPipelines(ref, sha, signal)) {
      const jobs = await this.client.paginate<JobData>(`${this.repoPath(ref)}/pipelines/${p.id}/jobs`, {}, { maxItems: MAX_LIST, signal });
      if (jobs.length === 0) runs.push(toCheck(`pipeline:${p.id}`, `Pipeline #${p.id}`, p.status, false, p.web_url));
      for (const j of jobs) runs.push(toCheck(`job:${j.id}`, j.name ?? `Job ${j.id}`, j.status, j.allow_failure === true, j.web_url));
    }
    return runs;
  }

  /**
   * Ende des Logs: `job:<id>` (ein Job) oder `pipeline:<id>` (alle fehlgeschlagenen Jobs der Pipeline, sonst alle). Nur das Ende bis
   * `maxBytes`, ohne ANSI-Folgen und ohne Token.
   */
  async getCheckLog(repoUrl: string, checkId: string, opts: { maxBytes: number }): Promise<string> {
    const ref = this.ref(repoUrl);
    const job = /^job:(\d{1,12})$/.exec(checkId);
    const pipeline = /^pipeline:(\d{1,12})$/.exec(checkId);
    if (!job && !pipeline) throw new ScmError("GitLab: Für diesen Eintrag gibt es kein Log (nur Jobs und Pipelines)");
    const maxBytes = Math.max(1, Math.floor(opts.maxBytes));
    const token = await this.client.token();
    try {
      return await this.client.call("Log abrufen", async (signal) => {
        let jobs: { id: number; name?: string; status?: string }[];
        if (job) jobs = [{ id: Number(job[1]) }];
        else {
          const all = await this.client.paginate<JobData>(`${this.repoPath(ref)}/pipelines/${Number(pipeline?.[1])}/jobs`, {}, { maxItems: MAX_LIST, signal });
          jobs = all.some((j) => j.status === "failed") ? all.filter((j) => j.status === "failed") : all;
          if (jobs.length === 0) throw new ScmError("GitLab: Keine Jobs zu dieser Pipeline gefunden");
        }
        const parts: string[] = [];
        for (const j of jobs.slice(0, MAX_LOG_JOBS)) {
          const log = await this.client.tailText(`${this.repoPath(ref)}/jobs/${j.id}/trace`, maxBytes, signal);
          let text = log.text;
          // Eine angeschnittene erste Zeile ist unvollständig.
          if (log.cut) text = text.slice(text.indexOf("\n") + 1);
          parts.push(jobs.length > 1 ? `== ${j.name ?? j.id} ==\n${text}` : text);
        }
        const joined = stripAnsi(scrub(parts.join("\n"), token));
        const bytes = Buffer.from(joined);
        return bytes.length <= maxBytes ? joined : bytes.subarray(bytes.length - maxBytes).toString("utf8").replace(/^�+/, "");
      });
    } catch (error) {
      if (error instanceof ScmError && error.status === 404) {
        throw new ScmError("GitLab: Das Log ist nicht abrufbar (Job oder Pipeline nicht gefunden, das Log ist gelöscht oder abgelaufen)", error.status);
      }
      throw error;
    }
  }

  /** Fehlgeschlagene Pipelines zum Kopf des MR neu starten (`POST /pipelines/{id}/retry`, nur die fehlgeschlagenen Jobs). Ohne solche Pipeline passiert nichts. */
  async rerunFailedChecks(repoUrl: string, number: number): Promise<void> {
    const ref = this.ref(repoUrl);
    await this.client.call("CI neu starten", async (signal) => {
      const head = (await this.getMr(ref, number, signal)).sha;
      if (typeof head !== "string" || !SHA.test(head)) return;
      for (const p of (await this.latestPipelines(ref, head, signal)).filter((x) => x.status === "failed")) {
        await this.client.json("POST", `${this.repoPath(ref)}/pipelines/${p.id}/retry`, { signal });
      }
    });
  }

  // ---- Merge ---------------------------------------------------------------------

  /**
   * Squash-Merge. GitLab prüft den erwarteten Kopf selbst (`sha`); vorher wird er zusätzlich gelesen, damit ein geänderter Kopf nie
   * gemergt wird. Der Commit auf dem Ziel-Branch steht in der Antwort (`merge_commit_sha`, bei Fast-Forward `squash_commit_sha`).
   */
  async mergePullRequest(repoUrl: string, number: number, opts: { method: "squash"; expectedHeadSha: string; title?: string }): Promise<{ sha: string }> {
    const ref = this.ref(repoUrl);
    const token = await this.client.token();
    try {
      return await this.client.call("Merge Request mergen", async (signal) => {
        const mr = await this.getMr(ref, number, signal);
        if (mr.sha !== opts.expectedHeadSha) throw new ScmError("GitLab: Merge Request mergen nicht möglich (HTTP 409): der Kopf des Merge Requests hat sich geändert", 409);
        const res = await this.client.json<MrData>("PUT", `${this.mrPath(ref, number)}/merge`, {
          body: {
            sha: opts.expectedHeadSha,
            squash: true,
            should_remove_source_branch: false,
            merge_when_pipeline_succeeds: false,
            ...(opts.title === undefined ? {} : { squash_commit_message: opts.title, merge_commit_message: opts.title }),
          },
          signal,
        });
        let merged = res.data;
        if (merged?.state !== "merged" || !(merged.merge_commit_sha || merged.squash_commit_sha)) merged = await this.getMr(ref, number, signal);
        const sha = merged.merge_commit_sha || merged.squash_commit_sha;
        if (merged.state !== "merged" || typeof sha !== "string" || sha === "") throw new ScmError("GitLab: Merge Request mergen: GitLab meldet keinen Merge");
        return { sha };
      });
    } catch (error) {
      if (!(error instanceof ScmError)) throw error;
      const why: Readonly<Record<number, string>> = {
        403: "dem Token fehlt die Berechtigung (Scope api, Rolle Developer) oder der Ziel-Branch ist geschützt",
        405: "der Merge Request ist nicht mergebar (Pipeline nicht erfolgreich, offene Diskussionen, Draft, fehlende Freigabe oder bereits geschlossen)",
        406: "der Merge Request hat Konflikte mit dem Ziel-Branch",
        409: "der Kopf des Merge Requests hat sich geändert",
        422: "der Merge wurde abgelehnt (ungültige Anfrage)",
      };
      const reason = error.status === undefined ? undefined : why[error.status];
      if (reason === undefined || error.message.includes("nicht möglich (HTTP")) throw error;
      throw new ScmError(scrub(`GitLab: Merge Request mergen nicht möglich (HTTP ${error.status}): ${reason}`, token), error.status);
    }
  }

  /** Geänderte Dateien eines MR, höchstens `MAX_PR_FILES`. Bei Umbenennungen auch der alte Pfad. */
  async listPullRequestFiles(repoUrl: string, number: number): Promise<string[]> {
    const ref = this.ref(repoUrl);
    type Change = { old_path?: string; new_path?: string; renamed_file?: boolean };
    return this.client.call("Dateien des Merge Requests abfragen", async (signal) => {
      let items: Change[];
      try {
        items = await this.client.paginate<Change>(`${this.mrPath(ref, number)}/diffs`, {}, { maxItems: MAX_PR_FILES, signal });
      } catch (error) {
        // Ältere Versionen (vor 15.7) kennen `/diffs` nicht; `/changes` liefert dort alles auf einmal.
        if ((error as { status?: number }).status !== 404) throw error;
        const res = await this.client.get<{ changes?: Change[] }>(`${this.mrPath(ref, number)}/changes`, undefined, signal);
        items = res.data?.changes ?? [];
      }
      const files: string[] = [];
      for (const f of items) {
        if (typeof f.new_path === "string" && f.new_path !== "") files.push(f.new_path);
        if (f.renamed_file === true && typeof f.old_path === "string" && f.old_path !== "") files.push(f.old_path);
      }
      return files.slice(0, MAX_PR_FILES);
    });
  }

  // ---- Sicherungs-Branches aufräumen (Entscheidung 0031) ---------------------------

  /** Löscht den Branch; nur `quine-wip/*`. Ein fehlender Branch (404) gilt als gelöscht. */
  async deleteBranch(repoUrl: string, branch: string): Promise<void> {
    const ref = this.ref(repoUrl);
    assertWipBranch(branch);
    try {
      await this.client.call("Branch löschen", async (signal) => {
        await this.client.json("DELETE", `${this.repoPath(ref)}/repository/branches/${encodeURIComponent(branch)}`, { signal });
      });
    } catch (error) {
      if (error instanceof ScmError && error.status === 404) return;
      throw error;
    }
  }

  /** Branches mit dem Präfix `quine-wip/` (höchstens `MAX_BRANCHES`) mit dem Datum des letzten Commits. Die Suche von GitLab ist unscharf: hier wird noch einmal gefiltert. */
  async listBranches(repoUrl: string, prefix: string): Promise<{ name: string; committedAt?: string }[]> {
    const ref = this.ref(repoUrl);
    if (prefix !== WIP_PREFIX) throw new ScmError(`GitLab: Branches auflisten nur mit dem Präfix ${WIP_PREFIX}`);
    return this.client.call("Branches abfragen", async (signal) => {
      const all = await this.client.paginate<{ name: string; commit?: { committed_date?: string } }>(`${this.repoPath(ref)}/repository/branches`, { search: `^${prefix}` }, { maxItems: 20 * MAX_BRANCHES, signal });
      const out: { name: string; committedAt?: string }[] = [];
      for (const b of all) {
        if (!b.name.startsWith(prefix)) continue;
        const date = b.commit?.committed_date;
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
    if (branch !== undefined && (branch === "" || branch.length > 250 || /[\u0000-\u001f\u007f]/.test(branch))) throw new ScmError("GitLab: ungültiger Branch-Name");
    return this.client.call("Kopf des Branches abfragen", async (signal) => {
      const name = branch ?? (await this.client.get<{ default_branch: string }>(this.repoPath(ref), undefined, signal)).data.default_branch;
      const sha = (await this.client.get<{ commit: { id: string } }>(`${this.repoPath(ref)}/repository/branches/${encodeURIComponent(name)}`, undefined, signal)).data.commit.id;
      if (!SHA.test(sha)) throw new ScmError("GitLab: ungültige Commit-ID im Branch");
      return { sha };
    });
  }

  /**
   * Vergleicht `sha` (z. B. der deployte Stand) mit dem Basis-Branch und liefert die Commits seitdem samt der MRs (höchstens
   * `MAX_COMPARE_COMMITS` Commits, `MAX_COMPARE_PULLS` MRs; Texte gekürzt). Der Status ergibt sich aus dem Vergleich in beide Richtungen.
   * Die MR-Nummer steht nur in der Commit-Nachricht (siehe `pullNumberOf`); Commits ohne diese Angabe haben keinen MR in der Liste.
   */
  async compareToBase(repoUrl: string, sha: string, base: string): Promise<BaseComparison> {
    const ref = this.ref(repoUrl);
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new ScmError("GitLab: ungültige Commit-ID für den Vergleich");
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(base) || base.includes("..")) throw new ScmError("GitLab: ungültiger Branch-Name für den Vergleich");
    return this.client.call("Stand mit dem Basis-Branch vergleichen", async (signal) => {
      type Compare = { commits?: { id: string; message?: string; title?: string; committed_date?: string }[] };
      const compare = async (from: string, to: string): Promise<Compare> => (await this.client.get<Compare>(`${this.repoPath(ref)}/repository/compare`, { from, to, straight: "false" }, signal)).data ?? {};
      const forward = await compare(sha, base);
      const backward = await compare(base, sha);
      const aheadBy = forward.commits?.length ?? 0;
      const behindBy = backward.commits?.length ?? 0;
      const status: BaseComparison["status"] = aheadBy === 0 && behindBy === 0 ? "identical" : behindBy === 0 ? "ahead" : aheadBy === 0 ? "behind" : "diverged";
      // Reihenfolge der Commits: älteste zuerst (wie bei den anderen Hostern), unabhängig davon, wie GitLab sie liefert.
      const list = [...(forward.commits ?? [])];
      const firstDate = Date.parse(list[0]?.committed_date ?? "");
      const lastDate = Date.parse(list[list.length - 1]?.committed_date ?? "");
      if (firstDate > lastDate) list.reverse();
      const commits: BaseComparison["commits"] = list.slice(0, MAX_COMPARE_COMMITS).map((c) => {
        const message = c.message ?? c.title ?? "";
        const number = pullNumberOf(message);
        return { sha: c.id, message: firstLine(message).slice(0, 200), ...(number === undefined ? {} : { pullNumber: number }) };
      });
      const baseSha = (await this.client.get<{ commit: { id: string } }>(`${this.repoPath(ref)}/repository/branches/${encodeURIComponent(base)}`, undefined, signal)).data.commit.id;
      const numbers = [...new Set(commits.flatMap((c) => (c.pullNumber === undefined ? [] : [c.pullNumber])))].reverse().slice(0, MAX_COMPARE_PULLS);
      const pulls: BaseComparison["pulls"] = [];
      for (const number of numbers) {
        try {
          const mr = (await this.client.get<{ title: string; web_url: string; description?: string | null }>(this.mrPath(ref, number), undefined, signal)).data;
          pulls.push({ number, title: mr.title.slice(0, 300), url: mr.web_url, body: (mr.description ?? "").slice(0, MAX_COMPARE_BODY) });
        } catch (error) {
          // Ein einzelner nicht lesbarer MR bricht den Vergleich nicht ab; Limit und fehlendes Recht gelten aber für alle.
          const code = (error as { status?: number }).status;
          if (code !== 404 && code !== 410) throw error;
        }
      }
      return { status, aheadBy, baseSha, commits, pulls };
    });
  }
}
