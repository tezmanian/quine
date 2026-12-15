import type { IsoDate, Logger, TaskStatus, TrackerBlocker, TrackerComment, TrackerIssue, TrackerLabelEvent, TrackerProvider } from "@quine/plugin-sdk";
import { GiteaClient } from "./client.js";
import { TrackerError, appendBlockedBy, formatExternalId, parseBlockedBy, parseExternalId, parseProject, type IssueRef, type RepoRef } from "./ref.js";

export { scrub } from "./client.js";

export const TOKEN_SECRET = "GITEA_TOKEN";
export const STATUS_PREFIX = "quine:";
/** Schalter-Label „Aufgabe pausieren“: kein Status-Label, `setStatus` lässt es stehen. */
export const PAUSE_LABEL = "quine:pause";
/** Vom Server ausdrücklich erlaubtes Label für Folge-Tickets (Spiegel von `FOLLOW_UP_LABEL`); alle anderen `quine:*` verwirft das Plugin zusätzlich zum Server. */
const FOLLOW_UP_LABEL = "quine:vorschlag";
const LABEL_COLOR = "#5319e7";
const MAX_ISSUES = 1000;
const MAX_LIST = 1000;
const MAX_NAME = 100;
const MAX_TITLE = 255;
const RIGHTS = "Issues „Lesen und Schreiben“ (Scope write:issue), zum Lesen von Repository-Daten read:repository";

/** Unsichtbare Markierung am Ende des PR-Link-Kommentars (die Aufgabe ist im Aufruf von `link` nicht bekannt). */
export const LINK_MARKER = "<!-- quine:pr -->";

const LOGIN = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,38}[A-Za-z0-9_])?$/;

/** Fähigkeiten eines Repos für die Zusatzmethoden (spiegelt `TrackerCapabilities` aus `apps/server/src/tracker-extensions.ts`). */
export interface GiteaCapabilities {
  createIssue: boolean;
  subIssues: boolean;
  blockers: boolean;
  issueTypes: boolean;
  nativeStatus: boolean;
}

export interface GiteaCreateIssueInput {
  title: string;
  body: string;
  labels?: readonly string[];
  /** Titel oder Id eines offenen Meilensteins */
  milestone?: string;
  /** Wird ignoriert: Gitea hat keine Issue Types */
  type?: string;
}

export interface GiteaIssuesDeps {
  secrets: (name: string) => Promise<string | undefined>;
  log: Logger;
  /** Basis-Adresse der Instanz (Konfiguration `baseUrl`); fehlt sie, schlägt jeder Aufruf mit klarer Meldung fehl. */
  baseUrl?: unknown;
  /** Eigenes CA-Zertifikat (PEM) für selbst betriebene Instanzen */
  caFile?: string | undefined;
  /** Nur für Tests: andere `fetch`-Funktion */
  fetch?: typeof fetch;
  /** Logins, die per Label freigeben dürfen (leer = jeder mit Label-Recht) */
  approvers?: readonly string[];
  /** Logins, die Quine Aufgaben geben dürfen (leer = jeder mit Label-Recht) */
  requesters?: readonly string[];
}

/** Prüft eine Konfiguration aus Gitea-Logins: fehlt sie, ist die Liste leer; sonst muss es ein Array gültiger Logins sein. */
function parseLogins(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TrackerError(`Konfiguration ${name} muss eine Liste von Gitea-Logins sein`);
  return value.map((v) => {
    if (typeof v !== "string" || !LOGIN.test(v)) throw new TrackerError(`Konfiguration ${name}: ungültiger Gitea-Login`);
    return v;
  });
}

export function parseApprovers(value: unknown): string[] {
  return parseLogins(value, "approvers");
}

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
  labels?: { id?: number; name?: string | null }[] | null;
  updated_at: string;
  state?: string;
  milestone?: { title?: string | null } | null;
  pull_request?: unknown;
  repository?: { full_name?: string } | null;
}

function labelNames(labels: IssueData["labels"]): string[] {
  return (labels ?? []).map((l) => l.name ?? "").filter((n) => n !== "");
}

const statusOf = (error: unknown): number | undefined => (error as { status?: number }).status;

