import { Octokit } from "@octokit/rest";
import type { IsoDate, Logger, TaskStatus, TrackerBlocker, TrackerComment, TrackerIssue, TrackerLabelEvent, TrackerProvider } from "@quine/plugin-sdk";
import { TrackerError, UnsupportedError, formatExternalId, parseExternalId, parseProject, type IssueRef, type RepoRef } from "./ref.js";

export const TOKEN_SECRET = "GITHUB_TOKEN";
export const STATUS_PREFIX = "quine:";
/** Schalter-Label „Aufgabe pausieren“: kein Status-Label, `setStatus` lässt es stehen (Quine setzt und entfernt es nie). */
export const PAUSE_LABEL = "quine:pause";
const REQUEST_TIMEOUT_MS = 30_000;
const LABEL_COLOR = "5319e7";

export interface GithubIssuesDeps {
  secrets: (name: string) => Promise<string | undefined>;
  log: Logger;
  /** Nur für Tests: andere `fetch`-Funktion */
  fetch?: typeof fetch;
  /** Nur für Tests und GitHub Enterprise: andere API-Adresse (Standard https://api.github.com) */
  apiUrl?: string;
  /** Logins, die per Label freigeben dürfen (Standard leer = jeder mit Label-Recht). Liest der Server aus der Konfiguration. */
  approvers?: readonly string[];
  /** Logins, die Quine Aufgaben geben dürfen (Standard leer = jeder mit Label-Recht). Der Server prüft das bei der Annahme. */
  requesters?: readonly string[];
}

/** Unsichtbare Markierung am Ende des PR-Link-Kommentars (die Aufgabe ist im Aufruf von `link` nicht bekannt). */
export const LINK_MARKER = "<!-- quine:pr -->";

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
        ? " – dem Token fehlt die Berechtigung (nötig: Issues „Read and write“, zum Lesen der Blocker „Issues: Read“) oder das Limit der API ist erreicht"
        : e.status === 404
          ? " – Repo oder Issue nicht gefunden, oder das Token hat darauf keinen Zugriff"
          : "";
  const text = `GitHub: ${action} fehlgeschlagen (HTTP ${e.status}): ${firstLine(apiMessage)}${details ? ` (${details.slice(0, 300)})` : ""}${hint}`;
  return new TrackerError(scrub(text, token), e.status);
}

/** Prüft eine Konfiguration aus GitHub-Logins: fehlt sie, ist die Liste leer; sonst muss es ein Array gültiger Logins sein. */
function parseLogins(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TrackerError(`Konfiguration ${name} muss eine Liste von GitHub-Logins sein`);
  return value.map((v) => {
    if (typeof v !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(v)) {
      throw new TrackerError(`Konfiguration ${name}: ungültiger GitHub-Login`);
    }
    return v;
  });
}

/** Prüft die Konfiguration `approvers`: fehlt sie, ist die Liste leer; sonst muss es ein Array gültiger GitHub-Logins sein. */
export function parseApprovers(value: unknown): string[] {
  return parseLogins(value, "approvers");
}

