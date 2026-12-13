import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_CODEOWNERS_BYTES, ownersOfFiles, parseCodeowners, type Codeowner, type CodeownersRule } from "@quine/core";
import type { Id, Logger, Plan, Project, ScmProvider, Task } from "@quine/plugin-sdk";
import type { TicketIdentities } from "./ticket-identity.js";

/**
 * Zuständigkeit aus CODEOWNERS (Entscheidung folgt der Aufgabe „Zuständigkeit aus CODEOWNERS“): Der Worker liest CODEOWNERS aus dem
 * Standard-Branch und meldet den Text mit dem Plan; der Server parst ihn (`@quine/core`), ordnet Besitzer über die Ticket-Logins
 * (`TicketIdentities`, Entscheidung 0038) Benutzern zu und bestimmt die Zuständigen je Bereich.
 *
 * `owners.mode`: `off` (Standard, nichts passiert), `info` (anzeigen), `route` (zusätzlich ansprechen). Rechte vergibt nichts davon:
 * Wer freigeben oder prüfen darf, bestimmen weiter die Rechte im Projekt und `approvers`. Erwähnt werden nur Logins mit zugeordnetem
 * Quine-Benutzer (höchstens `MAX_MENTIONS`); Teams, E-Mail-Adressen und unbekannte Logins werden nie erwähnt. Mehrdeutige oder
 * gesperrte Konten gelten als nicht zuordenbar (fail closed).
 */

export type OwnersMode = "off" | "info" | "route";

export const MAX_MENTIONS = 5;
const MAX_AREAS = 30;
const MAX_NAMES = 10;
const MAX_REQUESTED = 500;

export interface OwnerView {
  ref: string;
  kind: Codeowner["kind"];
  /** Quine-Benutzer, soweit zuordenbar */
  userId?: Id;
  username?: string;
  canApprove: boolean;
  canReview: boolean;
}

export interface AreaView {
  area: string;
  files: string[];
  owners: OwnerView[];
}

const stateFile = (dataDir: string): string => join(dataDir, "codeowners.json");

interface ProjectState {
  text: string;
  at: string;
  requested: string[];
}
interface State {
  projects: Record<Id, ProjectState>;
}

export interface OwnersDeps {
  dataDir: string;
  /** Wirksamer `owners.mode` des Projekts */
  mode: (projectId: Id) => OwnersMode;
  /** Ticket-Logins → Benutzer; ohne Konten: nichts ist zuordenbar */
  identities: () => Pick<TicketIdentities, "resolve" | "applies"> | undefined;
  /** Anzeigename eines Benutzers */
  userName?: (userId: Id) => Promise<string | undefined>;
  getProject: (id: Id) => Promise<Project | undefined>;
  plansOf: (taskId: Id) => Promise<Plan[]>;
  log: Pick<Logger, "warn">;
}

/** Entfernt Zeichen, die in Markdown-Code stören */
const code = (text: string): string => `\`${text.replace(/[`\r\n]/g, "'").slice(0, 120)}\``;