/** Gitea Issues als Ticketsystem (`TrackerProvider`), Zugriff über die REST-API (`/api/v1`) mit dem Token aus `GITEA_TOKEN`. Forgejo ohne Gewähr. */
export class GiteaIssuesProvider implements TrackerProvider {
  readonly id = "gitea-issues";
  private readonly client: GiteaClient;

  /** Logins, die per Label freigeben dürfen (leer = jeder mit Label-Recht). */
  readonly approvers: readonly string[];
  /** Logins, die Quine Aufgaben geben dürfen (leer = jeder mit Label-Recht). */
  readonly requesters: readonly string[];

  constructor(private readonly deps: GiteaIssuesDeps) {
    this.approvers = deps.approvers ?? [];
    this.requesters = deps.requesters ?? [];
    this.client = new GiteaClient({
      secrets: deps.secrets,
      tokenSecret: TOKEN_SECRET,
      baseUrl: deps.baseUrl,
      caFile: deps.caFile,
      fetch: deps.fetch,
      makeError: (message, status) => new TrackerError(message, status),
      rightsHint: RIGHTS,
    });
  }

  private repoPath(ref: RepoRef): string {
    return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
  }

  private issuePath(ref: IssueRef): string {
    return `${this.repoPath(ref)}/issues/${ref.number}`;
  }

  async listIssues(query: { project: string; label: string; since?: IsoDate }): Promise<TrackerIssue[]> {
    const ref = parseProject(query.project);
    if (query.label.trim() === "") throw new TrackerError("label darf nicht leer sein");
    return this.client.call("Issues abfragen", async (signal) => {
      const items = await this.client.paginate<IssueData>(
        `${this.repoPath(ref)}/issues`,
        { state: "open", type: "issues", labels: query.label, ...(query.since !== undefined ? { since: query.since } : {}) },
        { maxItems: MAX_ISSUES, signal },
      );
      // `type=issues` schließt Pull Requests aus; ältere Versionen ignorieren den Filter, deshalb zusätzlich das Feld prüfen.
      return items
        .filter((i) => i.pull_request === undefined || i.pull_request === null)
        .map((i) => ({ externalId: formatExternalId(ref, i.number), url: i.html_url, title: i.title, body: i.body ?? "", labels: labelNames(i.labels), updatedAt: i.updated_at }));
    });
  }

  async comment(externalId: string, body: string): Promise<void> {
    await this.createComment(parseExternalId(externalId), body, "Kommentar schreiben");
  }

  async link(externalId: string, url: string, title: string): Promise<void> {
    const ref = parseExternalId(externalId);
    const safe = checkUrl(url);
    const text = escapeMarkdown(title);
    await this.createComment(ref, `[${text === "" ? "Link" : text}](${safe})\n\n${LINK_MARKER}`, "Link anlegen");
  }

  private async createComment(ref: IssueRef, body: string, action: string): Promise<void> {
    await this.client.call(action, async (signal) => {
      await this.client.json("POST", `${this.issuePath(ref)}/comments`, { body: { body }, signal });
    });
  }

  /** Kommentare des Issues (älteste zuerst); `since` filtert nach Erstellzeit. */
  async listComments(externalId: string, opts: { since?: IsoDate } = {}): Promise<TrackerComment[]> {
    const ref = parseExternalId(externalId);
    return this.client.call("Kommentare lesen", async (signal) => {
      const items = await this.client.paginate<{ id: number; user?: { login?: string } | null; body?: string; created_at: string }>(
        `${this.issuePath(ref)}/comments`,
        opts.since !== undefined ? { since: opts.since } : {},
        { maxItems: MAX_LIST, signal },
      );
      return items
        .map((c) => ({ id: String(c.id), author: c.user?.login ?? "", body: c.body ?? "", createdAt: c.created_at }))
        .filter((c) => opts.since === undefined || Date.parse(c.createdAt) >= Date.parse(opts.since));
    });
  }

