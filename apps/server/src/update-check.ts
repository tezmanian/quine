import type { Logger } from "@quine/plugin-sdk";
import { parseDeployNotes, type DeployNote, type DeployNoteKind } from "./build-info.js";
import type { ScmEntry } from "./pull-requests.js";

/**
 * Hinweis auf neue Version: vergleicht den deployten Stand (Build-Commit des Servers) mit `main` des Quine-Repos über das SCM-Plugin
 * (Zusatzmethode `compareToBase` außerhalb des SDK, nur im GitHub-Plugin) und listet die seitdem gemergten PRs mit ihren Hinweisen.
 * Nur Lesen, keine Datenbank. Höchstens ein Abruf je `intervalMs` (Standard 15 min), gleichzeitige Aufrufe teilen eine Anfrage.
 */

export const UPDATE_CHECK_INTERVAL_MS = 15 * 60_000;
/** Feste Befehle (kein Nutzerinput) */
export const UPDATE_COMMANDS: readonly string[] = [
  "deploy/update.sh",
  "# oder einzeln:",
  "git pull",
  "cd deploy",
  "docker compose build",
  "docker compose up -d",
  "docker image prune -f",
];
const MAX_ERROR_LENGTH = 300;

/** Antwort der Zusatzmethode des SCM-Plugins (siehe `BaseComparison` in plugins/scm-github) */
export interface BaseComparisonLike {
  status: "ahead" | "behind" | "diverged" | "identical";
  aheadBy: number;
  baseSha: string;
  commits: { sha: string; message: string; pullNumber?: number }[];
  pulls: { number: number; title: string; url: string; body: string }[];
}
type Comparer = { compareToBase(repoUrl: string, sha: string, base: string): Promise<BaseComparisonLike> };
const canCompare = (scm: unknown): scm is Comparer => typeof (scm as Partial<Comparer>).compareToBase === "function";

export type UpdateState = "current" | "behind" | "diverged" | "unknown" | "not-configured";
/** Warum der Zustand `unknown` ist */
export type UnknownReason = "no-build-sha" | "unsupported" | "error";

export interface UpdateChange {
  number: number;
  title: string;
  url: string;
  notes: DeployNote[];
}
export interface UpdateNote extends DeployNote {
  /** PR, aus dem der Hinweis stammt */
  number: number;
}

export interface UpdateResult {
  state: UpdateState;
  reason?: UnknownReason;
  /** Zeitpunkt der letzten Prüfung (ISO); fehlt, solange nichts geprüft wurde */
  checkedAt?: string;
  deployedSha?: string;
  mainSha?: string;
  /** Zahl der Commits auf main seit dem deployten Stand */
  behind: number;
  /** Gemergte PRs seit dem Deploy (neueste zuerst) */
  changes: UpdateChange[];
  /** Alle Hinweise der PRs, nach Art sortiert (Umgebungsvariable, Worker neu starten, Migration, sonstiges) */
  notes: UpdateNote[];
  commands: string[];
  /** Fehler der letzten Prüfung (der letzte gute Stand bleibt dabei erhalten) */
  error?: string;
}

export interface UpdateCheckDeps {
  /** Aufgelöstes SCM-Plugin; `undefined`, wenn es nicht geladen ist */
  scm: (name: string) => Pick<ScmEntry, "scm" | "defaultBase"> | undefined;
  /** Quine-Repo und SCM-Plugin; ohne `repoUrl` ist nichts konfiguriert */
  repo: { repoUrl: string | undefined; scmName: string };
  /** Build-Commit dieses Servers */
  deployedSha: string | undefined;
  now: () => Date;
  log: Logger;
  intervalMs?: number;
}

const KIND_ORDER: readonly DeployNoteKind[] = ["env", "restart-worker", "migration", "other"];

/** Nur https-Adressen sind Links (der Titel stammt vom Hoster, aber nie als HTML) */
const safeUrl = (url: string): string => (/^https:\/\/[^\s]+$/.test(url) ? url : "");