export class Owners {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: OwnersDeps) {}

  mode(projectId: Id): OwnersMode {
    return this.deps.mode(projectId);
  }

  private async load(): Promise<State> {
    if (this.state) return this.state;
    try {
      const raw = JSON.parse(await readFile(stateFile(this.deps.dataDir), "utf8")) as { projects?: Record<string, Partial<ProjectState>> };
      const projects: Record<Id, ProjectState> = {};
      for (const [id, p] of Object.entries(raw.projects ?? {})) {
        if (typeof p?.text !== "string") continue;
        projects[id] = { text: p.text, at: typeof p.at === "string" ? p.at : "", requested: Array.isArray(p.requested) ? p.requested.filter((k): k is string => typeof k === "string") : [] };
      }
      this.state = { projects };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("codeowners.json unlesbar: wird als leer behandelt", { message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
      this.state = { projects: {} };
    }
    return this.state;
  }

  private save(): Promise<void> {
    const run = async (): Promise<void> => {
      const file = stateFile(this.deps.dataDir);
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(this.state ?? { projects: {} }), "utf8");
      await rename(tmp, file);
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** CODEOWNERS-Text des Projekts, vom Worker mit dem Plan gemeldet; leer löscht ihn. Bei `off` und zu großem Text: nichts. */
  async record(projectId: Id, text: string): Promise<void> {
    if (this.mode(projectId) === "off") return;
    try {
      const state = await this.load();
      if (text.trim() === "") {
        if (!state.projects[projectId]) return;
        delete state.projects[projectId];
      } else {
        if (Buffer.byteLength(text, "utf8") > MAX_CODEOWNERS_BYTES) return;
        state.projects[projectId] = { text, at: new Date().toISOString(), requested: state.projects[projectId]?.requested ?? [] };
      }
      await this.save();
    } catch (error) {
      this.deps.log.warn("CODEOWNERS konnte nicht gespeichert werden", { projectId, message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
    }
  }

  private async rules(projectId: Id): Promise<CodeownersRule[]> {
    const text = (await this.load()).projects[projectId]?.text;
    return text === undefined ? [] : parseCodeowners(text).rules;
  }

  /** Dateien eines Plans: ohne Dateien mit Repo-Präfix (`web:src/x`), CODEOWNERS gilt nur für das Haupt-Repo */
  private mainFiles(files: readonly string[]): string[] {
    return files.filter((f) => !/^[a-z0-9-]{1,20}:/.test(f));
  }

  /** Zuständige je Bereich für Dateien; bei `off` oder ohne CODEOWNERS leer */
  async areasFor(project: Pick<Project, "id" | "trackerPlugin">, files: readonly string[]): Promise<AreaView[]> {
    if (this.mode(project.id) === "off") return [];
    const rules = await this.rules(project.id);
    if (rules.length === 0) return [];
    const areas = ownersOfFiles(rules, this.mainFiles(files)).slice(0, MAX_AREAS);
    const cache = new Map<string, OwnerView>();
    const view = async (o: Codeowner): Promise<OwnerView> => {
      const key = `${o.kind}:${o.ref.toLowerCase()}`;
      const known = cache.get(key);
      if (known) return known;
      const result: OwnerView = { ref: o.ref, kind: o.kind, canApprove: false, canReview: false };
      const identities = this.deps.identities();
      if (o.kind === "user" && project.trackerPlugin !== undefined && identities?.applies(project.trackerPlugin)) {
        try {
          const identity = await identities.resolve(project.trackerPlugin, o.ref, project.id);
          if (identity.kind === "user" && !identity.disabled) {
            result.userId = identity.userId;
            const name = await this.deps.userName?.(identity.userId);
            if (name !== undefined) result.username = name.slice(0, 80);
            result.canApprove = identity.can("plan.approve");
            result.canReview = identity.can("task.manage");
          }
        } catch (error) {
          this.deps.log.warn("Besitzer konnte keinem Benutzer zugeordnet werden", { message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
        }
      }
      cache.set(key, result);
      return result;
    };
    const out: AreaView[] = [];
    for (const a of areas) out.push({ area: a.area, files: a.files.slice(0, 20), owners: await Promise.all(a.owners.map(view)) });
    return out;
  }

  /** Bereiche für die Web-UI (Aufgabenseite); `undefined` bei `off` */
  async viewFor(task: Task): Promise<AreaView[] | undefined> {
    if (this.mode(task.projectId) === "off") return undefined;
    const project = await this.deps.getProject(task.projectId);
    if (!project) return undefined;
    const plan = (await this.deps.plansOf(task.id)).filter((p) => p.approval?.decision !== "rejected").at(-1);
    return plan ? this.areasFor(project, plan.files) : [];
  }

  /** Logins zum Erwähnen: nur zugeordnete Benutzer mit dem jeweiligen Recht, höchstens `MAX_MENTIONS`, ohne Doppelte */
  mentionsOf(areas: readonly AreaView[], right: "canApprove" | "canReview"): string[] {
    const seen = new Set<string>();
    for (const a of areas) {
      for (const o of a.owners) {
        if (o.kind !== "user" || o.userId === undefined || !o[right]) continue;
        seen.add(o.ref);
        if (seen.size >= MAX_MENTIONS) return [...seen];
      }
    }
    return [...seen];
  }

  /** Abschnitt „Zuständige“ für Kommentare (Markdown, entschärft); `route` ergänzt den Hinweis mit Erwähnungen der Freigeber */
  sectionOf(areas: readonly AreaView[], mode: OwnersMode): string {
    if (mode === "off" || areas.length === 0) return "";
    const lines = areas.map((a) => `- ${code(a.area)}: ${a.owners.map((o) => code(o.kind === "team" ? `@${o.ref}` : o.ref)).join(", ")}`);
    let text = `### Zuständige (CODEOWNERS)\n\n${lines.join("\n")}`;
    if (mode === "route") {
      const mentions = this.mentionsOf(areas, "canApprove");
      if (mentions.length > 0) text += `\n\nFreigabe zusätzlich angefragt bei: ${mentions.map((m) => `@${m}`).join(" ")} (es zählen weiter die Rechte im Projekt und \`approvers\`).`;
    }
    return text;
  }

  /** Abschnitt für den Plan-Kommentar; leer bei `off` oder ohne Treffer */
  async planSection(project: Project, plan: Pick<Plan, "files">): Promise<string> {
    const mode = this.mode(project.id);
    if (mode === "off") return "";
    return this.sectionOf(await this.areasFor(project, plan.files), mode);
  }

  /** Namen der Zuständigen für Benachrichtigungen (nur bei `route`); ohne Erwähnung, höchstens 10 */
  async noteFor(task: Task): Promise<string | undefined> {
    if (this.mode(task.projectId) !== "route") return undefined;
    const areas = await this.viewFor(task);
    if (!areas || areas.length === 0) return undefined;
    const names = new Set<string>();
    for (const a of areas) for (const o of a.owners) if (names.size < MAX_NAMES) names.add(o.ref);
    return names.size === 0 ? undefined : `Zuständig: ${[...names].join(", ")}`;
  }

  /**
   * Review-Anfrage am Pull Request (nur `route`): ein Kommentar mit Erwähnung der Zuständigen der geänderten Dateien, einmal je PR
   * (auch nach einem Neustart). Das SDK hat keine echte Reviewer-Anfrage (siehe inbox/).
   */
  async requestReview(task: Task, project: Project, scm: Pick<ScmProvider, "comment"> & Partial<Pick<ScmProvider, "listPullRequestFiles">>, pr: { number: number }, withMarker: (text: string) => string): Promise<boolean> {
    if (this.mode(project.id) !== "route") return false;
    const key = `${task.id}#${pr.number}`;
    const state = await this.load();
    if (state.projects[project.id]?.requested.includes(key)) return false;
    let files: string[] | undefined;
    if (typeof scm.listPullRequestFiles === "function") files = await scm.listPullRequestFiles(project.repoUrl, pr.number).catch(() => undefined);
    if (files === undefined) files = (await this.deps.plansOf(task.id)).filter((p) => p.approval?.decision !== "rejected").at(-1)?.files ?? [];
    const areas = await this.areasFor(project, files);
    const mentions = this.mentionsOf(areas, "canReview");
    const entry = state.projects[project.id];
    if (!entry) return false; // ohne gespeicherte CODEOWNERS gibt es nichts zu vermerken
    if (mentions.length > 0) {
      const lines = areas.filter((a) => a.owners.some((o) => mentions.includes(o.ref))).map((a) => `- ${code(a.area)}`);
      const text = `Review angefragt (Zuständige laut CODEOWNERS): ${mentions.map((m) => `@${m}`).join(" ")}\n\nBetroffene Bereiche:\n${lines.join("\n")}`;
      await scm.comment(project.repoUrl, pr.number, withMarker(text));
    }
    entry.requested.push(key);
    if (entry.requested.length > MAX_REQUESTED) entry.requested.splice(0, entry.requested.length - MAX_REQUESTED);
    await this.save();
    return mentions.length > 0;
  }
}