  /**
   * Label gesetzt oder entfernt (älteste zuerst), aus der Timeline des Issues (`/issues/{n}/timeline`, Einträge vom Typ `label`; der Text
   * ist `1` beim Setzen und leer beim Entfernen). Das Filtern nach `since` geschieht hier.
   */
  async listLabelEvents(externalId: string, opts: { since?: IsoDate } = {}): Promise<TrackerLabelEvent[]> {
    const ref = parseExternalId(externalId);
    return this.client.call("Label-Ereignisse lesen", async (signal) => {
      const items = await this.client.paginate<{ type?: string; body?: string; label?: { name?: string } | null; user?: { login?: string } | null; created_at: string }>(`${this.issuePath(ref)}/timeline`, {}, { maxItems: MAX_LIST, signal });
      const out: TrackerLabelEvent[] = [];
      for (const e of items) {
        if (e.type !== "label") continue;
        const label = e.label?.name;
        if (!label) continue;
        if (opts.since !== undefined && Date.parse(e.created_at) < Date.parse(opts.since)) continue;
        out.push({ label, actor: e.user?.login ?? "", action: e.body === "1" ? "added" : "removed", at: e.created_at });
      }
      return out;
    });
  }

  /**
   * Tickets, die dieses Ticket blockieren: die Abhängigkeiten des Issues (`/issues/{n}/dependencies`, auch aus anderen Repos) und, als
   * Rückfall für Repos ohne Abhängigkeiten, die Zeilen `Blocked by: #12, #15` im Ticket-Text (nur Nummern desselben Projekts). Gitea kennt
   * keinen Schließgrund: ein geschlossenes Ticket gilt als erledigt (`completed`).
   */
  async listBlockers(externalId: string): Promise<TrackerBlocker[]> {
    const ref = parseExternalId(externalId);
    return this.client.call("Blocker lesen", async (signal) => {
      const out: TrackerBlocker[] = [];
      const seen = new Set<string>();
      const add = (id: string, closed: boolean): void => {
        if (seen.has(id)) return;
        seen.add(id);
        out.push(closed ? { externalId: id, closed, closeReason: "completed" } : { externalId: id, closed });
      };
      try {
        const deps = await this.client.paginate<IssueData>(`${this.issuePath(ref)}/dependencies`, {}, { maxItems: MAX_LIST, signal });
        for (const d of deps) {
          let project: RepoRef = ref;
          const full = d.repository?.full_name;
          if (typeof full === "string" && full !== "") {
            try {
              project = parseProject(full);
            } catch {
              throw new TrackerError(`Gitea: Blocker lesen: Antwort enthält einen Blocker ohne gültige Repo-Angabe (zu ${externalId})`);
            }
          }
          if (!Number.isInteger(d.number) || d.number < 1) throw new TrackerError(`Gitea: Blocker lesen: Antwort enthält einen Blocker ohne gültige Nummer (zu ${externalId})`);
          add(formatExternalId(project, d.number), d.state === "closed");
        }
      } catch (error) {
        // Abhängigkeiten sind im Repo ausgeschaltet oder die Version kennt sie nicht: nur die Zeile im Text.
        if (statusOf(error) !== 404 && statusOf(error) !== 405 && statusOf(error) !== 501) throw error;
      }
      const issue = (await this.client.get<IssueData>(this.issuePath(ref), undefined, signal)).data;
      for (const number of parseBlockedBy(issue.body ?? "")) {
        if (number === ref.number || seen.has(formatExternalId(ref, number))) continue;
        try {
          const blocker = (await this.client.get<IssueData>(`${this.repoPath(ref)}/issues/${number}`, undefined, signal)).data;
          add(formatExternalId(ref, number), blocker.state === "closed");
        } catch (error) {
          // Ein Verweis auf ein nicht vorhandenes Ticket blockiert nichts; andere Fehler (Limit, Rechte) gelten für alle.
          if (statusOf(error) !== 404) throw error;
          this.deps.log.warn("Gitea: Blocked-by verweist auf ein unbekanntes Ticket", { externalId, number });
        }
      }
      return out;
    });
  }

