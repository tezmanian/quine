import { Octokit } from "@octokit/rest";
import type { IsoDate, Logger, TaskStatus, TrackerIssue, TrackerProvider } from "@quine/plugin-sdk";
import { TrackerError, formatExternalId, parseExternalId, parseProject, type IssueRef, type RepoRef } from "./ref.js";

export const TOKEN_SECRET = "GITHUB_TOKEN";
export const STATUS_PREFIX = "quine:";
const REQUEST_TIMEOUT_MS = 30_000;
const LABEL_COLOR = "5319e7";

export interface GithubIssuesDeps {
  secrets: (name: string) => Promise<string | undefined>;
  log: Logger;
  /** Nur für Tests: andere `fetch`-Funktion */
  fetch?: typeof fetch;
  /** Nur für Tests und GitHub Enterprise: andere API-Adresse (Standard https://api.github.com) */
  apiUrl?: string;
}

/** Ersetzt das Token (und seine Base64-Form) in einem Text durch `***`. */
export function scrub(text: string, token: string | undefined): string {
  if (token === undefined || token === "") return text;
  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
  const plain = Buffer.from(token).toString("base64");
  return text.split(token).join("***").split(encoded).join("***").split(plain).join("***");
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
export function describeError(error: unknown, action: string, token: string | undefined): TrackerError {
  const e = error as RequestErrorLike;
  // Octokit macht aus Netzfehlern einen RequestError mit Status 500, aber ohne Antwort.
  if (typeof e.status !== "number" || e.response === undefined) {
    return new TrackerError(`GitHub: ${action} nicht möglich, die API ist nicht erreichbar (${scrub(firstLine(error instanceof Error ? error.message : String(error)), token)})`);
  }
  const data = e.response.data;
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
        ? " – dem Token fehlt die Berechtigung (nötig: Issues „Read and write“) oder das Limit der API ist erreicht"
        : e.status === 404
          ? " – Repo oder Issue nicht gefunden, oder das Token hat darauf keinen Zugriff"
          : "";
  const text = `GitHub: ${action} fehlgeschlagen (HTTP ${e.status}): ${firstLine(apiMessage)}${details ? ` (${details.slice(0, 300)})` : ""}${hint}`;
  return new TrackerError(scrub(text, token), e.status);
}

/** Text für Markdown-Linktitel: Zeichen mit Bedeutung maskieren, Zeilenumbrüche entfernen. */
function escapeMarkdown(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/[\\`*_{}[\]<>()#+\-.!|~&]/g, "\\$&");
}

function checkUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TrackerError("url ist keine gültige URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new TrackerError("url muss mit http oder https beginnen");
  // Klammern würden den Markdown-Link beenden.
  return parsed.href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

interface IssueData {
  number: number;
  html_url: string;
  title: string;
  body?: string | null;
  labels: (string | { name?: string | null })[];
  updated_at: string;
  pull_request?: unknown;
}

function labelNames(labels: IssueData["labels"]): string[] {
  return labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter((n) => n !== "");
}

/** GitHub Issues als Ticketsystem (`TrackerProvider`), Zugriff über Octokit mit dem Token aus `GITHUB_TOKEN`. */
export class GithubIssuesProvider implements TrackerProvider {
  readonly id = "github-issues";

  constructor(private readonly deps: GithubIssuesDeps) {}

  private async token(): Promise<string> {
    const token = await this.deps.secrets(TOKEN_SECRET);
    if (token === undefined || token === "") throw new TrackerError(`GitHub: Das Secret ${TOKEN_SECRET} ist nicht gesetzt (QUINE_DATA_DIR/.env)`);
    return token;
  }

  /** Octokit schreibt nie selbst auf die Konsole; alles geht auf Stufe `debug` ins Logging des Plugins, ohne Token. */
  private octokitLog(token: string): { debug: (m: string) => void; info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void } {
    const to = (level: "debug" | "warn") => (message: string): void => this.deps.log[level]("Octokit", { message: scrub(firstLine(String(message)), token) });
    return { debug: to("debug"), info: to("debug"), warn: to("debug"), error: to("debug") };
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

  /** Ruft die API auf; Fehler werden zu `TrackerError` ohne Token. */
  private async call<T>(action: string, fn: (octokit: Octokit, signal: AbortSignal) => Promise<T>): Promise<T> {
    const token = await this.token();
    try {
      return await fn(this.client(token), AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    } catch (error) {
      throw describeError(error, action, token);
    }
  }

  async listIssues(query: { project: string; label: string; since?: IsoDate }): Promise<TrackerIssue[]> {
    const ref = parseProject(query.project);
    if (query.label.trim() === "") throw new TrackerError("label darf nicht leer sein");
    return this.call("Issues abfragen", async (octokit, signal) => {
      // Die Seiten folgen dem next-Link; wegen der herausgefilterten Pull Requests sind sie oft kürzer als per_page.
      const items = await octokit.paginate(octokit.rest.issues.listForRepo, {
        ...ref,
        state: "open",
        labels: query.label,
        ...(query.since !== undefined ? { since: query.since } : {}),
        per_page: 100,
        request: { signal },
      });
      return (items as IssueData[])
        .filter((i) => i.pull_request === undefined || i.pull_request === null)
        .map((i) => ({ externalId: formatExternalId(ref, i.number), url: i.html_url, title: i.title, body: i.body ?? "", labels: labelNames(i.labels), updatedAt: i.updated_at }));
    });
  }

  async comment(externalId: string, body: string): Promise<void> {
    const ref = parseExternalId(externalId);
    await this.createComment(ref, body, "Kommentar schreiben");
  }

  async link(externalId: string, url: string, title: string): Promise<void> {
    const ref = parseExternalId(externalId);
    const safe = checkUrl(url);
    const text = escapeMarkdown(title);
    await this.createComment(ref, `[${text === "" ? "Link" : text}](${safe})`, "Link anlegen");
  }

  private async createComment(ref: IssueRef, body: string, action: string): Promise<void> {
    await this.call(action, async (octokit, signal) => {
      await octokit.rest.issues.createComment({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, body, request: { signal } });
    });
  }

  /**
   * Genau ein Label `quine:<status>`. Reihenfolge: Ziel-Label sicherstellen und setzen, erst dann die alten entfernen;
   * bei einem Abbruch stehen so höchstens zwei Labels, nie keines, und eine Wiederholung stellt den Zustand her.
   * Geschlossene Issues werden bei anderen Status nicht wieder geöffnet.
   */
  async setStatus(externalId: string, status: TaskStatus): Promise<void> {
    const ref = parseExternalId(externalId);
    const target = `${STATUS_PREFIX}${status}`;
    await this.call("Status setzen", async (octokit, signal) => {
      const base = { owner: ref.owner, repo: ref.repo };
      const issue = await octokit.rest.issues.get({ ...base, issue_number: ref.number, request: { signal } });
      const current = labelNames(issue.data.labels as IssueData["labels"]);
      if (!current.includes(target)) {
        await this.ensureLabel(octokit, base, target, signal);
        await octokit.rest.issues.addLabels({ ...base, issue_number: ref.number, labels: [target], request: { signal } });
      }
      for (const name of current.filter((n) => n.startsWith(STATUS_PREFIX) && n !== target)) {
        try {
          await octokit.rest.issues.removeLabel({ ...base, issue_number: ref.number, name, request: { signal } });
        } catch (error) {
          if ((error as RequestErrorLike).status !== 404) throw error; // schon entfernt
        }
      }
      if (status === "done" || status === "cancelled") {
        if (issue.data.state !== "closed") {
          await octokit.rest.issues.update({ ...base, issue_number: ref.number, state: "closed", state_reason: status === "done" ? "completed" : "not_planned", request: { signal } });
        }
      }
    });
  }

  private async ensureLabel(octokit: Octokit, base: RepoRef, name: string, signal: AbortSignal): Promise<void> {
    try {
      await octokit.rest.issues.getLabel({ ...base, name, request: { signal } });
      return;
    } catch (error) {
      if ((error as RequestErrorLike).status !== 404) throw error;
    }
    try {
      await octokit.rest.issues.createLabel({ ...base, name, color: LABEL_COLOR, description: "Status in der Quine", request: { signal } });
    } catch (error) {
      // 422 already_exists: ein anderer Lauf war schneller
      const e = error as RequestErrorLike;
      const errors = e.response?.data?.errors;
      const exists = e.status === 422 && Array.isArray(errors) && errors.some((x) => (x as { code?: unknown })?.code === "already_exists");
      if (!exists) throw error;
    }
  }
}