const errorText = (error: unknown): string => {
  const first = (error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? "";
  return first.length > MAX_ERROR_LENGTH ? `${first.slice(0, MAX_ERROR_LENGTH - 1)}…` : first;
};

const empty = (over: Partial<UpdateResult> & Pick<UpdateResult, "state">): UpdateResult => ({ behind: 0, changes: [], notes: [], commands: [...UPDATE_COMMANDS], ...over });

export class UpdateCheck {
  private readonly intervalMs: number;
  private cached: { at: number; result: UpdateResult } | undefined;
  /** Letzter guter Stand (mit Daten vom SCM), den ein Fehler nicht überschreibt */
  private lastGood: UpdateResult | undefined;
  private inflight: Promise<UpdateResult> | undefined;
  private failing = false;

  constructor(private readonly deps: UpdateCheckDeps) {
    this.intervalMs = deps.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
  }

  /** Ergebnis; ruft das SCM höchstens alle `intervalMs` ab (auch bei Fehlern). Wirft nie. */
  check(): Promise<UpdateResult> {
    const { repo, deployedSha } = this.deps;
    if (repo.repoUrl === undefined) return Promise.resolve(empty({ state: "not-configured" }));
    if (deployedSha === undefined) return Promise.resolve(empty({ state: "unknown", reason: "no-build-sha" }));
    const t = this.deps.now().getTime();
    if (this.cached && t - this.cached.at >= 0 && t - this.cached.at < this.intervalMs) return Promise.resolve(this.cached.result);
    this.inflight ??= this.fetchOnce(repo.repoUrl, repo.scmName, deployedSha).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async fetchOnce(repoUrl: string, scmName: string, deployedSha: string): Promise<UpdateResult> {
    const checkedAt = this.deps.now();
    const entry = this.deps.scm(scmName);
    let result: UpdateResult;
    if (!entry || !canCompare(entry.scm)) {
      // Das Plugin kann den Vergleich nicht: kein Banner, nur der Hinweis „nicht prüfbar“; kein Abruf, also auch kein Wartezeit-Problem
      result = empty({ state: "unknown", reason: "unsupported", deployedSha, checkedAt: checkedAt.toISOString() });
    } else {
      try {
        const cmp = await entry.scm.compareToBase(repoUrl, deployedSha, entry.defaultBase);
        result = this.toResult(cmp, deployedSha, checkedAt);
        this.lastGood = result;
        if (this.failing) this.deps.log.info("Prüfung auf neue Version wieder möglich");
        this.failing = false;
      } catch (error) {
        const message = errorText(error);
        if (!this.failing) this.deps.log.warn("Prüfung auf neue Version fehlgeschlagen", { message });
        this.failing = true;
        result = this.lastGood
          ? { ...this.lastGood, error: message }
          : empty({ state: "unknown", reason: "error", deployedSha, checkedAt: checkedAt.toISOString(), error: message });
      }
    }
    // Auch nach einem Fehler gilt die volle Wartezeit
    this.cached = { at: checkedAt.getTime(), result };
    return result;
  }

  private toResult(cmp: BaseComparisonLike, deployedSha: string, checkedAt: Date): UpdateResult {
    const changes: UpdateChange[] = cmp.pulls.map((p) => ({ number: p.number, title: p.title, url: safeUrl(p.url), notes: parseDeployNotes(p.body) }));
    const notes: UpdateNote[] = changes
      .flatMap((c) => c.notes.map((n) => ({ ...n, number: c.number })))
      .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
    const base = { deployedSha, mainSha: cmp.baseSha, checkedAt: checkedAt.toISOString() };
    // `behind` des Plugins: main liegt vor dem deployten Stand. Liegt der deployte Stand vor main (lokaler Build), gibt es nichts nachzuziehen.
    if (cmp.status === "identical" || cmp.status === "behind") return empty({ state: "current", ...base });
    return empty({ state: cmp.status === "diverged" ? "diverged" : "behind", behind: cmp.aheadBy, changes, notes, ...base });
  }
}
