import type { IsoDate, Logger, TaskStatus, TrackerBlocker, TrackerComment, TrackerIssue, TrackerLabelEvent, TrackerProvider } from "@quine/plugin-sdk";
import { GitLabClient } from "./client.js";
import { TrackerError, appendBlockedBy, formatExternalId, parseBlockedBy, parseExternalId, parseProject, type IssueRef, type ProjectRef } from "./ref.js";

export { scrub } from "./client.js";

export const TOKEN_SECRET = "GITLAB_TOKEN";
export const STATUS_PREFIX = "quine:";
/** Schalter-Label „Aufgabe pausieren“: kein Status-Label, `setStatus` lässt es stehen. */
export const PAUSE_LABEL = "quine:pause";
/** Vom Server ausdrücklich erlaubtes Label für Folge-Tickets (Spiegel von `FOLLOW_UP_LABEL`); alle anderen `quine:*` verwirft das Plugin zusätzlich zum Server. */
const FOLLOW_UP_LABEL = "quine:vorschlag";
const MAX_LIST = 1000;
const MAX_NAME = 100;
const MAX_TITLE = 255;
/** Issue-Typen, die GitLab per REST kennt. */
const ISSUE_TYPES = ["incident", "issue", "task"] as const;
const RIGHTS = "Scope api (Rolle Reporter oder höher im Projekt)";

/** Unsichtbare Markierung am Ende des PR-Link-Kommentars (die Aufgabe ist im Aufruf von `link` nicht bekannt). */
export const LINK_MARKER = "<!-- quine:pr -->";

const LOGIN = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,253}[A-Za-z0-9_])?$/;

/** Fähigkeiten eines Projekts für die Zusatzmethoden (spiegelt `TrackerCapabilities` aus `apps/server/src/tracker-extensions.ts`). */
export interface GitLabCapabilities {
  createIssue: boolean;
  subIssues: boolean;
  blockers: boolean;
  issueTypes: boolean;
  nativeStatus: boolean;
}

export interface GitLabCreateIssueInput {
  title: string;
  body: string;
  labels?: readonly string[];
  /** Titel oder `iid` eines aktiven Meilensteins */
  milestone?: string;
  /** `issue`, `incident` oder `task` */
  type?: string;
}

export interface GitLabNamedItem {
  name: string;
}

export interface GitLabIssuesDeps {
  secrets: (name: string) => Promise<string | undefined>;
  log: Logger;
  /** Basis-Adresse der Instanz (Konfiguration `baseUrl`); fehlt sie, schlägt jeder Aufruf mit klarer Meldung fehl. */
  baseUrl?: unknown;
  /** Eigenes CA-Zertifikat (PEM) für selbst betriebene Instanzen */
  caFile?: string | undefined;
  /** Nur für Tests: andere `fetch`-Funktion */
  fetch?: typeof fetch;
  /** Benutzernamen, die per Label freigeben dürfen (leer = jeder mit Label-Recht) */
  approvers?: readonly string[];
  /** Benutzernamen, die Quine Aufgaben geben dürfen (leer = jeder mit Label-Recht) */
  requesters?: readonly string[];
}