  /**
   * Genau ein Label `quine:<status>`. Ablauf: Issue lesen, Ziel-Label im Repo sicherstellen, setzen, dann fremde `quine:`-Labels entfernen
   * (404 wird toleriert): bei einem Abbruch steht nie kein Label da, eine Wiederholung stellt den Zustand her. `done` und `cancelled` schließen
   * das Issue; bei anderen Status wird ein geschlossenes nicht wieder geöffnet.
   */
  async setStatus(externalId: string, status: TaskStatus): Promise<void> {
    const ref = parseExternalId(externalId);
    const target = `${STATUS_PREFIX}${status}`;
    await this.client.call("Status setzen", async (signal) => {
      const issue = (await this.client.get<IssueData>(this.issuePath(ref), undefined, signal)).data;
      const current = (issue.labels ?? []).filter((l): l is { id: number; name: string } => typeof l.id === "number" && typeof l.name === "string");
      if (!current.some((l) => l.name === target)) {
        const id = await this.ensureLabel(ref, target, signal);
        await this.client.json("POST", `${this.issuePath(ref)}/labels`, { body: { labels: [id] }, signal });
      }
      for (const l of current.filter((x) => x.name.startsWith(STATUS_PREFIX) && x.name !== target && x.name !== PAUSE_LABEL)) {
        try {
          await this.client.json("DELETE", `${this.issuePath(ref)}/labels/${l.id}`, { signal });
        } catch (error) {
          if (statusOf(error) !== 404) throw error; // schon entfernt
        }
      }
      if ((status === "done" || status === "cancelled") && issue.state !== "closed") {
        await this.client.json("PATCH", this.issuePath(ref), { body: { state: "closed" }, signal });
      }
    });
  }

  /**
   * Was dieses Repo kann (Zusatzmethoden, siehe `apps/server/src/tracker-extensions.ts`). Probe: `GET /repos/{o}/{r}`; sind Issues im Repo aus
   * (`has_issues: false`), ist alles `false`. Gitea kennt weder Issue Types noch nativen Status noch Sub-Issues; Blocker gehen über
   * Abhängigkeiten oder, als Rückfall, die Zeile `Blocked by:` im Text. Fehler der Probe (401/403/404) werden weitergereicht.
   */
  async capabilities(project: string): Promise<GiteaCapabilities> {
    const ref = parseProject(project);
    return this.client.call("Fähigkeiten prüfen", async (signal) => {
      const repo = (await this.client.get<{ has_issues?: boolean }>(this.repoPath(ref), undefined, signal)).data;
      if (repo?.has_issues === false) return { createIssue: false, subIssues: false, blockers: false, issueTypes: false, nativeStatus: false };
      return { createIssue: true, subIssues: false, blockers: true, issueTypes: false, nativeStatus: false };
    });
  }

  /** Offenen Meilenstein über Titel oder Id auflösen. */
  private async resolveMilestone(ref: RepoRef, wanted: string, signal: AbortSignal): Promise<number> {
    const items = await this.client.paginate<{ id: number; title: string }>(`${this.repoPath(ref)}/milestones`, { state: "open" }, { maxItems: MAX_LIST, signal });
    const text = wanted.trim();
    const found = items.find((m) => m.title === text) ?? (/^[1-9][0-9]{0,9}$/.test(text) ? items.find((m) => m.id === Number(text)) : undefined);
    if (found === undefined) throw new TrackerError(`Gitea: Meilenstein „${text.slice(0, MAX_NAME)}“ nicht gefunden (offene Meilensteine: ${items.map((m) => m.title).slice(0, 20).join(", ") || "keine"})`);
    return found.id;
  }

  /** Legt ein Issue an. Labels werden bei Bedarf im Repo angelegt (Labels `quine:*` nie, außer `quine:vorschlag`); eine Typ-Angabe wird ignoriert, Gitea hat keine Issue Types. */
  async createIssue(project: string, input: GiteaCreateIssueInput): Promise<{ externalId: string; url: string }> {
    const ref = parseProject(project);
    const title = input.title.trim();
    if (title === "") throw new TrackerError("title darf nicht leer sein");
    const names = [...new Set((input.labels ?? []).map((l) => l.trim()).filter((l) => l !== "" && (!l.startsWith(STATUS_PREFIX) || l === FOLLOW_UP_LABEL)))];
    for (const name of names) if (name.length > MAX_NAME) throw new TrackerError(`Gitea: Label-Name ist zu lang (höchstens ${MAX_NAME} Zeichen)`);
    return this.client.call("Issue anlegen", async (signal) => {
      const labels: number[] = [];
      for (const name of names) labels.push(await this.ensureLabel(ref, name, signal));
      const milestone = input.milestone === undefined || input.milestone.trim() === "" ? undefined : await this.resolveMilestone(ref, input.milestone, signal);
      const res = await this.client.json<{ number?: unknown; html_url?: unknown }>("POST", `${this.repoPath(ref)}/issues`, {
        body: { title: title.slice(0, MAX_TITLE), body: input.body, ...(labels.length > 0 ? { labels } : {}), ...(milestone !== undefined ? { milestone } : {}) },
        signal,
      });
      const data = res.data;
      if (typeof data?.number !== "number" || typeof data.html_url !== "string") throw new TrackerError("Gitea: Issue anlegen: Antwort ohne Nummer oder Adresse");
      return { externalId: formatExternalId(ref, data.number), url: data.html_url };
    });
  }