/** Prüft die Konfiguration `requesters` (wer Quine Aufgaben geben darf) wie `approvers`. */
export function parseRequesters(value: unknown): string[] {
  return parseLogins(value, "requesters");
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

/**
 * `externalId` eines Blockers aus `repository_url` (`<api>/repos/owner/name`) und `number`; `undefined` bei allem Ungültigen
 * (auch bei einem fremden Host: die API-Adresse muss die der Anfrage sein).
 */
function blockerExternalId(item: { number?: unknown; repository_url?: unknown }, apiUrl: string | undefined): string | undefined {
  if (typeof item.number !== "number" || !Number.isInteger(item.number) || item.number < 1 || typeof item.repository_url !== "string") return undefined;
  let url: URL;
  let api: URL;
  try {
    url = new URL(item.repository_url);
    api = new URL(apiUrl ?? "https://api.github.com");
  } catch {
    return undefined;
  }
  if (url.origin !== api.origin) return undefined;
  const prefix = `${api.pathname.replace(/\/+$/, "")}/repos/`;
  if (!url.pathname.startsWith(prefix)) return undefined;
  const parts = url.pathname.slice(prefix.length).split("/");
  if (parts.length !== 2) return undefined;
  try {
    const ref = parseProject(`${decodeURIComponent(parts[0] as string)}/${decodeURIComponent(parts[1] as string)}`);
    return formatExternalId(ref, item.number);
  } catch {
    return undefined;
  }
}

/** Fähigkeiten eines Repos für die Zusatzmethoden (siehe `apps/server/src/tracker-extensions.ts`). */
export interface GithubCapabilities {
  createIssue: boolean;
  subIssues: boolean;
  blockers: boolean;
  issueTypes: boolean;
  nativeStatus: boolean;
}

export interface GithubCreateIssueInput {
  title: string;
  body: string;
  labels?: readonly string[];
  /** Titel oder Nummer eines offenen Meilensteins */
  milestone?: string;
  /** Name eines Issue Types des Repos */
  type?: string;
}

export interface GithubNamedItem {
  name: string;
  /** Nur bei Status: Kategorie (z. B. `done`) */
  category?: string;
}

type RawRequest = (route: string, params: Record<string, unknown>) => Promise<{ data: unknown }>;

/** Die Typen von Octokit kennen die neuen Routen (Sub-Issues, Issue Types, Status) noch nicht: ohne Typen aufrufen, Antworten werden geprüft. */
function raw(octokit: Octokit): RawRequest {
  return (route, params) => (octokit.request as unknown as RawRequest)(route, params);
}

const isNotFound = (error: unknown): boolean => (error as RequestErrorLike).status === 404;

function namedItems(data: unknown): GithubNamedItem[] {
  if (!Array.isArray(data)) return [];
  const out: GithubNamedItem[] = [];
  for (const x of data as { name?: unknown; category?: unknown }[]) {
    if (typeof x?.name !== "string" || x.name === "") continue;
    out.push(typeof x.category === "string" && x.category !== "" ? { name: x.name, category: x.category } : { name: x.name });
  }
  return out;
}

/** GitHub Issues als Ticketsystem (`TrackerProvider`), Zugriff über Octokit mit dem Token aus `GITHUB_TOKEN`. */
/** Der Marker steht vollständig im Text (nicht nur als Anfang eines längeren, z. B. `index=1` in `index=10`) */
function hasMarker(body: string, marker: string): boolean {
  let from = body.indexOf(marker);
  while (from !== -1) {
    const next = body[from + marker.length];
    if (next === undefined || !/[\w=-]/.test(next)) return true;
    from = body.indexOf(marker, from + 1);
  }
  return false;
}

export class GithubIssuesProvider implements TrackerProvider {
  readonly id = "github-issues";

  /** Logins, die per Label freigeben dürfen (leer = jeder mit Label-Recht). */
  readonly approvers: readonly string[];

  /** Logins, die Quine Aufgaben geben dürfen (leer = jeder mit Label-Recht). */
  readonly requesters: readonly string[];

  constructor(private readonly deps: GithubIssuesDeps) {
    this.approvers = deps.approvers ?? [];
    this.requesters = deps.requesters ?? [];
  }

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

  /** Das Zeitlimit hängt am Client: `octokit.paginate` reicht `request.signal` der einzelnen Aufrufe nicht an die Folgeseiten weiter. */
  private client(token: string, signal: AbortSignal): Octokit {
    return new Octokit({
      auth: token,
      userAgent: "quine",
      log: this.octokitLog(token),
      ...(this.deps.apiUrl ? { baseUrl: this.deps.apiUrl } : {}),
      request: { signal, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) },
    });
  }

  /** Ruft die API auf; Fehler werden zu `TrackerError` ohne Token. */
  private async call<T>(action: string, fn: (octokit: Octokit, signal: AbortSignal) => Promise<T>): Promise<T> {
    const token = await this.token();
    try {
      const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      return await fn(this.client(token, signal), signal);
    } catch (error) {
      // Eigene Fehler (ungültige Eingabe, nicht vorhanden) tragen schon eine klare Meldung.
      if (error instanceof TrackerError) throw error;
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
    await this.createComment(ref, `[${text === "" ? "Link" : text}](${safe})\n\n${LINK_MARKER}`, "Link anlegen");
  }

  /** Kommentare des Issues (älteste zuerst); `since` filtert nach Erstellzeit. */
  async listComments(externalId: string, opts: { since?: IsoDate } = {}): Promise<TrackerComment[]> {
    const ref = parseExternalId(externalId);
    return this.call("Kommentare lesen", async (octokit, signal) => {
      const items = await octokit.paginate(octokit.rest.issues.listComments, {
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.number,
        ...(opts.since !== undefined ? { since: opts.since } : {}),
        per_page: 100,
        request: { signal },
      });
      return items
        .map((c) => ({ id: String(c.id), author: c.user?.login ?? "", body: c.body ?? "", createdAt: c.created_at }))
        .filter((c) => opts.since === undefined || Date.parse(c.createdAt) >= Date.parse(opts.since));
    });
  }

  /** Label gesetzt oder entfernt (nur `labeled`/`unlabeled`, älteste zuerst). Die API kennt kein `since`: es wird hier gefiltert. */
  async listLabelEvents(externalId: string, opts: { since?: IsoDate } = {}): Promise<TrackerLabelEvent[]> {
    const ref = parseExternalId(externalId);
    return this.call("Label-Ereignisse lesen", async (octokit, signal) => {
      const items = await octokit.paginate(octokit.rest.issues.listEvents, {
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.number,
        per_page: 100,
        request: { signal },
      });
      const out: TrackerLabelEvent[] = [];
      for (const e of items as { event: string; label?: { name?: string } | null; actor?: { login?: string } | null; created_at: string }[]) {
        if (e.event !== "labeled" && e.event !== "unlabeled") continue;
        const label = e.label?.name;
        if (!label) continue;
        if (opts.since !== undefined && Date.parse(e.created_at) < Date.parse(opts.since)) continue;
        out.push({ label, actor: e.actor?.login ?? "", action: e.event === "labeled" ? "added" : "removed", at: e.created_at });
      }
      return out;
    });
  }

  /** Tickets, die dieses Ticket blockieren („blocked by“), auch aus anderen Repos. Token-Recht „Issues: Read“ genügt. */
  async listBlockers(externalId: string): Promise<TrackerBlocker[]> {
    const ref = parseExternalId(externalId);
    return this.call("Blocker lesen", async (octokit, signal) => {
      // Die mitgelieferten Typen von Octokit kennen diese Route noch nicht: ohne Typen aufrufen, die Antwort wird unten geprüft.
      const paginate = octokit.paginate as unknown as (route: string, params: Record<string, unknown>) => Promise<unknown[]>;
      const items = await paginate.call(octokit, "GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by", {
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.number,
        per_page: 100,
        request: { signal },
      });
      const out: TrackerBlocker[] = [];
      for (const item of items as { number?: unknown; state?: unknown; state_reason?: unknown; repository_url?: unknown }[]) {
        const id = blockerExternalId(item, this.deps.apiUrl);
        if (id === undefined) throw new TrackerError(`GitHub: Blocker lesen: Antwort enthält einen Blocker ohne gültige Repo-Adresse oder Nummer (zu ${externalId})`);
        const closed = item.state === "closed";
        // Nur „completed“ und „not_planned“ sind bekannt; alles andere (auch `reopened`, fehlend) lässt das Feld weg: gilt nicht als erledigt.
        const closeReason = closed && (item.state_reason === "completed" || item.state_reason === "not_planned") ? item.state_reason : undefined;
        out.push(closeReason === undefined ? { externalId: id, closed } : { externalId: id, closed, closeReason });
      }
      return out;
    });
  }

  // -------------------------------------------------------------------------
  // Zusatzmethoden (außerhalb des SDK, siehe `apps/server/src/tracker-extensions.ts`)
  // Nur 404 auf die Listen-Endpunkte (Issue Types, Status) heißt „nicht vorhanden“; beim Schreiben ist jeder Fehler ein echter Fehler.
  // -------------------------------------------------------------------------

  /** Liste der Namen unter `path` oder `undefined`, wenn der Endpunkt fehlt (404). */
  private async fetchNamed(octokit: Octokit, project: RepoRef, path: "issue-types" | "planning-statuses"): Promise<GithubNamedItem[] | undefined> {
    try {
      const res = await raw(octokit)(`GET /repos/{owner}/{repo}/${path}`, { owner: project.owner, repo: project.repo });
      return namedItems(res.data);
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  /** Was dieses Repo kann. Sub-Issues und Abhängigkeiten gelten als vorhanden (es gibt keinen Endpunkt ohne Issue für eine Probe); Typen und Status per Probe. */
  async capabilities(project: string): Promise<GithubCapabilities> {
    const ref = parseProject(project);
    return this.call("Fähigkeiten prüfen", async (octokit) => {
      const [types, statuses] = await Promise.all([this.fetchNamed(octokit, ref, "issue-types"), this.fetchNamed(octokit, ref, "planning-statuses")]);
      return { createIssue: true, subIssues: true, blockers: true, issueTypes: types !== undefined, nativeStatus: statuses !== undefined };
    });
  }

  async listIssueTypes(project: string): Promise<GithubNamedItem[]> {
    const ref = parseProject(project);
    return this.call("Issue Types lesen", async (octokit) => (await this.fetchNamed(octokit, ref, "issue-types")) ?? []);
  }

  async listNativeStatuses(project: string): Promise<GithubNamedItem[]> {
    const ref = parseProject(project);
    return this.call("Status lesen", async (octokit) => (await this.fetchNamed(octokit, ref, "planning-statuses")) ?? []);
  }

  /** Offenen Meilenstein über Titel oder Nummer auflösen. */
  private async resolveMilestone(octokit: Octokit, ref: RepoRef, wanted: string, signal: AbortSignal): Promise<number> {
    const items = await octokit.paginate(octokit.rest.issues.listMilestones, { ...ref, state: "open", per_page: 100, request: { signal } });
    const text = wanted.trim();
    const byTitle = items.find((m) => m.title === text);
    const byNumber = /^[1-9][0-9]{0,9}$/.test(text) ? items.find((m) => m.number === Number(text)) : undefined;
    const found = byTitle ?? byNumber;
    if (found === undefined) throw new TrackerError(`GitHub: Meilenstein „${text.slice(0, 100)}“ nicht gefunden (offene Meilensteine: ${items.map((m) => m.title).slice(0, 20).join(", ") || "keine"})`);
    return found.number;
  }

  private pickName(items: readonly GithubNamedItem[], wanted: string, what: string): GithubNamedItem {
    const w = wanted.trim().toLowerCase();
    const found = items.find((i) => i.name.toLowerCase() === w) ?? items.find((i) => i.category?.toLowerCase() === w);
    if (found === undefined) throw new TrackerError(`GitHub: ${what} „${wanted.trim().slice(0, 100)}“ ist unbekannt (gültig: ${items.map((i) => i.name).join(", ") || "keine"})`);
    return found;
  }

  /** Legt ein Issue an. Labels werden bei Bedarf im Repo angelegt; ein Typ wird nur gesetzt, wenn das Repo Issue Types hat. */
  async createIssue(project: string, input: GithubCreateIssueInput): Promise<{ externalId: string; url: string }> {
    const ref = parseProject(project);
    if (input.title.trim() === "") throw new TrackerError("title darf nicht leer sein");
    return this.call("Issue anlegen", async (octokit, signal) => {
      const labels = [...new Set((input.labels ?? []).filter((l) => l !== ""))];
      for (const label of labels) await this.ensureLabel(octokit, ref, label, signal);
      const milestone = input.milestone === undefined || input.milestone.trim() === "" ? undefined : await this.resolveMilestone(octokit, ref, input.milestone, signal);
      let type: string | undefined;
      if (input.type !== undefined && input.type.trim() !== "") {
        const types = await this.fetchNamed(octokit, ref, "issue-types");
        if (types !== undefined) type = this.pickName(types, input.type, "Issue Type").name;
      }
      const res = await raw(octokit)("POST /repos/{owner}/{repo}/issues", {
        ...ref,
        title: input.title,
        body: input.body,
        ...(labels.length > 0 ? { labels } : {}),
        ...(milestone !== undefined ? { milestone } : {}),
        ...(type !== undefined ? { type } : {}),
        request: { signal },
      });
      const data = res.data as { number?: unknown; html_url?: unknown };
      if (typeof data.number !== "number" || typeof data.html_url !== "string") throw new TrackerError("GitHub: Issue anlegen: Antwort ohne Nummer oder Adresse");
      return { externalId: formatExternalId(ref, data.number), url: data.html_url };
    });
  }

  private async issueId(octokit: Octokit, ref: IssueRef, signal: AbortSignal): Promise<number> {
    const res = await octokit.rest.issues.get({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, request: { signal } });
    return res.data.id;
  }

  /** Macht `childExternalId` zum Sub-Issue von `parentExternalId` (auch über Repos hinweg). */
  async addSubIssue(parentExternalId: string, childExternalId: string): Promise<void> {
    const parent = parseExternalId(parentExternalId);
    const child = parseExternalId(childExternalId);
    await this.call("Sub-Issue anlegen", async (octokit, signal) => {
      const id = await this.issueId(octokit, child, signal);
      await raw(octokit)("POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { owner: parent.owner, repo: parent.repo, issue_number: parent.number, sub_issue_id: id, request: { signal } });
    });
  }

  /** Trägt `blockerExternalId` als Blocker von `externalId` ein („blocked by“). */
  async addBlocker(externalId: string, blockerExternalId: string): Promise<void> {
    const ref = parseExternalId(externalId);
    const blocker = parseExternalId(blockerExternalId);
    await this.call("Blocker eintragen", async (octokit, signal) => {
      const id = await this.issueId(octokit, blocker, signal);
      await raw(octokit)("POST /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by", { owner: ref.owner, repo: ref.repo, issue_number: ref.number, issue_id: id, request: { signal } });
    });
  }

  /**
   * Sucht ein Issue des Repos, dessen Text die Markierung (`marker`, ohne `<!-- -->`) enthält: Schutz vor doppelten Teil-Tickets nach einem
   * Abbruch. Die Suche der API kann neue Issues verzögert indizieren; Treffer werden deshalb am Text geprüft, kein Treffer heißt „unbekannt“.
   */
  async findIssueByMarker(project: string, marker: string): Promise<{ externalId: string; url: string } | undefined> {
    const ref = parseProject(project);
    const text = marker.replace(/["\r\n]/g, " ").trim();
    if (text === "") throw new TrackerError("marker darf nicht leer sein");
    return this.call("Issue suchen", async (octokit, signal) => {
      // Nur Issues des eigenen Kontos zählen: Den Marker kann jeder in einen Text schreiben (no-marker-only-trust).
      const me = await octokit.rest.users.getAuthenticated({ request: { signal } });
      const self = typeof me.data.login === "string" ? me.data.login.toLowerCase() : "";
      if (self === "") throw new TrackerError("Eigenes Konto nicht lesbar; ohne Konto wird kein Issue über den Marker übernommen");
      const res = await raw(octokit)("GET /search/issues", { q: `repo:${ref.owner}/${ref.repo} is:issue in:body "${text}"`, per_page: 10, request: { signal } });
      const items = (res.data as { items?: unknown }).items;
      if (!Array.isArray(items)) return undefined;
      for (const item of items as { number?: unknown; html_url?: unknown; body?: unknown; user?: { login?: unknown } | null }[]) {
        const author = typeof item.user?.login === "string" ? item.user.login.toLowerCase() : "";
        if (author !== self) continue;
        if (typeof item.number === "number" && typeof item.html_url === "string" && typeof item.body === "string" && hasMarker(item.body, text)) {
          return { externalId: formatExternalId(ref, item.number), url: item.html_url };
        }
      }
      return undefined;
    });
  }

  /** Titel des Meilensteins eines Issues, oder `undefined` (kein Meilenstein, Issue unbekannt). */
  async getMilestone(externalId: string): Promise<string | undefined> {
    const ref = parseExternalId(externalId);
    return this.call("Meilenstein lesen", async (octokit, signal) => {
      try {
        const res = await octokit.rest.issues.get({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, request: { signal } });
        const title = (res.data as { milestone?: { title?: unknown } | null }).milestone?.title;
        return typeof title === "string" && title !== "" ? title : undefined;
      } catch (error) {
        if ((error as { status?: number }).status === 404) return undefined;
        throw error;
      }
    });
  }

  /** Setzt den Issue Type; ein unbekannter Name wirft mit der Liste der gültigen, hat das Repo keine Issue Types, wirft es `UnsupportedError`. */
  async setIssueType(externalId: string, name: string): Promise<void> {
    const ref = parseExternalId(externalId);
    await this.call("Issue Type setzen", async (octokit, signal) => {
      const types = await this.fetchNamed(octokit, ref, "issue-types");
      if (types === undefined) throw new UnsupportedError("GitHub: Dieses Repo hat keine Issue Types", 404);
      const type = this.pickName(types, name, "Issue Type");
      await raw(octokit)("PATCH /repos/{owner}/{repo}/issues/{issue_number}", { owner: ref.owner, repo: ref.repo, issue_number: ref.number, type: type.name, request: { signal } });
    });
  }

  /**
   * Aktueller nativer Status des Issues: `status: { category, id, name }` der Issue-Antwort. Fehlt das Feld (Repo ohne Status), dient ein
   * geschlossenes Issue als Rückfall (`completed` ⇒ Done, `not_planned` ⇒ Not planned); sonst `undefined`.
   */
  async getNativeStatus(externalId: string): Promise<GithubNamedItem | undefined> {
    const ref = parseExternalId(externalId);
    return this.call("Status lesen", async (octokit, signal) => {
      const res = await raw(octokit)("GET /repos/{owner}/{repo}/issues/{issue_number}", { owner: ref.owner, repo: ref.repo, issue_number: ref.number, request: { signal } });
      const data = (typeof res.data === "object" && res.data !== null ? res.data : {}) as { status?: unknown; state?: unknown; state_reason?: unknown };
      const status = data.status;
      if (typeof status === "string" && status !== "") return { name: status };
      if (typeof status === "object" && status !== null) {
        const s = status as { name?: unknown; category?: unknown };
        if (typeof s.name === "string" && s.name !== "") return typeof s.category === "string" && s.category !== "" ? { name: s.name, category: s.category } : { name: s.name };
      }
      if (data.state === "closed") return data.state_reason === "not_planned" ? { name: "Not planned", category: "closed" } : { name: "Done", category: "done" };
      return undefined;
    });
  }

  /** Aktueller Issue Type des Tickets (`null` = ohne Typ). Liest das Issue frisch (kein Zwischenspeicher). */
  async getIssueType(externalId: string): Promise<string | null> {
    const ref = parseExternalId(externalId);
    return this.call("Issue Type lesen", async (octokit, signal) => {
      const res = await raw(octokit)("GET /repos/{owner}/{repo}/issues/{issue_number}", { owner: ref.owner, repo: ref.repo, issue_number: ref.number, request: { signal } });
      const type = (res.data as { type?: { name?: unknown } | null } | null)?.type;
      return type !== null && type !== undefined && typeof type.name === "string" && type.name !== "" ? type.name : null;
    });
  }

  /** Setzt den nativen Status (Name oder Kategorie); fehlt die Funktion im Repo, wirft es `UnsupportedError`. */
  async setNativeStatus(externalId: string, nameOrCategory: string): Promise<void> {
    const ref = parseExternalId(externalId);
    await this.call("Status setzen", async (octokit, signal) => {
      const statuses = await this.fetchNamed(octokit, ref, "planning-statuses");
      if (statuses === undefined) throw new UnsupportedError("GitHub: Dieses Repo hat keine nativen Status", 404);
      const status = this.pickName(statuses, nameOrCategory, "Status");
      await raw(octokit)("PATCH /repos/{owner}/{repo}/issues/{issue_number}", { owner: ref.owner, repo: ref.repo, issue_number: ref.number, status: status.name, request: { signal } });
    });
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
      for (const name of current.filter((n) => n.startsWith(STATUS_PREFIX) && n !== target && n !== PAUSE_LABEL)) {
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
