import { Octokit } from "@octokit/rest";
import type { Logger, PullRequest, ScmProvider } from "@quine/plugin-sdk";
import { ScmError, parseRepoUrl, type RepoRef } from "./repo.js";

export const TOKEN_SECRET = "GITHUB_TOKEN";
export const DEFAULT_BASE = "main";
const REQUEST_TIMEOUT_MS = 30_000;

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
        ? " – dem Token fehlt die Berechtigung (nötig: Contents und Pull requests je „Read and write“) oder das Limit der API ist erreicht"
        : e.status === 404
          ? " – Repo oder Pull Request nicht gefunden, oder das Token hat darauf keinen Zugriff"
          : "";
  const text = `GitHub: ${action} fehlgeschlagen (HTTP ${e.status}): ${firstLine(apiMessage)}${details ? ` (${details.slice(0, 300)})` : ""}${hint}`;
  return new ScmError(scrub(text, token), e.status);
}

function toPullRequest(data: { number: number; html_url: string; state: string; merged?: boolean | null; merged_at?: string | null }): PullRequest {
  const merged = data.merged === true || (data.merged_at !== null && data.merged_at !== undefined);
  return { number: data.number, url: data.html_url, state: merged ? "merged" : data.state === "open" ? "open" : "closed" };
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
}