  /**
   * Trägt `blockerExternalId` als Blocker von `externalId` ein (`POST /issues/{n}/dependencies`, auch über Repos hinweg). Sind Abhängigkeiten
   * aus oder unbekannt (404/405/501), wird stattdessen die Zeile `Blocked by: #n` an den Ticket-Text angehängt (nur Blocker desselben Repos;
   * Lesen-Ändern-Schreiben, ohne Doppelung). Ein schon vorhandener Eintrag (409) ist kein Fehler.
   */
  async addBlocker(externalId: string, blockerExternalId: string): Promise<void> {
    const ref = parseExternalId(externalId);
    const blocker = parseExternalId(blockerExternalId);
    if (ref.owner === blocker.owner && ref.repo === blocker.repo && ref.number === blocker.number) throw new TrackerError("Gitea: Ein Ticket kann sich nicht selbst blockieren");
    await this.client.call("Blocker eintragen", async (signal) => {
      try {
        await this.client.json("POST", `${this.issuePath(ref)}/dependencies`, { body: { owner: blocker.owner, repo: blocker.repo, index: blocker.number }, signal });
        return;
      } catch (error) {
        const status = statusOf(error);
        if (status === 409) return;
        if (status !== 404 && status !== 405 && status !== 501) throw error;
      }
      if (blocker.owner !== ref.owner || blocker.repo !== ref.repo) {
        throw new TrackerError("Gitea: Blocker eintragen: Abhängigkeiten sind im Repo nicht verfügbar, der Rückfall im Ticket-Text gilt nur für Tickets desselben Repos");
      }
      // Der Blocker muss es geben (404 schon beim Eintragen kann auch ein fehlendes Ticket meinen).
      await this.client.get<IssueData>(this.issuePath(blocker), undefined, signal);
      const issue = (await this.client.get<IssueData>(this.issuePath(ref), undefined, signal)).data;
      const body = issue.body ?? "";
      if (parseBlockedBy(body).includes(blocker.number)) return;
      await this.client.json("PATCH", this.issuePath(ref), { body: { body: appendBlockedBy(body, blocker.number) }, signal });
    });
  }

  /** Titel des Meilensteins eines Issues, oder `undefined` (kein Meilenstein, Issue unbekannt). */
  async getMilestone(externalId: string): Promise<string | undefined> {
    const ref = parseExternalId(externalId);
    return this.client.call("Meilenstein lesen", async (signal) => {
      try {
        const issue = (await this.client.get<IssueData>(this.issuePath(ref), undefined, signal)).data;
        const title = issue.milestone?.title;
        return typeof title === "string" && title !== "" ? title : undefined;
      } catch (error) {
        if (statusOf(error) === 404) return undefined;
        throw error;
      }
    });
  }

  /** Id des Labels im Repo; fehlt es, wird es angelegt (ein gleichzeitiger Lauf, 409/422, ist kein Fehler). */
  private async ensureLabel(ref: RepoRef, name: string, signal: AbortSignal): Promise<number> {
    const find = async (): Promise<number | undefined> => (await this.client.paginate<{ id: number; name: string }>(`${this.repoPath(ref)}/labels`, {}, { maxItems: MAX_LIST, signal })).find((l) => l.name === name)?.id;
    const existing = await find();
    if (existing !== undefined) return existing;
    try {
      const res = await this.client.json<{ id: number }>("POST", `${this.repoPath(ref)}/labels`, { body: { name, color: LABEL_COLOR, description: "Status in der Quine" }, signal });
      return res.data.id;
    } catch (error) {
      if (statusOf(error) !== 409 && statusOf(error) !== 422) throw error;
      const again = await find();
      if (again === undefined) throw error;
      return again;
    }
  }
}