/** Prüft eine Konfiguration aus GitLab-Benutzernamen: fehlt sie, ist die Liste leer; sonst muss es ein Array gültiger Namen sein. */
function parseLogins(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TrackerError(`Konfiguration ${name} muss eine Liste von GitLab-Benutzernamen sein`);
  return value.map((v) => {
    if (typeof v !== "string" || !LOGIN.test(v)) throw new TrackerError(`Konfiguration ${name}: ungültiger GitLab-Benutzername`);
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
  iid: number;
  web_url: string;
  title: string;
  description?: string | null;
  labels?: string[] | null;
  updated_at: string;
  state?: string;
  issue_type?: string;
  milestone?: { title?: string | null } | null;
  references?: { full?: string } | null;
}

interface LinkData extends IssueData {
  link_type?: string;
}

const statusOf = (error: unknown): number | undefined => (error as { status?: number }).status;

/** Fehlercodes, bei denen die Link-API fehlt (Free-Tarif, ältere Version, Funktion aus): nur die Zeile im Text zählt. */
const NO_LINKS = new Set([403, 404, 405, 501]);

/**
 * GitLab Issues als Ticketsystem (`TrackerProvider`), Zugriff über die REST-API (`/api/v4`) mit dem Token aus `GITLAB_TOKEN`.
 * Abhängigkeiten: Issue-Links `is_blocked_by` (nur in GitLab Premium/Ultimate) und die Zeile „Blocked by: #n“ im Ticket-Text.
 */
export class GitLabIssuesProvider implements TrackerProvider {
  readonly id = "gitlab-issues";
  private readonly client: GitLabClient;

  /** Benutzernamen, die per Label freigeben dürfen (leer = jeder mit Label-Recht). */
  readonly approvers: readonly string[];
  /** Benutzernamen, die Quine Aufgaben geben dürfen (leer = jeder mit Label-Recht). */
  readonly requesters: readonly string[];

  constructor(private readonly deps: GitLabIssuesDeps) {
    this.approvers = deps.approvers ?? [];
    this.requesters = deps.requesters ?? [];
    this.client = new GitLabClient({
      secrets: deps.secrets,
      tokenSecret: TOKEN_SECRET,
      baseUrl: deps.baseUrl,
      caFile: deps.caFile,
      fetch: deps.fetch,
      makeError: (message, status) => new TrackerError(message, status),
      rightsHint: RIGHTS,
    });
  }

  private projectPath(ref: ProjectRef): string {
    return `/projects/${encodeURIComponent(ref.path)}`;
  }

  private issuePath(ref: IssueRef): string {
    return `${this.projectPath(ref)}/issues/${ref.number}`;
  }

  async listIssues(query: { project: string; label: string; since?: IsoDate }): Promise<TrackerIssue[]> {
    const ref = parseProject(query.project);
    if (query.label.trim() === "") throw new TrackerError("label darf nicht leer sein");
    return this.client.call("Issues abfragen", async (signal) => {
      const items = await this.client.paginate<IssueData>(
        `${this.projectPath(ref)}/issues`,
        { state: "opened", issue_type: "issue", labels: query.label, ...(query.since !== undefined ? { updated_after: query.since } : {}) },
        { maxItems: MAX_LIST, signal },
      );
      // `issue_type=issue` schließt Vorfälle, Aufgaben und Testfälle aus; ältere Versionen ignorieren den Filter, deshalb zusätzlich das Feld prüfen.
      return items
        .filter((i) => i.issue_type === undefined || i.issue_type === null || i.issue_type === "issue")
        .map((i) => ({ externalId: formatExternalId(ref, i.iid), url: i.web_url, title: i.title, body: i.description ?? "", labels: (i.labels ?? []).filter((n) => n !== ""), updatedAt: i.updated_at }));
    });
  }

  async comment(externalId: string, body: string): Promise<void> {
    await this.createNote(parseExternalId(externalId), body, "Kommentar schreiben");
  }

  async link(externalId: string, url: string, title: string): Promise<void> {
    const ref = parseExternalId(externalId);
    const safe = checkUrl(url);
    const text = escapeMarkdown(title);
    await this.createNote(ref, `[${text === "" ? "Link" : text}](${safe})\n\n${LINK_MARKER}`, "Link anlegen");
  }

  private async createNote(ref: IssueRef, body: string, action: string): Promise<void> {
    await this.client.call(action, async (signal) => {
      await this.client.json("POST", `${this.issuePath(ref)}/notes`, { body: { body }, signal });
    });
  }

  /** Kommentare des Issues (älteste zuerst, ohne System-Notizen); `since` filtert nach Erstellzeit. */
  async listComments(externalId: string, opts: { since?: IsoDate } = {}): Promise<TrackerComment[]> {
    const ref = parseExternalId(externalId);
    return this.client.call("Kommentare lesen", async (signal) => {
      const items = await this.client.paginate<{ id: number; author?: { username?: string } | null; body?: string; created_at: string; system?: boolean }>(
        `${this.issuePath(ref)}/notes`,
        { sort: "asc", order_by: "created_at" },
        { maxItems: MAX_LIST, signal },
      );
      return items
        .filter((c) => c.system !== true)
        .map((c) => ({ id: String(c.id), author: c.author?.username ?? "", body: c.body ?? "", createdAt: c.created_at }))
        .filter((c) => opts.since === undefined || Date.parse(c.createdAt) >= Date.parse(opts.since));
    });
  }

  /** Label gesetzt oder entfernt (älteste zuerst), aus `/resource_label_events`; Ereignisse zu gelöschten Labels (`label: null`) werden übergangen. */
  async listLabelEvents(externalId: string, opts: { since?: IsoDate } = {}): Promise<TrackerLabelEvent[]> {
    const ref = parseExternalId(externalId);
    return this.client.call("Label-Ereignisse lesen", async (signal) => {
      const items = await this.client.paginate<{ action?: string; label?: { name?: string } | null; user?: { username?: string } | null; created_at: string }>(
        `${this.issuePath(ref)}/resource_label_events`,
        {},
        { maxItems: MAX_LIST, signal },
      );
      const out: TrackerLabelEvent[] = [];
      for (const e of items) {
        const label = e.label?.name;
        if (!label || (e.action !== "add" && e.action !== "remove")) continue;
        if (opts.since !== undefined && Date.parse(e.created_at) < Date.parse(opts.since)) continue;
        out.push({ label, actor: e.user?.username ?? "", action: e.action === "add" ? "added" : "removed", at: e.created_at });
      }
      out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      return out;
    });
  }

  /** Projektpfad eines verknüpften Issues: aus `references.full` (`gruppe/projekt#3`), sonst aus `web_url` (`…/gruppe/projekt/-/issues/3`). */
  private linkedProject(d: LinkData, externalId: string): ProjectRef {
    const bad = (): never => {
      throw new TrackerError(`GitLab: Blocker lesen: Antwort enthält einen Blocker ohne gültige Projektangabe (zu ${externalId})`);
    };
    try {
      const full = d.references?.full;
      if (typeof full === "string" && full.includes("#")) return parseProject(full.slice(0, full.lastIndexOf("#")));
      const url = new URL(d.web_url);
      const marker = url.pathname.indexOf("/-/issues/");
      if (marker < 0) return bad();
      const prefix = this.client.baseUrl.pathname.replace(/\/+$/, "");
      const path = url.pathname.slice(0, marker);
      if (!path.startsWith(`${prefix}/`)) return bad();
      return parseProject(path.slice(prefix.length + 1));
    } catch (error) {
      if (error instanceof TrackerError && error.message.startsWith("GitLab:")) throw error;
      return bad();
    }
  }

  /**
   * Tickets, die dieses Ticket blockieren: die Issue-Links `is_blocked_by` (`/issues/{iid}/links`, auch aus anderen Projekten; nur in
   * GitLab Premium/Ultimate, sonst gibt es keine Antwort mit diesem Typ) und, als Rückfall, die Zeilen `Blocked by: #12, #15` im Ticket-Text
   * (nur Nummern desselben Projekts; Entscheidung 0041, Abschnitt 4). Fehlt die Link-API (403/404/405/501), zählt nur die Zeile. GitLab kennt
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
        const links = await this.client.paginate<LinkData>(`${this.issuePath(ref)}/links`, {}, { maxItems: MAX_LIST, signal });
        for (const d of links) {
          if (d.link_type !== "is_blocked_by") continue;
          if (!Number.isInteger(d.iid) || d.iid < 1) throw new TrackerError(`GitLab: Blocker lesen: Antwort enthält einen Blocker ohne gültige Nummer (zu ${externalId})`);
          add(formatExternalId(this.linkedProject(d, externalId), d.iid), d.state === "closed");
        }
      } catch (error) {
        const status = statusOf(error);
        if (status === undefined || !NO_LINKS.has(status)) throw error;
      }
      const issue = (await this.client.get<IssueData>(this.issuePath(ref), undefined, signal)).data;
      for (const number of parseBlockedBy(issue.description ?? "")) {
        if (number === ref.number || seen.has(formatExternalId(ref, number))) continue;
        try {
          const blocker = (await this.client.get<IssueData>(`${this.projectPath(ref)}/issues/${number}`, undefined, signal)).data;
          add(formatExternalId(ref, number), blocker.state === "closed");
        } catch (error) {
          // Ein Verweis auf ein nicht vorhandenes Ticket blockiert nichts; andere Fehler (Limit, Rechte) gelten für alle.
          if (statusOf(error) !== 404) throw error;
          this.deps.log.warn("GitLab: Blocked-by verweist auf ein unbekanntes Ticket", { externalId, number });
        }
      }
      return out;
    });
  }

  /**
   * Genau ein Label `quine:<status>`. Ein Aufruf liest das Issue und schreibt dann mit einem einzigen `PUT`: neues Label hinzufügen (GitLab
   * legt es selbst an), fremde `quine:`-Labels (außer `quine:pause`) entfernen, bei `done` und `cancelled` das Issue schließen. Ein
   * geschlossenes Issue wird bei anderen Status nicht wieder geöffnet.
   */
  async setStatus(externalId: string, status: TaskStatus): Promise<void> {
    const ref = parseExternalId(externalId);
    const target = `${STATUS_PREFIX}${status}`;
    await this.client.call("Status setzen", async (signal) => {
      const issue = (await this.client.get<IssueData>(this.issuePath(ref), undefined, signal)).data;
      const current = (issue.labels ?? []).filter((n) => n !== "");
      const remove = current.filter((n) => n.startsWith(STATUS_PREFIX) && n !== target && n !== PAUSE_LABEL);
      const close = (status === "done" || status === "cancelled") && issue.state !== "closed";
      const body: Record<string, unknown> = {};
      if (!current.includes(target)) body["add_labels"] = target;
      if (remove.length > 0) body["remove_labels"] = remove.join(",");
      if (close) body["state_event"] = "close";
      if (Object.keys(body).length === 0) return;
      await this.client.json("PUT", this.issuePath(ref), { body, signal });
    });
  }

  /**
   * Was dieses Projekt kann (Zusatzmethoden, siehe `apps/server/src/tracker-extensions.ts`). Probe: `GET /projects/:id`; sind Issues im
   * Projekt aus (`issues_enabled: false` oder `issues_access_level: disabled`), ist alles `false`. Issue-Typen gibt es immer (`issue`,
   * `incident`, `task`). Blocker gehen über Issue-Links oder, als Rückfall, die Zeile `Blocked by:` im Text. Sub-Issues und Status gibt es
   * nur über GraphQL bzw. in Premium/Ultimate und sind hier nicht umgesetzt (`false`). Fehler der Probe (401/403/404) werden weitergereicht.
   */
  async capabilities(project: string): Promise<GitLabCapabilities> {
    const ref = parseProject(project);
    return this.client.call("Fähigkeiten prüfen", async (signal) => {
      const data = (await this.client.get<{ issues_enabled?: boolean; issues_access_level?: string }>(this.projectPath(ref), undefined, signal)).data;
      if (data?.issues_enabled === false || data?.issues_access_level === "disabled") return { createIssue: false, subIssues: false, blockers: false, issueTypes: false, nativeStatus: false };
      return { createIssue: true, subIssues: false, blockers: true, issueTypes: true, nativeStatus: false };
    });
  }

  /** Aktiven Meilenstein über Titel oder `iid` auflösen. */
  private async resolveMilestone(ref: ProjectRef, wanted: string, signal: AbortSignal): Promise<number> {
    const items = await this.client.paginate<{ id: number; iid: number; title: string }>(`${this.projectPath(ref)}/milestones`, { state: "active" }, { maxItems: MAX_LIST, signal });
    const text = wanted.trim();
    const found = items.find((m) => m.title === text) ?? (/^[1-9][0-9]{0,9}$/.test(text) ? items.find((m) => m.iid === Number(text)) : undefined);
    if (found === undefined) throw new TrackerError(`GitLab: Meilenstein „${text.slice(0, MAX_NAME)}“ nicht gefunden (aktive Meilensteine: ${items.map((m) => m.title).slice(0, 20).join(", ") || "keine"})`);
    return found.id;
  }

  private pickType(wanted: string): string {
    const w = wanted.trim().toLowerCase();
    const found = ISSUE_TYPES.find((t) => t === w);
    if (found === undefined) throw new TrackerError(`GitLab: Issue-Typ „${wanted.trim().slice(0, MAX_NAME)}“ ist unbekannt (gültig: ${ISSUE_TYPES.join(", ")})`);
    return found;
  }

  /** Legt ein Issue an. Labels legt GitLab selbst an (Labels `quine:*` nie, außer `quine:vorschlag`; Namen ohne Komma); Typ: `issue`, `incident` oder `task`. */
  async createIssue(project: string, input: GitLabCreateIssueInput): Promise<{ externalId: string; url: string }> {
    const ref = parseProject(project);
    const title = input.title.trim();
    if (title === "") throw new TrackerError("title darf nicht leer sein");
    const labels = [...new Set((input.labels ?? []).map((l) => l.trim()).filter((l) => l !== "" && (!l.startsWith(STATUS_PREFIX) || l === FOLLOW_UP_LABEL)))];
    for (const name of labels) {
      if (name.length > MAX_NAME) throw new TrackerError(`GitLab: Label-Name ist zu lang (höchstens ${MAX_NAME} Zeichen)`);
      if (name.includes(",")) throw new TrackerError("GitLab: Label-Namen dürfen kein Komma enthalten");
    }
    const type = input.type === undefined || input.type.trim() === "" ? undefined : this.pickType(input.type);
    return this.client.call("Issue anlegen", async (signal) => {
      const milestone = input.milestone === undefined || input.milestone.trim() === "" ? undefined : await this.resolveMilestone(ref, input.milestone, signal);
      const res = await this.client.json<{ iid?: unknown; web_url?: unknown }>("POST", `${this.projectPath(ref)}/issues`, {
        body: {
          title: title.slice(0, MAX_TITLE),
          description: input.body,
          ...(labels.length > 0 ? { labels: labels.join(",") } : {}),
          ...(milestone !== undefined ? { milestone_id: milestone } : {}),
          ...(type !== undefined ? { issue_type: type } : {}),
        },
        signal,
      });
      const data = res.data;
      if (typeof data?.iid !== "number" || typeof data.web_url !== "string") throw new TrackerError("GitLab: Issue anlegen: Antwort ohne Nummer oder Adresse");
      return { externalId: formatExternalId(ref, data.iid), url: data.web_url };
    });
  }

  /**
   * Trägt `blockerExternalId` als Blocker von `externalId` ein (Issue-Link `is_blocked_by`, auch über Projekte hinweg). Fehlt die Link-API
   * (403/404/405/501 oder die Antwort, der Typ gehöre nicht zur Stufe) oder legt GitLab Free nur einen anderen Link-Typ an, wird die Zeile
   * `Blocked by: #n` an die Beschreibung angehängt (nur Blocker desselben Projekts; ohne Doppelung). Ein vorhandener Link (409) ist kein Fehler.
   */
  async addBlocker(externalId: string, blockerExternalId: string): Promise<void> {
    const ref = parseExternalId(externalId);
    const blocker = parseExternalId(blockerExternalId);
    const same = blocker.path === ref.path;
    if (same && ref.number === blocker.number) throw new TrackerError("GitLab: Ein Ticket kann sich nicht selbst blockieren");
    await this.client.call("Blocker eintragen", async (signal) => {
      try {
        const res = await this.client.json<{ link_type?: unknown }>("POST", `${this.issuePath(ref)}/links`, {
          body: { target_project_id: blocker.path, target_issue_iid: blocker.number, link_type: "is_blocked_by" },
          signal,
        });
        // Free kennt nur „relates_to“; ein Link anderen Typs ist kein Blocker.
        if (res.data?.link_type === undefined || res.data.link_type === "is_blocked_by") return;
      } catch (error) {
        const status = statusOf(error);
        if (status === 409) return;
        const message = (error as { apiMessage?: unknown }).apiMessage;
        const tier = (status === 400 || status === 402 || status === 422) && typeof message === "string" && /licen[cs]e|tier|premium|ultimate|link_type/i.test(message);
        if (!tier && (status === undefined || !NO_LINKS.has(status))) throw error;
      }
      if (!same) throw new TrackerError("GitLab: Blocker eintragen: Issue-Links sind in dieser Instanz nicht verfügbar, der Rückfall im Ticket-Text gilt nur für Tickets desselben Projekts");
      // Der Blocker muss es geben (404 beim Eintragen kann auch ein fehlendes Ticket meinen).
      await this.client.get<IssueData>(this.issuePath(blocker), undefined, signal);
      const issue = (await this.client.get<IssueData>(this.issuePath(ref), undefined, signal)).data;
      const text = issue.description ?? "";
      if (parseBlockedBy(text).includes(blocker.number)) return;
      await this.client.json("PUT", this.issuePath(ref), { body: { description: appendBlockedBy(text, blocker.number) }, signal });
    });
  }

  /** Die Issue-Typen, die GitLab per REST kennt (fest). */
  async listIssueTypes(project: string): Promise<GitLabNamedItem[]> {
    parseProject(project);
    return ISSUE_TYPES.map((name) => ({ name }));
  }

  /** Setzt den Issue-Typ (Name ohne Beachtung der Schreibweise); ein unbekannter Name wirft mit der Liste der gültigen. */
  async setIssueType(externalId: string, name: string): Promise<void> {
    const ref = parseExternalId(externalId);
    const type = this.pickType(name);
    await this.client.call("Issue-Typ setzen", async (signal) => {
      await this.client.json("PUT", this.issuePath(ref), { body: { issue_type: type }, signal });
    });
  }

  /** Aktueller Typ des Tickets (`null`, wenn die Antwort keinen nennt). */
  async getIssueType(externalId: string): Promise<string | null> {
    const ref = parseExternalId(externalId);
    return this.client.call("Issue-Typ lesen", async (signal) => {
      const issue = (await this.client.get<IssueData>(this.issuePath(ref), undefined, signal)).data;
      return typeof issue.issue_type === "string" && issue.issue_type !== "" ? issue.issue_type : null;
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
}
