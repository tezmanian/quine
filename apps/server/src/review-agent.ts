import { fetchOwnDiff, type DeltaChange, type HunkMap } from "./review-delta.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { InvalidTransitionError } from "@quine/core";
import { latestRuns, type CiRepair, type ReviewAgentFix } from "./ci-repair.js";
import type { LearningEvents } from "./learning-events.js";
import type { ReviewOutcome, ReviewStats } from "./review-stats.js";
import type { RunAgentStore } from "./agent-options.js";
import { limitText, MAX_REVIEW_TEXT } from "./quine-commands.js";
import type { BoolSettingDef, ChoiceSettingDef, IntSettingDef, SettingsService } from "./settings.js";
import { REGISTRY } from "./settings.js";
import type { Id, Logger, Project, Task } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import { planCheckViewSchema, type PlanCheckView } from "./plan-check.js";
import { latestPullRequest, type ScmRegistry } from "./pull-requests.js";
import { orderMembers, type PrGroupStore } from "./pr-groups.js";
import type { TaskService } from "./task-service.js";
import { neutralize, withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";

/**
 * Review-Agent (Entscheidung 0022, Baustein C): Ein Job der Phase `review` prüft den Branch einer Aufgabe in `in-review` nur lesend.
 *
 * Der Server hält je Aufgabe fest (`<dataDir>/review-agent.json`, atomar geschrieben):
 *  - `pending`: der Commit, der noch geprüft werden soll (gesetzt nach dem Öffnen des PR bzw. nach jedem neuen Push);
 *  - `reviewed`: Commits, für die ein Review-Job vergeben wurde (je Commit höchstens ein Review);
 *  - `gated`: Commits, für die schon ein Änderungswunsch des Review-Agenten ausgelöst wurde (`review.agent` = `gate`);
 *  - `gateRequests`: Zähler der Änderungswünsche des Review-Agenten ohne menschliches Zutun. Höchstens einer; nur ein Mensch
 *    (Web-UI oder PR-Review) setzt ihn zurück (`resetGate`), der Review-Agent nie.
 * und je Lauf das Ergebnis (Befunde oder Hinweis), weil das SDK am Lauf kein Feld dafür hat.
 *
 *  - `fixRounds` / `fixed` (`review.agent` = `fix`, Entscheidung 0027 C): Zähler der Nachbesserungen, die der Review-Agent ausgelöst hat (nur
 *    ein Mensch setzt ihn zurück, `resetGate`), und Commits, für die schon nachgebessert bzw. „bitte ansehen“ kommentiert wurde.
 *    Die Läufe zählen in `fixRuns` (`ci.json`, Besitzer: `CiRepair`) und `fix.maxRuns` mit.
 *
 * Reihenfolge gegen Doppeltes: Erst der Merker, dann die Aktion (Kommentar, Änderungswunsch). Stürzt der Server dazwischen ab,
 * fehlt höchstens ein Kommentar bzw. Änderungswunsch; nie entsteht einer doppelt. Eine kaputte Datei gilt als „nichts gemerkt“
 * (mit Warnung). Nur der Server schreibt sie.
 */

/** Grenzen der Ergebnisse (der Worker kürzt entsprechend, der Server lehnt Größeres ab) */
export const MAX_FINDINGS = 50;
export const MAX_FILE = 300;
export const MAX_REASON = 2000;
export const MAX_NOTICE = 500;
const MAX_COMMENT_FINDINGS = 30;

export const findingSchema = z
  .object({
    severity: z.enum(["important", "minor"]),
    file: z.string().max(MAX_FILE),
    line: z.number().int().min(1).max(10_000_000).optional(),
    reason: z.string().max(MAX_REASON),
    /** Einordnung (`review.changes = auto`): `plan` = nur Tests, Doku oder Umfang innerhalb des freigegebenen Plans, `beyond` = darüber hinaus; fehlt = `beyond` */
    scope: z.enum(["plan", "beyond"]).optional(),
    /** Kennzeichnung einer Ausnahme in einer Folgerunde (`review.followUpScope = fix`): ein wichtiger Befund in unverändertem Code ist nur bei Sicherheit, Datenverlust oder Verstoß gegen eine harte Regel erlaubt */
    exception: z.enum(["security", "data-loss", "hard-rule"]).optional(),
  })
  .strict();
export type Finding = z.infer<typeof findingSchema>;

export const MAX_CHECKED = 20;
export const MAX_CHECKED_ITEM = 100;
export const MAX_CHECKED_NOTE = 500;

/** Ein Punkt der Prüfliste des Review-Agenten (Schlüssel, ok, Notiz was angesehen wurde) */
export const checkedSchema = z
  .object({
    item: z.string().max(MAX_CHECKED_ITEM),
    ok: z.boolean(),
    note: z.string().max(MAX_CHECKED_NOTE),
  })
  .strict();
export type Checked = z.infer<typeof checkedSchema>;

/**
 * Einordnung der wichtigen Befunde für `review.changes = auto`: `fix` = alle wichtigen Befunde sind `scope: "plan"` (direkt nachbessern),
 * `replan` = mindestens einer ist `beyond` oder ohne Einordnung (sicher: neuer Plan), `none` = keine wichtigen Befunde. Reine Funktion.
 */
export function classifyFindings(findings: readonly Pick<Finding, "severity" | "scope">[]): "fix" | "replan" | "none" {
  const important = findings.filter((f) => f.severity === "important");
  if (important.length === 0) return "none";
  return important.every((f) => f.scope === "plan") ? "fix" : "replan";
}

/** Grenzen von `changedLines` (der Worker lässt die Angabe weg, wenn sie größer wäre: dann keine Herabstufung) */
export const MAX_CHANGED_FILES = 500;
export const MAX_CHANGED_RANGES = 200;
/** Abstand in Zeilen, den ein Befund von einer geänderten Zeile haben darf, damit er noch als „geänderter Code“ gilt (Reviewer raten die Zeile gelegentlich) */
export const LINE_TOLERANCE = 3;

/** Geänderte Zeilenbereiche (neue Seite, `[von, bis]` einschließlich) je Datei seit dem zuletzt geprüften Commit; `[]` = Datei geändert ohne Zeilenbereiche (gelöscht oder binär) */
export const changedLinesSchema = z
  .record(z.string().max(MAX_FILE), z.array(z.tuple([z.number().int().min(1).max(10_000_000), z.number().int().min(1).max(10_000_000)])).max(MAX_CHANGED_RANGES))
  .refine((r) => Object.keys(r).length <= MAX_CHANGED_FILES, "zu viele Dateien");
export type ChangedLines = z.infer<typeof changedLinesSchema>;

/** `review` im Ergebnis eines review-Jobs: Befunde, oder ein Hinweis, wenn die Datei des Agenten fehlte oder ungültig war */
export const reviewResultSchema = z
  .object({
    findings: z.array(findingSchema).max(MAX_FINDINGS).optional(),
    /** Prüfliste; fehlt bei älteren Workern und bei ungültigem Review (dann steht `notice`) */
    checked: z.array(checkedSchema).max(MAX_CHECKED).optional(),
    notice: z.string().max(MAX_NOTICE).optional(),
    /** Nur bei Folgerunden (`review.followUpScope = fix`): Zeilen, die der Fix seit dem zuletzt geprüften Commit geändert hat; fehlt bei älteren Workern oder wenn git scheiterte */
    changedLines: changedLinesSchema.optional(),
  })
  .strict();
export type ReviewResult = z.infer<typeof reviewResultSchema>;

const storedResultSchema = z.object({
  taskId: z.string(),
  commit: z.string(),
  at: z.string(),
  findings: z.array(findingSchema).default([]),
  /** Prüfliste; fehlt in älteren Dateien und Exporten */
  checked: z.array(checkedSchema).optional(),
  notice: z.string().optional(),
  /** Übernahme des Ergebnisses eines früheren Kopfs ohne Änderung am PR (`markReviewedUnchanged`): der Vermerk macht sie nicht ungültig */
  adopted: z.literal(true).optional(),
  /** Dieses Ergebnis löste eine Nachbesserung aus: Runde `round` von `of` (`review.agent` = `fix`) */
  fix: z.object({ round: z.number().int().min(1), of: z.number().int().min(1) }).optional(),
  /** PR-Gruppe (Entscheidung 0039, Baustein B): die Köpfe aller Repos, die dieses gemeinsame Review gesehen hat; es gilt für jeden von ihnen */
  members: z.array(z.object({ repoId: z.string(), headSha: z.string() })).optional(),
  /** `delta`: Delta-Review nach Merge von main (`review.deltaAfterMerge`): prüft nur die geänderten Stellen, gilt zusammen mit dem Review von `baseCommit` */
  mode: z.literal("delta").optional(),
  baseCommit: z.string().optional(),
});
export type StoredReview = z.infer<typeof storedResultSchema>;

const taskStateSchema = z.object({
  pending: z.string().optional(),
  reviewed: z.array(z.string()).default([]),
  gated: z.array(z.string()).default([]),
  gateRequests: z.number().int().min(0).default(0),
  /** Commits, deren ungültiges Review (`review.agent` = `gate`) schon einmal wiederholt wurde; fehlt in älteren Dateien */
  retried: z.array(z.string()).default([]),
  /** Nachbesserungen, die der Review-Agent ausgelöst hat (`review.agent` = `fix`); fehlt in älteren Dateien */
  fixRounds: z.number().int().min(0).default(0),
  fixed: z.array(z.string()).default([]),
  /** Schlüssel (Datei + Begründung) wichtiger Befunde, die ein Nachbesserungslauf schon bearbeitet hat (`fix.reviewFirst`); fehlt in älteren Dateien */
  addressed: z.array(z.string()).default([]),
  /** Dateien des PR (inklusive später gelöschter oder zurückgenommener) beim zuletzt geprüften Commit; fehlt in älteren Dateien */
  prFiles: z.array(z.string()).optional(),
  /** Hashes der Hunks des eigenen PR-Diffs je Datei beim Commit `commit` (Vergleichsbasis für `review.deltaAfterMerge`); fehlt in älteren Zuständen und ohne Patches */
  prHunks: z.object({ commit: z.string(), files: z.record(z.array(z.string())), mainHead: z.string().optional() }).optional(),
  /** Vorgemerkter Delta-Review: der Kopf, der zuletzt voll bzw. als Delta geprüfte Kopf davor und die geänderten Stellen */
  pendingDelta: z.object({ commit: z.string(), base: z.string(), changes: z.array(z.object({ file: z.string(), patch: z.string() })) }).optional(),
  /** Köpfe, deren laufendes Review ein Delta-Review ist (Kopf → Basis); wird mit dem Ergebnis geräumt */
  deltas: z.record(z.string()).default({}),
  /** Plan-Abgleich des Builds je Kopf-Commit (entschärft; `build.planCheck`), höchstens die letzten 5; fehlt in älteren Dateien */
  planChecks: z.record(planCheckViewSchema).default({}),
  /** Zeitpunkt, an dem `pending` vorgemerkt wurde (`review.waitForCi`); fehlt in älteren Dateien (dann nicht gesperrt) */
  pendingAt: z.string().optional(),
});
export type ReviewTaskState = z.infer<typeof taskStateSchema>;
/** Zustand einer Aufgabe im Export (Entscheidung 0024): der Zustand je Aufgabe plus die Ergebnisse ihrer Läufe (je Lauf-ID). */
export const exportedReviewAgentSchema = taskStateSchema.extend({ results: z.record(storedResultSchema).default({}) });
export type ExportedReviewAgent = z.infer<typeof exportedReviewAgentSchema>;
const stateSchema = z.object({
  tasks: z.record(taskStateSchema).default({}),
  results: z.record(storedResultSchema).default({}),
});
type State = z.infer<typeof stateSchema>;

export type ReviewMode = "off" | "advise" | "gate" | "fix";

const MODE_DEF = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "review.agent" && e.type === "choice");
const ROUNDS_DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "review.fixRounds" && e.type === "int");
const CHANGES_DEF = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "review.changes" && e.type === "choice");
const DELTA_DEF = REGISTRY.find((e): e is BoolSettingDef => e.key === "review.deltaAfterMerge" && e.type === "bool");
const FOLLOW_UP_SCOPE_DEF = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "review.followUpScope" && e.type === "choice");
const MAX_RUNS_DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "fix.maxRuns" && e.type === "int");
const WAIT_MODE_DEF = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "review.waitForCi" && e.type === "choice");
const WAIT_MINUTES_DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "review.waitForCiMinutes" && e.type === "int");
/** `review.waitForCi`: Ohne gemeldete Checks wartet das Review nach der Vormerkung nur so lange (der Hoster legt die Checks kurz nach dem Push an) */
const NO_CHECKS_GRACE_MS = 2 * 60_000;
/** Roten Jobs des Kopfes, die der Server sich merkt (nur für die Anzeige im Log, nicht für die Entscheidung) */
const MAX_RED_NAMES = 20;
/** CI-Stand eines Kopfes, wie ihn `CiRepair.evaluate` zuletzt gesehen hat (nur im Speicher) */
export type CiSeenState = "none" | "running" | "done";
interface CiSeen {
  headSha: string;
  repoId?: string;
  state: CiSeenState;
  red: string[];
}
const REVIEW_FIRST_DEF = REGISTRY.find((e): e is BoolSettingDef => e.key === "fix.reviewFirst" && e.type === "bool");
/** `review.followUp` im Claim (nur bei `review.followUpScope = fix`) */
export type FollowUpClaim = { round: "first" } | { round: "follow-up"; sinceSha: string; findings: { file: string; line?: number; reason: string; exception?: NonNullable<Finding["exception"]> }[] };
/** Befunde der Vorrunde im Claim: Anzahl und Länge der Begründung */
const MAX_FOLLOW_UP_FINDINGS = 20;
const MAX_FOLLOW_UP_REASON = 500;
/** Höchstzahl gemerkter Plan-Abgleiche je Aufgabe (nach Kopf-Commit) */
const MAX_PLAN_CHECKS = 5;
/** Höchstzahl gemerkter bearbeiteter Befunde je Aufgabe (die ältesten fallen heraus) */
const MAX_ADDRESSED = 200;
/** Höchstzahl der Befunde in der Meldung „nie bearbeitet“ */
const MAX_NOTE_FINDINGS = 5;
/** Schlüssel eines Befunds: Datei und Begründung (normalisiert), damit ein Review auf dem Merge-Commit denselben Befund wiedererkennt */
export const findingKey = (f: Pick<Finding, "file" | "reason">): string => `${f.file}\n${f.reason.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 120)}`;
/** CI-Daten für den Reviewer: höchstens so viele Läufe, Namen höchstens so lang */
const MAX_CI_RUNS = 40;
const MAX_CI_NAME = 100;
/** Delta-Auftrag eines review-Jobs: der Basis-Kopf und die geänderten Stellen (fremder Text, der Worker entschärft ihn) */
export interface ReviewDelta {
  base: string;
  changes: DeltaChange[];
}
/** Höchstzahl gemerkter Delta-Köpfe je Aufgabe */
const MAX_DELTAS = 10;
export interface ReviewCi {
  runs: { name: string; status: "queued" | "in_progress" | "completed"; conclusion?: string }[];
  /** `review.waitForCi`: Die Wartezeit ist abgelaufen, die CI war beim Start des Reviews nicht fertig (bzw. nicht grün) */
  notFinished?: boolean;
}
/** Höchstlänge einer Kette von Delta-Reviews (Schutz gegen Zyklen im Zustand) */
const MAX_DELTA_CHAIN = 10;
/** Ein Ergebnis ohne die Felder des Delta-Reviews (für die Übernahme als eigenständiges Ergebnis) */
function withoutDelta(stored: StoredReview): StoredReview {
  const { mode: _mode, baseCommit: _base, ...rest } = stored;
  void _mode;
  void _base;
  return rest;
}
/** Ein ungültiges Review: Hinweis ohne Befunde, und keine Übernahme eines gültigen Ergebnisses (`adopted`). */
export function isInvalidReview(r: Pick<StoredReview, "notice" | "findings" | "adopted">): boolean {
  return r.notice !== undefined && r.findings.length === 0 && r.adopted !== true;
}
const COMMIT_RE = /^[0-9a-f]{40,64}$/;

export interface ReviewAgentDeps {
  uow: UnitOfWork;
  settings: Pick<SettingsService, "resolve">;
  scm: ScmRegistry;
  dataDir: string;
  now: () => Date;
  log: Logger;
  /** Rohdaten für den Lernlauf (Entscheidung 0033): wichtige Befunde mit Ausgang; ohne: nichts */
  learning?: Pick<LearningEvents, "record">;
  /** Kennzahlen der Trefferquote (Entscheidung 0033): je Review Befunde und Ausgang; ohne: nichts */
  stats?: Pick<ReviewStats, "recordReview">;
  /** Reviewer-Agent je Lauf (Entscheidung 0036); ohne: unbekannt */
  runAgents?: Pick<RunAgentStore, "get">;
  /** Build-Stand des Servers und der Worker (aus deren Meldungen) für den Hinweis bei unbekannten Prüfpunkten; ohne: Versionen fehlen im Log */
  versions?: () => { server?: string | undefined; workers: readonly string[] };
  /** PR-Gruppen (Entscheidung 0039, Baustein B): ein gemeinsames Review aller PRs der Aufgabe; ohne: ein PR je Aufgabe */
  prGroups?: Pick<PrGroupStore, "get">;
}

/** Ein PR der Aufgabe: bei einer PR-Gruppe je Mitglied, sonst der jüngste PR des Projekts (`repoId` fehlt dann) */
export interface TaskPr {
  repoId?: string;
  main?: boolean;
  scmPlugin: string;
  repoUrl: string;
  number: number;
  base?: string;
  headSha?: string;
}

/** `<repo-id>:pfad` → Repo und Pfad; ohne bekannten Präfix gehört der Befund zum ersten Repo. */
function splitRepoFile(file: string, known: ReadonlySet<string>, first: string): { repoId: string; file: string } {
  const colon = file.indexOf(":");
  if (colon > 0 && known.has(file.slice(0, colon))) return { repoId: file.slice(0, colon), file: file.slice(colon + 1) };
  return { repoId: first, file };
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

/** Aus Text des Agenten (fremd) einen Namen für eine Zeile machen: keine Backticks, keine Zeilenumbrüche, entschärft. */
const plain = (text: string, max: number): string => neutralize(text.replace(/[`\r\n]+/g, " ").trim()).slice(0, max);

const where = (f: Finding): string => (f.file === "" ? "" : `${plain(f.file, MAX_FILE)}${f.line === undefined ? "" : `:${f.line}`}: `);

/** Eine Zeile je Befund: `- [wichtig] Datei:Zeile: Begründung` (Begründung entschärft, ohne Zeilenumbruch). */
export function findingLine(f: Finding): string {
  return `- [${f.severity === "important" ? "wichtig" : "gering"}${f.exception === undefined ? "" : `, Ausnahme: ${f.exception}`}] ${where(f)}${plain(f.reason, MAX_REASON)}`;
}

/** Hinweis im PR, wenn auch die Wiederholung kein gültiges Review brachte (`review.agent` = `gate`) */
export const INVALID_REVIEW_NOTE = "Review ungültig, bitte von Hand prüfen.";

/** Schlüssel der Prüfliste, die dieser Server kennt (Spiegel von `REVIEW_CHECKLIST` im Worker); andere sind „weitere Punkte“ (nur ein Hinweis) */
export const KNOWN_CHECKED_KEYS: readonly string[] = ["plan", "vorgaben", "tests", "technik", "doku", "behavior", "security", "claims"];

/** Unbekannte Schlüssel einer Prüfliste (getrimmt, ohne Wiederholungen) */
export function unknownCheckedKeys(checked: readonly Checked[] | undefined): string[] {
  return [...new Set((checked ?? []).map((c) => c.item.trim()).filter((i) => !KNOWN_CHECKED_KEYS.includes(i)))];
}

/** Die Prüfliste als zugeklappter Block; Zeilen aus fremdem Text sind entschärft, der Block selbst ist eigener Text. Leer ohne Liste. */
export function checkedBlock(checked: readonly Checked[] | undefined): string {
  if (checked === undefined || checked.length === 0) return "";
  const line = (c: Checked): string => `- ${c.ok ? "ok" : "**beanstandet**"} ${plain(c.item, MAX_CHECKED_ITEM)}: ${plain(c.note, MAX_CHECKED_NOTE)}`;
  const known = checked.filter((c) => KNOWN_CHECKED_KEYS.includes(c.item.trim()));
  const extra = checked.filter((c) => !KNOWN_CHECKED_KEYS.includes(c.item.trim()));
  const ok = known.filter((c) => c.ok).length;
  const lines = known.map(line);
  if (extra.length > 0) lines.push(...(lines.length > 0 ? [""] : []), "**Weitere Punkte (dem Server unbekannt):**", "", ...extra.map(line));
  const more = extra.length > 0 ? `, ${extra.length} ${extra.length === 1 ? "weiterer Punkt" : "weitere Punkte"}` : "";
  return `<details><summary>Prüfliste (${ok} von ${known.length} ohne Beanstandung${more})</summary>\n\n${lines.join("\n")}\n\n</details>`;
}

/** Vermerk an einem herabgestuften Befund */
export const DOWNGRADE_NOTE = "Herabgestuft: Folgerunde, Zeile vom Fix nicht geändert";

/**
 * Folgerunde (`review.followUpScope = fix`): Ein wichtiger Befund ohne Kennzeichnung (`exception`), dessen Datei der Fix nicht geändert hat
 * oder dessen Zeile (mit `LINE_TOLERANCE` Zeilen Spielraum) in keinem geänderten Bereich liegt, wird „gering“ (ohne `scope`, mit Vermerk).
 * Ohne Zeile zählt die Datei: geändert = bleibt wichtig; ebenso bei leerer Bereichsliste (gelöschte oder binär geänderte Datei). Ohne Datei oder bei einem anderen Repo einer PR-Gruppe (keine Angabe dazu) bleibt
 * der Befund. Befunde, die einem wichtigen Befund der Vorrunde (`previous`) entsprechen, bleiben wichtig. Reine Funktion.
 */
export function enforceFollowUpScope(findings: readonly Finding[], changedLines: ChangedLines, group?: { known: ReadonlySet<string>; first: string }, previous: readonly Pick<Finding, "file" | "line" | "reason">[] = []): { findings: Finding[]; downgraded: number } {
  let downgraded = 0;
  const previousKeys = new Set(previous.map(findingKey));
  const out = findings.map((f) => {
    if (f.severity !== "important" || f.exception !== undefined || f.file === "") return f;
    // Ein unbehobener Befund der Vorrunde (gleiche Datei und Begründung, oder gleiche Datei und Zeile) bleibt wichtig
    if (previousKeys.has(findingKey(f)) || (f.line !== undefined && previous.some((p) => p.file === f.file && p.line === f.line))) return f;
    let file = f.file;
    if (group !== undefined) {
      const split = splitRepoFile(f.file, group.known, group.first);
      if (split.repoId !== group.first) return f;
      file = split.file;
    }
    const ranges = Object.hasOwn(changedLines, file) ? changedLines[file] : undefined;
    const changed = ranges !== undefined && (ranges.length === 0 || f.line === undefined || ranges.some(([from, to]) => f.line! >= from - LINE_TOLERANCE && f.line! <= to + LINE_TOLERANCE));
    if (changed) return f;
    downgraded += 1;
    const { scope: _scope, ...rest } = f;
    const note = ` (${DOWNGRADE_NOTE})`;
    return { ...rest, severity: "minor" as const, reason: `${f.reason.slice(0, MAX_REASON - note.length)}${note}` };
  });
  return { findings: out, downgraded };
}

/** Text des PR-Kommentars (ohne Markierung). Alles Fremde ist entschärft. Reine Funktion. `invalidNote`: Hinweis „Review ungültig“ anhängen. */
export function commentText(commit: string, result: ReviewResult, invalidNote = false, downgradedOrDeltaBase: number | string = 0, downgradedInDelta = 0): string {
  // 4. Argument: Zahl = herabgestufte Befunde (Folgerunde), Text = Basis-Commit eines Delta-Reviews (dann zählt `downgradedInDelta`)
  const deltaBase = typeof downgradedOrDeltaBase === "string" ? downgradedOrDeltaBase : undefined;
  const downgraded = typeof downgradedOrDeltaBase === "number" ? downgradedOrDeltaBase : downgradedInDelta;
  const head = deltaBase === undefined ? `Review des Agenten (Commit ${commit.slice(0, 12)})` : `Delta-Review des Agenten (Commit ${commit.slice(0, 12)}, nur die geänderten Stellen seit ${deltaBase.slice(0, 12)}; Ergebnis und offene Befunde des letzten Reviews gelten weiter)`;
  const findings = result.findings ?? [];
  const block = checkedBlock(result.checked);
  const tail = block === "" ? "" : `\n\n${block}`;
  if (result.notice !== undefined && findings.length === 0) return `${head}: ${plain(result.notice, MAX_NOTICE)}${invalidNote ? ` ${INVALID_REVIEW_NOTE}` : ""}${tail}`;
  if (findings.length === 0) return `${head}: keine Befunde.${tail}`;
  const important = findings.filter((f) => f.severity === "important").length;
  const shown = [...findings].sort((a, b) => Number(b.severity === "important") - Number(a.severity === "important")).slice(0, MAX_COMMENT_FINDINGS);
  const lines = shown.map(findingLine);
  if (findings.length > shown.length) lines.push(`- … und ${findings.length - shown.length} weitere`);
  const downNote = downgraded > 0 ? `\n\n${downgraded} ${downgraded === 1 ? "Befund" : "Befunde"} herabgestuft (Folgerunde, Zeile vom Fix nicht geändert).` : "";
  return `${head}: ${findings.length} ${findings.length === 1 ? "Befund" : "Befunde"}, davon ${important} wichtig.\n\n${lines.join("\n")}${downNote}${tail}`;
}

/** Text des Änderungswunsches bei `gate`: nur die wichtigen Befunde. */
export function gateText(commit: string, findings: readonly Finding[]): string {
  const important = findings.filter((f) => f.severity === "important");
  const shown = important.slice(0, MAX_COMMENT_FINDINGS);
  const lines = shown.map(findingLine);
  if (important.length > shown.length) lines.push(`- … und ${important.length - shown.length} weitere`);
  return `Änderungswunsch des Review-Agenten (Commit ${commit.slice(0, 12)}): ${important.length} wichtige ${important.length === 1 ? "Befund" : "Befunde"}\n\n${lines.join("\n")}`;
}

export class ReviewAgent {
  private tasks: Pick<TaskService, "requestChanges"> | undefined;
  private ci: Pick<CiRepair, "taskState" | "updateTask" | "queueFix"> & Partial<Pick<CiRepair, "repairExpected">> | undefined;
  /** Aufgabe → Repo (leer = einziges Repo) → CI-Stand des Kopfes; nur im Speicher, ein Neustart beginnt die Frist neu */
  private readonly ciSeen = new Map<Id, Map<string, CiSeen>>();
  /** Commits (`<Aufgabe>:<Commit>`), die nach Ablauf der Wartezeit ohne fertige CI freigegeben wurden */
  private readonly notFinishedFor = new Set<string>();
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  /** Schreibvorgänge nacheinander */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  /** Start dieses Prozesses: ohne gemeldeten CI-Stand (nach einem Neustart) beginnt die Schonfrist frühestens hier */
  private readonly startedAt: number;

  constructor(private readonly deps: ReviewAgentDeps) {
    this.file = join(deps.dataDir, "review-agent.json");
    this.startedAt = deps.now().getTime();
  }

  /** `TaskService` entsteht nach diesem Dienst und wird nachgereicht. */
  setTasks(tasks: Pick<TaskService, "requestChanges">): void {
    this.tasks = tasks;
  }

  /** `CiRepair` (Besitzer von `ci.json`) für `review.agent` = `fix`; per Setter, damit kein Zyklus entsteht. */
  setFixes(ci: Pick<CiRepair, "taskState" | "updateTask" | "queueFix"> & Partial<Pick<CiRepair, "repairExpected">> | undefined): void {
    this.ci = ci;
  }

  /** Nur lesend (Export, Entscheidung 0024): Zustand und Lauf-Ergebnisse der gegebenen Aufgaben aus `review-agent.json`; kaputte Datei = leer. */
  async exportState(taskIds: readonly Id[]): Promise<Record<Id, ExportedReviewAgent>> {
    await this.chain;
    const state = await this.load();
    const byTask = new Map<Id, Record<Id, StoredReview>>();
    for (const [runId, result] of Object.entries(state.results)) {
      const own = byTask.get(result.taskId) ?? {};
      own[runId] = result;
      byTask.set(result.taskId, own);
    }
    const out: Record<Id, ExportedReviewAgent> = {};
    for (const id of taskIds) {
      const own = state.tasks[id];
      const results = byTask.get(id);
      if (own === undefined && results === undefined) continue;
      out[id] = structuredClone({ ...(own ?? { reviewed: [], gated: [], gateRequests: 0, fixRounds: 0, fixed: [], addressed: [], retried: [], deltas: {}, planChecks: {} }), results: results ?? {} });
    }
    return out;
  }

  /** Schreibend (Import, Entscheidung 0024): ergänzt Zustand und Ergebnisse neu übernommener Aufgaben; Vorhandenes bleibt. Über die Schreibkette, atomar. */
  async importState(entries: Record<Id, ExportedReviewAgent>): Promise<void> {
    if (Object.keys(entries).length === 0) return;
    await this.mutate((s) => {
      for (const [taskId, entry] of Object.entries(entries)) {
        const { results, ...own } = structuredClone(entry);
        s.tasks[taskId] ??= own;
        for (const [runId, result] of Object.entries(results)) s.results[runId] ??= result;
      }
    });
  }

  /** Wirksames `review.agent` des Projekts. */
  mode(projectId: Id): ReviewMode {
    const value = MODE_DEF ? this.deps.settings.resolve(MODE_DEF, projectId).value : "off";
    return value === "advise" || value === "gate" || value === "fix" ? value : "off";
  }

  /** Ist `review.changes` = `auto`? Nur dann ordnet der Review-Agent die Befunde ein. */
  private autoChanges(projectId: Id): boolean {
    return CHANGES_DEF !== undefined && this.deps.settings.resolve(CHANGES_DEF, projectId).value === "auto";
  }

  /** Wirksames `review.followUpScope` des Projekts (`full` = wie bisher). */
  followUpScope(projectId: Id): "full" | "fix" {
    return FOLLOW_UP_SCOPE_DEF !== undefined && this.deps.settings.resolve(FOLLOW_UP_SCOPE_DEF, projectId).value === "fix" ? "fix" : "full";
  }

  /**
   * Runde des review-Jobs (`review.followUpScope`): `undefined` bei `full`. Bei `fix` ist es `{ round: "first" }` (erste Runde: alle
   * Befunde auf einmal) oder `{ round: "follow-up", ... }` mit dem zuletzt geprüften Commit und den wichtigen Befunden des jüngsten
   * Reviews (entschärft, gekürzt). Erste Runde auch ohne früheres Review, ohne neuen Commit oder bei einer PR-Gruppe (`group`: der
   * geprüfte Commit gilt nur für das Haupt-Repo). Vor `begin` lesen: danach ist der aktuelle Kopf der zuletzt vergebene Commit.
   */
  async followUpFor(taskId: Id, projectId: Id, headSha: string, group = false): Promise<FollowUpClaim | undefined> {
    if (this.followUpScope(projectId) !== "fix") return undefined;
    if (group) return { round: "first" };
    // Maßgeblich ist der Commit des jüngsten Ergebnisses, nicht der zuletzt vergebene (ein gescheiterter Job oder ein ungültiges Ergebnis hat nichts geprüft)
    const latest = await this.latestFor(taskId);
    if (latest === undefined || (latest.notice !== undefined && latest.findings.length === 0)) return { round: "first" };
    const sinceSha = latest.commit;
    if (sinceSha === headSha) return { round: "first" };
    const findings = latest.findings
      .filter((f) => f.severity === "important")
      .slice(0, MAX_FOLLOW_UP_FINDINGS)
      .map((f) => ({ file: plain(f.file, MAX_FILE), ...(f.line === undefined ? {} : { line: f.line }), reason: plain(f.reason, MAX_FOLLOW_UP_REASON), ...(f.exception === undefined ? {} : { exception: f.exception }) }));
    return { round: "follow-up", sinceSha, findings };
  }

  /** Ist der Review-Agent für das Projekt an? (Für den Scheduler.) */
  enabled(projectId: Id): boolean {
    return this.mode(projectId) !== "off";
  }

  /** Basis-Branch des Projekts (`defaultBase` des SCM-Plugins) für den Diff des Reviews. */
  baseOf(project: Pick<Project, "scmPlugin">): string {
    return this.deps.scm.get(project.scmPlugin)?.defaultBase ?? "main";
  }

  /**
   * CI-Ergebnis des Kopf-Commits als Daten für den Reviewer (je Name nur der neueste Lauf; Namen entschärft, Anzahl und Länge begrenzt).
   * Best effort: ohne `getCommitChecks` oder bei einem Fehler `undefined`, nie ein Fehler.
   */
  async ciFor(project: Pick<Project, "scmPlugin" | "repoUrl">, headSha: string): Promise<ReviewCi | undefined> {
    try {
      const scm = this.deps.scm.get(project.scmPlugin)?.scm;
      if (!scm || typeof scm.getCommitChecks !== "function") return undefined;
      const runs = latestRuns(await scm.getCommitChecks(project.repoUrl, headSha)).slice(0, MAX_CI_RUNS);
      return { runs: runs.map((r) => ({ name: plain(r.name, MAX_CI_NAME), status: r.status, ...(r.conclusion === undefined ? {} : { conclusion: r.conclusion }) })) };
    } catch (error) {
      this.deps.log.warn("Review: CI-Ergebnis des Kopf-Commits konnte nicht gelesen werden; der Review läuft ohne", { message: message(error) });
      return undefined;
    }
  }

  /**
   * Die PRs der Aufgabe: bei einer PR-Gruppe (Entscheidung 0039, Baustein B) alle Mitglieder in Merge-Reihenfolge, sonst der jüngste PR des
   * Projekts (wie bisher). Ein Review gilt für alle.
   */
  async prsOfTask(task: Task, project: Pick<Project, "scmPlugin" | "repoUrl">): Promise<TaskPr[]> {
    const group = await this.deps.prGroups?.get(task);
    if (group !== undefined && group.members.length > 0) {
      return orderMembers(group.members).map((m) => ({ repoId: m.repoId, ...(m.main === undefined ? {} : { main: m.main }), scmPlugin: m.scmPlugin, repoUrl: m.repoUrl, number: m.number, base: m.base, ...(m.headSha === undefined ? {} : { headSha: m.headSha }) }));
    }
    const pr = latestPullRequest(await this.deps.uow.read.runs.list({ taskId: task.id }));
    return pr ? [{ scmPlugin: project.scmPlugin, repoUrl: project.repoUrl, number: pr.number }] : [];
  }

  /** Der PR für Statistik und Dateistand: bei einer Gruppe der des Haupt-Repos (sonst des ersten Mitglieds) */
  private async primaryPr(task: Task, project: Pick<Project, "scmPlugin" | "repoUrl">): Promise<TaskPr | undefined> {
    const prs = await this.prsOfTask(task, project);
    return prs.find((p) => p.main === true) ?? prs[0];
  }

  /**
   * Köpfe und Basis-Branches aller Repos einer PR-Gruppe für den review-Job (gemeinsames Review aller Diffs); `undefined` ohne Gruppe oder
   * wenn ein Kopf unbekannt ist.
   */
  async membersOf(task: Task): Promise<{ repoId: string; headSha: string; base: string }[] | undefined> {
    const group = await this.deps.prGroups?.get(task);
    if (group === undefined || group.members.length < 2) return undefined;
    const out: { repoId: string; headSha: string; base: string }[] = [];
    for (const m of orderMembers(group.members)) {
      if (m.headSha === undefined) return undefined;
      out.push({ repoId: m.repoId, headSha: m.headSha, base: m.base === "" ? (this.deps.scm.get(m.scmPlugin)?.defaultBase ?? "main") : m.base });
    }
    return out;
  }

  // ---- Auftrag ---------------------------------------------------------------

  /** Nach einem Push mit geöffnetem PR: Der Commit soll geprüft werden (nur bei `review.agent` ≠ `off`). */
  async notePush(taskId: Id, commit: string): Promise<void> {
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task || !this.enabled(task.projectId)) return;
    const own = (await this.load()).tasks[taskId];
    if (own?.pending === commit || own?.reviewed.includes(commit)) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      t.pending = commit;
      t.pendingAt = this.deps.now().toISOString();
    });
  }

  /**
   * Der Kopf des PR stammt nicht aus einem Lauf von Quine (Mensch, Konfliktlösung, Merge von main): Er soll geprüft werden, wenn er
   * weder vorgemerkt (`pending`) noch schon vergeben (`reviewed`, auch ein laufendes Review) ist. Nur bei `review.agent` ≠ `off` und
   * Aufgabe `in-review`. Die Zähler für `gate` und `fix` bleiben unberührt. `true`, wenn neu vorgemerkt (einmal je Commit).
   */
  async noteForeignHead(taskId: Id, headSha: string): Promise<boolean> {
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task || task.status !== "in-review" || !this.enabled(task.projectId)) return false;
    let added = false;
    await this.mutate((s) => {
      const t = s.tasks[taskId];
      if (t?.pending === headSha || t?.reviewed.includes(headSha)) return;
      const own = this.taskOf(s, taskId);
      own.pending = headSha;
      own.pendingAt = this.deps.now().toISOString();
      added = true;
    });
    return added;
  }

  /**
   * Wie `noteForeignHead`, aber als Delta-Review (`review.deltaAfterMerge`): Der Kopf unterscheidet sich vom zuletzt geprüften Kopf
   * `previous` nur in Konfliktstellen (`changes`). Gilt nur, wenn für `previous` ein gültiges Ergebnis vorliegt (sonst `false`: dann
   * volles Review über `noteForeignHead`). `true`, wenn neu vorgemerkt.
   */
  async noteDeltaHead(taskId: Id, headSha: string, previous: string, changes: readonly DeltaChange[]): Promise<boolean> {
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task || task.status !== "in-review" || !this.enabled(task.projectId) || !COMMIT_RE.test(previous)) return false;
    const base = await this.reviewFor(taskId, previous);
    if (!base || isInvalidReview(base)) return false;
    let added = false;
    await this.mutate((s) => {
      const t = s.tasks[taskId];
      if (t?.pending === headSha || t?.reviewed.includes(headSha)) return;
      const own = this.taskOf(s, taskId);
      own.pending = headSha;
      own.pendingDelta = { commit: headSha, base: previous, changes: changes.map((c) => ({ file: c.file, patch: c.patch })) };
      added = true;
    });
    return added;
  }

  /** Delta-Auftrag für den Job zum Kopf `commit`, falls er als Delta-Review vorgemerkt ist. */
  async deltaFor(taskId: Id, commit: string): Promise<ReviewDelta | undefined> {
    const own = (await this.load()).tasks[taskId];
    if (own?.pending !== commit || own.pendingDelta?.commit !== commit) return undefined;
    return { base: own.pendingDelta.base, changes: own.pendingDelta.changes.map((c) => ({ ...c })) };
  }

  /** Ein Delta-Review ist gescheitert (Job fehlgeschlagen): Der Kopf gilt als ungeprüft, ein volles Review wird vorgemerkt. */
  async deltaFailed(taskId: Id, commit: string): Promise<void> {
    if ((await this.load()).tasks[taskId]?.deltas[commit] === undefined) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      delete t.deltas[commit];
      t.pending = commit;
    });
    this.deps.log.info("Delta-Review gescheitert, volles Review wird vorgemerkt", { taskId, commit: commit.slice(0, 12) });
  }

  /** Der gemerkte Stand der Hunks, wenn er zum Commit `commit` gehört; sonst `undefined` (dann gilt: volles Review). */
  async prHunks(taskId: Id, commit: string): Promise<HunkMap | undefined> {
    const stored = (await this.load()).tasks[taskId]?.prHunks;
    return stored?.commit === commit ? structuredClone(stored.files) : undefined;
  }

  /** Der beim gemerkten Stand gelesene Kopf des Standard-Branches (Basis für die Main-Seite einer Änderung); `undefined`, wenn unbekannt. */
  async prMainHead(taskId: Id, commit: string): Promise<string | undefined> {
    const stored = (await this.load()).tasks[taskId]?.prHunks;
    return stored?.commit === commit ? stored.mainHead : undefined;
  }

  /** Merkt den Stand der Hunks zum Commit (`undefined`: Stand unbekannt, löscht den alten) samt Kopf des Standard-Branches, falls bekannt. */
  async savePrHunks(taskId: Id, commit: string, files: HunkMap | undefined, mainHead?: string): Promise<void> {
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      if (files === undefined) delete t.prHunks;
      else t.prHunks = { commit, files: structuredClone(files), ...(mainHead !== undefined ? { mainHead } : {}) };
    });
  }

  /** Für die Ansicht der PR-Gruppe: Liegt ein Review-Ergebnis für den Kopf `headSha` vor (auch als Mitglied eines gemeinsamen Reviews)? `undefined` bei ausgeschaltetem Review oder ohne Kopf. */
  async reviewStateOf(task: Pick<Task, "id" | "projectId">, headSha: string | undefined): Promise<"done" | "pending" | undefined> {
    if (!this.enabled(task.projectId) || headSha === undefined) return undefined;
    return (await this.reviewFor(task.id, headSha)) !== undefined ? "done" : "pending";
  }

  /** Der zuletzt für ein Review vergebene Commit der Aufgabe, falls es einen gibt. */
  async lastReviewed(taskId: Id): Promise<string | undefined> {
    return (await this.load()).tasks[taskId]?.reviewed.at(-1);
  }

  /** Der gespeicherte PR-Dateistand beim zuletzt geprüften Commit; `undefined`, wenn keiner bekannt ist (ältere Zustände). */
  async prFiles(taskId: Id): Promise<string[] | undefined> {
    const files = (await this.load()).tasks[taskId]?.prFiles;
    return files ? [...files] : undefined;
  }

  /** Speichert den PR-Dateistand für den Vergleich mit dem nächsten fremden Push. */
  async savePrFiles(taskId: Id, files: readonly string[]): Promise<void> {
    await this.mutate((s) => {
      this.taskOf(s, taskId).prFiles = [...new Set(files)].sort();
    });
  }

  /**
   * Ein Commit ohne Änderung am PR (Merge von main): kein Review-Job. Der Commit gilt als geprüft (`reviewed`, `pending` weg); das
   * jüngste Ergebnis des zuletzt geprüften Commits gilt mit Vermerk auch für ihn (für den Auto-Merge). `true`, wenn neu übernommen.
   */
  async markReviewedUnchanged(taskId: Id, commit: string, previous: string): Promise<boolean> {
    const prior = await this.reviewFor(taskId, previous);
    let added = false;
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      if (t.pending === commit) delete t.pending;
      if (t.reviewed.includes(commit)) return;
      t.reviewed.push(commit);
      added = true;
      if (prior && !isInvalidReview(prior)) s.results[`unchanged-${commit}`] = { ...withoutDelta(structuredClone(prior)), commit, at: this.deps.now().toISOString(), adopted: true as const, notice: `Keine Änderung am PR seit ${previous.slice(0, 12)}, Ergebnis übernommen.` };
    });
    return added;
  }

  /** Plan-Abgleich eines Builds (schon entschärft) für die Köpfe `commits` festhalten; der review-Job bekommt ihn als Daten */
  async notePlanCheck(taskId: Id, commits: readonly string[], view: PlanCheckView): Promise<void> {
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      for (const c of commits) t.planChecks[c] = view;
      for (const k of Object.keys(t.planChecks).slice(0, -MAX_PLAN_CHECKS)) delete t.planChecks[k];
    });
  }

  /** Plan-Abgleich zu einem der Köpfe (der erste mit Eintrag gilt); `undefined`, wenn es keinen gibt */
  async planCheckFor(taskId: Id, commits: readonly string[]): Promise<PlanCheckView | undefined> {
    const own = (await this.load()).tasks[taskId];
    for (const c of commits) {
      const view = own?.planChecks[c];
      if (view) return view;
    }
    return undefined;
  }

  /** Der Commit, der für die Aufgabe noch geprüft werden soll (für den Scheduler). */
  async pendingCommit(taskId: Id): Promise<string | undefined> {
    return (await this.load()).tasks[taskId]?.pending;
  }

  /**
   * CI-Stand eines Kopfes (Meldung von `CiRepair.evaluate` je Abfrage, auch je Repo einer PR-Gruppe): `none` = keine Checks, `running` =
   * mindestens ein Check nicht abgeschlossen, `done` = alle abgeschlossen (`red` = Namen der roten Jobs). Nur im Speicher.
   */
  noteCi(taskId: Id, headSha: string, repoId: string | undefined, state: CiSeenState, red: readonly string[] = []): void {
    const own = this.ciSeen.get(taskId) ?? new Map<string, CiSeen>();
    own.set(repoId ?? "", { headSha, ...(repoId === undefined ? {} : { repoId }), state, red: red.slice(0, MAX_RED_NAMES).map((n) => plain(n, MAX_CI_NAME)) });
    this.ciSeen.set(taskId, own);
  }

  private ciOf(taskId: Id, headSha: string, repoId: string | undefined): CiSeen | undefined {
    for (const seen of this.ciSeen.get(taskId)?.values() ?? []) {
      if (seen.headSha === headSha && (repoId === undefined || seen.repoId === repoId)) return seen;
    }
    return undefined;
  }

  /**
   * Der Commit, der jetzt geprüft werden soll (für den Scheduler). Bei `review.waitForCi` = `off` wie `pendingCommit`. Sonst bleibt der
   * vorgemerkte Commit gesperrt, bis die CI des Kopfes (bei einer PR-Gruppe: aller Köpfe) fertig bzw. grün ist; die Obergrenze
   * (`review.waitForCiMinutes`) löst jede Sperre. Nur Speicher und `review-agent.json`, kein Netzwerk.
   */
  async reviewCommit(task: Task): Promise<string | undefined> {
    const own = (await this.load()).tasks[task.id];
    const commit = own?.pending;
    const mode = WAIT_MODE_DEF ? this.deps.settings.resolve(WAIT_MODE_DEF, task.projectId).value : "off";
    if (commit === undefined || (mode !== "done" && mode !== "green")) return commit;
    const since = own?.pendingAt === undefined ? Number.NaN : Date.parse(own.pendingAt);
    if (Number.isNaN(since)) return commit; // älterer Zustand: sofort frei
    const now = this.deps.now().getTime();
    const members = await this.membersOf(task).catch(() => undefined);
    const heads = members ?? [{ repoId: undefined as string | undefined, headSha: commit }];
    let blocked = false;
    for (const h of heads) {
      const seen = this.ciOf(task.id, h.headSha, members === undefined ? undefined : h.repoId);
      if (seen === undefined || seen.state === "none") {
        // Unbekannter Stand (z. B. nach einem Neustart): Schonfrist ab Prozessstart; danach: keine Checks, kein Warten
        const from = seen === undefined ? Math.max(since, this.startedAt) : since;
        if (now - from < NO_CHECKS_GRACE_MS) blocked = true;
      } else if (seen.state === "running") {
        blocked = true;
      } else if (mode === "green" && seen.red.length > 0 && ((await this.ci?.repairExpected?.(task, h.headSha, h.repoId)) ?? false)) {
        blocked = true;
      }
    }
    if (!blocked) return commit;
    const minutes = WAIT_MINUTES_DEF ? this.deps.settings.resolve(WAIT_MINUTES_DEF, task.projectId).value : 30;
    if (now - since < minutes * 60_000) return undefined;
    this.notFinishedFor.add(`${task.id}:${commit}`);
    return commit;
  }

  /** Wurde der Commit nach Ablauf der Wartezeit ohne fertige CI freigegeben? (Einmal abfragbar, beim Vergeben des Jobs.) */
  takeNotFinished(taskId: Id, commit: string): boolean {
    return this.notFinishedFor.delete(`${taskId}:${commit}`);
  }

  /** Ein Review-Job für den Commit ist vergeben: nicht noch einmal einstellen (auch nicht nach einem Fehlschlag des Jobs). */
  async begin(taskId: Id, commit: string): Promise<void> {
    const own = (await this.load()).tasks[taskId];
    if (own === undefined || (own.pending !== commit && own.reviewed.includes(commit))) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      const delta = t.pendingDelta;
      if (delta?.commit === commit && t.pending === commit) {
        t.deltas[commit] = delta.base;
        for (const k of Object.keys(t.deltas).slice(0, -MAX_DELTAS)) delete t.deltas[k];
      }
      if (t.pending === commit) delete t.pending;
      if (delta?.commit === commit) delete t.pendingDelta;
      if (!t.reviewed.includes(commit)) t.reviewed.push(commit);
    });
    await this.snapshotFiles(taskId, commit);
  }

  /** Best effort: den PR-Dateistand beim vergebenen Review festhalten (Vergleichsbasis für fremde Pushes). Ohne Stand gilt später: Review. */
  private async snapshotFiles(taskId: Id, commit: string): Promise<void> {
    try {
      const task = await this.deps.uow.read.tasks.get(taskId);
      const project = task ? await this.deps.uow.read.projects.get(task.projectId) : undefined;
      const pr = task && project ? await this.primaryPr(task, project) : undefined;
      const entry = pr ? this.deps.scm.get(pr.scmPlugin) : undefined;
      if (!project || !entry || !pr || typeof entry.scm.listPullRequestFiles !== "function") return;
      const files = await entry.scm.listPullRequestFiles(pr.repoUrl, pr.number);
      const known = (await this.load()).tasks[taskId]?.prFiles ?? [];
      await this.savePrFiles(taskId, [...files, ...known]);
    } catch (error) {
      this.deps.log.warn("PR-Dateistand konnte nicht festgehalten werden", { taskId, message: message(error) });
    }
    await this.snapshotHunks(taskId, commit);
  }

  /** Best effort: die Hunks des eigenen Diffs zum Commit festhalten (Vergleichsbasis für `review.deltaAfterMerge`). Ohne verlässlichen Diff wird der Stand gelöscht: dann gilt später: volles Review. */
  private async snapshotHunks(taskId: Id, commit: string): Promise<void> {
    try {
      const task = await this.deps.uow.read.tasks.get(taskId);
      const project = task ? await this.deps.uow.read.projects.get(task.projectId) : undefined;
      if (!task || !project || !DELTA_DEF || !this.deps.settings.resolve(DELTA_DEF, project.id).value) return;
      const pr = await this.primaryPr(task, project);
      const entry = pr ? this.deps.scm.get(pr.scmPlugin) : undefined;
      // PR-Gruppe: kein Delta-Review (`repoId` gesetzt)
      if (!entry || !pr || pr.repoId !== undefined) return;
      const own = await fetchOwnDiff(entry.scm, pr.repoUrl, pr.number, commit).catch(() => undefined);
      const getHead = (entry.scm as { getBranchHead?: (repoUrl: string, branch?: string) => Promise<{ sha: string }> }).getBranchHead;
      const mainHead = typeof getHead === "function" ? await getHead.call(entry.scm, pr.repoUrl).then((h) => h.sha, () => undefined) : undefined;
      await this.savePrHunks(taskId, commit, own?.hunks, mainHead);
    } catch (error) {
      this.deps.log.warn("Hunks des PR konnten nicht festgehalten werden", { taskId, message: message(error) });
    }
  }

  // ---- Ergebnis --------------------------------------------------------------

  /**
   * Für den Auto-Merge (Entscheidung 0030), nur lesend: das jüngste Ergebnis eines Review-Laufs der Aufgabe für genau diesen Commit,
   * oder `undefined`, wenn es keines gibt (noch nicht geprüft, Lauf läuft oder scheiterte).
   */
  async reviewFor(taskId: Id, commit: string): Promise<StoredReview | undefined> {
    const best = await this.rawFor(taskId, commit);
    return best === undefined ? undefined : this.resolveDelta(best);
  }

  /** Das jüngste gespeicherte Ergebnis zum Commit, ohne ein Delta-Review aufzulösen. */
  private async rawFor(taskId: Id, commit: string): Promise<StoredReview | undefined> {
    let best: StoredReview | undefined;
    for (const stored of Object.values((await this.load()).results)) {
      if (stored.taskId !== taskId || (stored.commit !== commit && !(stored.members ?? []).some((m) => m.headSha === commit))) continue;
      // Bei gleicher Zeit (gleiche Millisekunde) gewinnt das zuletzt gespeicherte Ergebnis (Reihenfolge der Einträge = Reihenfolge von `complete`).
      if (best === undefined || stored.at >= best.at) best = stored;
    }
    return best === undefined ? undefined : structuredClone(best);
  }

  /**
   * Ein Delta-Review gilt nur zusammen mit dem Review seines Basis-Kopfs (das selbst ein volles, übernommenes oder Delta-Review sein
   * kann): Die Befunde beider zusammen sind das Ergebnis für den Kopf. Fehlt das Basis-Review oder ist es ungültig, gilt der Kopf als
   * ungeprüft (`undefined`). Ein volles Ergebnis kommt unverändert zurück.
   */
  private async resolveDelta(stored: StoredReview, depth = 0): Promise<StoredReview | undefined> {
    if (stored.mode !== "delta") return stored;
    if (stored.baseCommit === undefined || depth >= MAX_DELTA_CHAIN) return undefined;
    const raw = await this.rawFor(stored.taskId, stored.baseCommit);
    const base = raw === undefined ? undefined : await this.resolveDelta(raw, depth + 1);
    if (!base || isInvalidReview(base)) return undefined;
    const seen = new Set<string>();
    const findings = [...base.findings, ...stored.findings].filter((f) => {
      const key = `${f.severity}\n${findingKey(f)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { ...stored, findings };
  }

  /** Das jüngste Ergebnis der Aufgabe, egal zu welchem Commit (Reiter „Änderungen“: ein älteres Review wird als veraltet gezeigt). */
  async latestFor(taskId: Id): Promise<StoredReview | undefined> {
    let best: StoredReview | undefined;
    for (const stored of Object.values((await this.load()).results)) {
      if (stored.taskId === taskId && (best === undefined || stored.at >= best.at)) best = stored;
    }
    if (best === undefined) return undefined;
    // Ein Delta-Review zeigt zusammen mit den Befunden des vollen Reviews; ohne gültige Basis nur das Delta selbst
    return structuredClone((await this.resolveDelta(structuredClone(best))) ?? best);
  }

  /** Das gemerkte Ergebnis eines Review-Laufs, oder `undefined`. */
  async resultOf(runId: Id): Promise<StoredReview | undefined> {
    const stored = (await this.load()).results[runId];
    return stored === undefined ? undefined : structuredClone(stored);
  }

  /**
   * Nimmt das Ergebnis eines abgeschlossenen Review-Laufs an: merken, als PR-Kommentar schreiben, bei `gate` ggf. einen
   * Änderungswunsch auslösen. Fehler beim Kommentieren und beim Änderungswunsch werden nur gewarnt (Zusatz, nie ein Absturz).
   */
  async complete(input: { runId: Id; taskId: Id; commit: string; result: ReviewResult; members?: readonly { repoId: string; headSha: string }[] | undefined }): Promise<void> {
    const { runId, taskId, commit } = input;
    let result: ReviewResult = input.result;
    let downgraded = 0;
    // Delta-Review (`review.deltaAfterMerge`): Ist das Ergebnis ungültig oder fehlt das gültige Review des Basis-Kopfs, gilt der Kopf als
    // ungeprüft; dann wird ein volles Review vorgemerkt (sonst bliebe der Auto-Merge bei „nicht geprüft“ stehen).
    const deltaBase = (await this.load()).tasks[taskId]?.deltas[commit];
    if (deltaBase !== undefined) {
      const invalidDelta = result.notice !== undefined && (result.findings ?? []).length === 0;
      const base = invalidDelta ? undefined : await this.reviewFor(taskId, deltaBase);
      if (invalidDelta || !base || isInvalidReview(base)) {
        await this.mutate((s) => {
          const t = this.taskOf(s, taskId);
          delete t.deltas[commit];
          t.pending = commit;
        });
        this.deps.log.info("Delta-Review ohne gültiges Ergebnis, volles Review wird vorgemerkt", { taskId, commit: commit.slice(0, 12) });
        return;
      }
    }
    const unknownKeys = unknownCheckedKeys(result.checked);
    if (unknownKeys.length > 0) {
      const v = this.deps.versions?.();
      this.deps.log.warn("Worker und Server haben verschiedene Prüflisten (unbekannte Punkte werden nur angezeigt)", { taskId, unbekannt: unknownKeys.join(", ").slice(0, 200), ...(v?.server ? { server: v.server.slice(0, 12) } : {}), ...(v && v.workers.length > 0 ? { worker: v.workers.map((w) => w.slice(0, 12)).join(", ") } : {}) });
    }
    const taskForScope = await this.deps.uow.read.tasks.get(taskId);
    const previousResult = await this.latestFor(taskId);
    // Folgerunde: Herabstufung nur mit der Angabe des Workers zu den geänderten Zeilen (ohne sie, z. B. älterer Worker, bleibt alles wie gemeldet)
    if (taskForScope && result.changedLines !== undefined && (result.findings ?? []).length > 0 && this.followUpScope(taskForScope.projectId) === "fix" && previousResult !== undefined) {
      const project0 = await this.deps.uow.read.projects.get(taskForScope.projectId);
      let group: { known: ReadonlySet<string>; first: string } | undefined;
      if (project0) {
        const prs = await this.prsOfTask(taskForScope, project0);
        const known = new Set(prs.flatMap((p) => (p.repoId === undefined ? [] : [p.repoId])));
        if (known.size > 0) group = { known, first: (prs.find((p) => p.main === true) ?? prs[0])?.repoId ?? "" };
      }
      const enforced = enforceFollowUpScope(result.findings ?? [], result.changedLines, group, previousResult?.findings.filter((f) => f.severity === "important") ?? []);
      downgraded = enforced.downgraded;
      result = { ...result, findings: enforced.findings };
    }
    await this.mutate((s) => {
      if (deltaBase !== undefined) delete this.taskOf(s, taskId).deltas[commit];
      s.results[runId] = { taskId, commit, at: this.deps.now().toISOString(), ...(deltaBase === undefined ? {} : { mode: "delta" as const, baseCommit: deltaBase }), findings: result.findings ?? [], ...(result.checked === undefined ? {} : { checked: result.checked }), ...(result.notice === undefined ? {} : { notice: result.notice }), ...(input.members === undefined || input.members.length === 0 ? {} : { members: input.members.map((m) => ({ repoId: m.repoId, headSha: m.headSha })) }) };
    });
    const task = await this.deps.uow.read.tasks.get(taskId);
    const project = task ? await this.deps.uow.read.projects.get(task.projectId) : undefined;
    if (!task || !project) return;
    const mode = this.mode(project.id);
    // Ungültiges Review (Hinweis, keine Befunde) bei `gate`: nicht still als bestanden durchgehen lassen. Einmal wiederholen, danach Hinweis im PR.
    const invalid = result.notice !== undefined && (result.findings ?? []).length === 0;
    if (invalid && mode === "gate") {
      const retried = (await this.load()).tasks[taskId]?.retried.includes(commit) ?? false;
      if (!retried) {
        await this.mutate((s) => {
          const t = this.taskOf(s, taskId);
          t.retried.push(commit);
          t.pending = commit;
        });
        this.deps.log.info("Review des Agenten ungültig, wird einmal wiederholt", { taskId, commit: commit.slice(0, 12) });
        return;
      }
    }
    await this.stat(runId, task, project, commit, mode, result, invalid);
    await this.learn(task, project, mode, result.findings ?? []);
    await this.comment(task, project, commit, result, invalid && mode === "gate", downgraded, deltaBase);
    if ((mode === "gate" || mode === "fix") && this.autoChanges(project.id)) await this.autoRound(input.runId, task, project, commit, result.findings ?? []);
    else if (mode === "gate") await this.gate(task, commit, result.findings ?? []);
    else if (mode === "fix") await this.fixRound(input.runId, task, project, commit, result.findings ?? []);
  }

  /**
   * Kennzahlen: Befunde und Ausgang des Reviews (`fix`/`replan` = übernommen, `hint` = nur Hinweis, `none` = keine wichtigen Befunde).
   * Ein ungültiges Review zählt als Review, aber nicht als „keine Befunde“. Wirft nie.
   */
  private async stat(runId: Id, task: Task, project: Project, commit: string, mode: ReviewMode, result: ReviewResult, invalid: boolean): Promise<void> {
    if (!this.deps.stats) return;
    try {
      const findings = result.findings ?? [];
      const important = findings.filter((f) => f.severity === "important").length;
      let outcome: ReviewOutcome = "none";
      if (important > 0) {
        if (mode === "advise" || mode === "off") outcome = "hint";
        else if (this.autoChanges(project.id)) outcome = classifyFindings(findings) === "fix" ? "fix" : "replan";
        else outcome = mode === "fix" ? "fix" : "replan";
      }
      const pr = await this.primaryPr(task, project);
      const agentId = this.deps.runAgents?.get(runId).agentId;
      await this.deps.stats.recordReview({ runId, taskId: task.id, projectId: project.id, ...(pr ? { pr: pr.number } : {}), commit, ...(agentId === undefined ? {} : { agentId }), important, minor: findings.length - important, outcome, ...(invalid ? { invalid: true } : {}) });
    } catch (error) {
      this.deps.log.warn("Kennzahlen des Reviews konnten nicht festgehalten werden", { taskId: task.id, message: message(error) });
    }
  }

  /** Rohdaten für den Lernlauf: wichtige Befunde mit Ausgang (Änderungswunsch, Nachbesserung oder nur Hinweis). Wirft nie. */
  private async learn(task: Task, project: Project, mode: ReviewMode, findings: readonly Finding[]): Promise<void> {
    const outcome = mode === "gate" ? "Ausgang: Änderungswunsch (Neuplanung)" : mode === "fix" ? "Ausgang: Nachbesserung im Pull Request" : "Ausgang: nur Hinweis, nicht erzwungen";
    try {
      const pr = await this.primaryPr(task, project);
      for (const f of findings.filter((x) => x.severity === "important").slice(0, 5)) {
        await this.deps.learning?.record(project.id, { source: "review-finding", text: `${f.file === "" ? "" : `${f.file}: `}${f.reason} (${outcome})`, ref: { taskId: task.id, ...(pr ? { pr: pr.number } : {}) } });
      }
    } catch (error) {
      this.deps.log.warn("Rohdaten für den Lernlauf konnten nicht festgehalten werden", { taskId: task.id, message: message(error) });
    }
  }

  private async comment(task: Task, project: Project, commit: string, result: ReviewResult, invalidNote = false, downgraded = 0, deltaBase?: string): Promise<void> {
    try {
      const prs = await this.prsOfTask(task, project);
      const known = new Set(prs.flatMap((p) => (p.repoId === undefined ? [] : [p.repoId])));
      const first = (prs.find((p) => p.main === true) ?? prs[0])?.repoId ?? "";
      for (const pr of prs) {
        const entry = this.deps.scm.get(pr.scmPlugin);
        if (!entry) continue;
        if (pr.repoId === undefined) {
          await entry.scm.comment(pr.repoUrl, pr.number, withMarker(commentText(commit, result, invalidNote, deltaBase ?? downgraded, deltaBase === undefined ? 0 : downgraded), "review", task.id));
          continue;
        }
        // Gruppe: Kommentar je PR mit den Befunden dieses Repos (der Präfix `<repo-id>:` fällt weg); Fehler eines PR halten die anderen nicht auf
        const own = (result.findings ?? []).flatMap((f) => {
          const split = splitRepoFile(f.file, known, first);
          return split.repoId === pr.repoId ? [{ ...f, file: split.file }] : [];
        });
        const text = commentText(pr.headSha ?? commit, { ...result, findings: own }, invalidNote && pr.repoId === first, pr.repoId === first ? downgraded : 0);
        const intro = `Gemeinsames Review der PR-Gruppe (Repo \`${pr.repoId}\`):\n\n`;
        try {
          await entry.scm.comment(pr.repoUrl, pr.number, withMarker(intro + text, "review", task.id));
        } catch (error) {
          this.deps.log.warn("Kommentar des Review-Agenten am Pull Request fehlgeschlagen", { taskId: task.id, repo: pr.repoId, message: message(error) });
        }
      }
    } catch (error) {
      this.deps.log.warn("Kommentar des Review-Agenten am Pull Request fehlgeschlagen", { taskId: task.id, message: message(error) });
    }
  }

  /**
   * `review.changes = auto` (bei `gate` und `fix`): Sind alle wichtigen Befunde `scope: "plan"` und Runden frei, wird nachgebessert
   * (`fixRound`); sonst (mindestens ein Befund `beyond` oder ohne Einordnung, Runden oder Läufe verbraucht) läuft `gate` (neuer Plan,
   * einmal je Aufgabe ohne Mensch; danach nur der Kommentar).
   */
  private async autoRound(runId: Id, task: Task, project: Project, commit: string, findings: readonly Finding[]): Promise<void> {
    const kind = classifyFindings(findings);
    if (kind === "none") return;
    if (kind === "fix" && this.ci) {
      const own = (await this.load()).tasks[task.id];
      if (own?.fixed.includes(commit)) return;
      const rounds = ROUNDS_DEF ? this.deps.settings.resolve(ROUNDS_DEF, project.id).value : 1;
      const maxRuns = MAX_RUNS_DEF ? this.deps.settings.resolve(MAX_RUNS_DEF, project.id).value : 6;
      const runs = (await this.ci.taskState(task.id))?.fixRuns ?? 0;
      if ((own?.fixRounds ?? 0) < rounds && runs < maxRuns) {
        await this.fixRound(runId, task, project, commit, findings);
        return;
      }
    }
    await this.gate(task, commit, findings);
  }

  /**
   * `gate`: Mindestens ein wichtiger Befund wirkt wie ein Änderungswunsch, einmal je Commit und höchstens einmal je Aufgabe ohne
   * menschliches Zutun (`gateRequests`). Erst der Merker, dann die Aktion. 409 (nicht mehr `in-review`): Der Merker bleibt;
   * jeder andere Fehler nimmt ihn zurück.
   */
  private async gate(task: Task, commit: string, findings: readonly Finding[]): Promise<void> {
    if (!this.tasks || !findings.some((f) => f.severity === "important")) return;
    const own = (await this.load()).tasks[task.id];
    if ((own?.gateRequests ?? 0) >= 1 || own?.gated.includes(commit)) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, task.id);
      t.gated.push(commit);
      t.gateRequests += 1;
    });
    try {
      await this.tasks.requestChanges(task.id, gateText(commit, findings), "review-agent");
    } catch (error) {
      // Nicht mehr in-review (HTTP 409: unerlaubter Übergang): Der Merker bleibt, es ist nichts zu tun.
      if (error instanceof InvalidTransitionError || (error instanceof ApiError && error.status === 409)) return;
      await this.mutate((s) => {
        const t = this.taskOf(s, task.id);
        t.gated = t.gated.filter((c) => c !== commit);
        t.gateRequests = Math.max(0, t.gateRequests - 1);
      }).catch(() => undefined);
      this.deps.log.warn("Änderungswunsch des Review-Agenten konnte nicht angelegt werden", { taskId: task.id, message: message(error) });
      return;
    }
    this.deps.log.info("Review-Agent verlangt Änderungen", { taskId: task.id, commit: commit.slice(0, 12) });
  }

  /**
   * `fix`: Mindestens ein wichtiger Befund löst eine Nachbesserung auf dem PR-Branch aus (`fix.kind = "review-agent"`), je Commit
   * höchstens einmal, solange `fixRounds` < `review.fixRounds` und `fixRuns` < `fix.maxRuns`. Sonst einmal je Commit ein Kommentar
   * „bitte ansehen“; die Aufgabe bleibt `in-review`. Erst die Merker, dann `queueFix`; verbotener Übergang (409) = Merker bleibt.
   */
  private async fixRound(runId: Id | undefined, task: Task, project: Project, commit: string, findings: readonly Finding[], quiet = false): Promise<boolean> {
    const important = findings.filter((f) => f.severity === "important");
    if (!this.ci || important.length === 0) return false;
    const ci = this.ci;
    const own = (await this.load()).tasks[task.id];
    if (own?.fixed.includes(commit)) return false;
    if (!COMMIT_RE.test(commit)) {
      this.deps.log.warn("Review-Agent: Commit-ID ist keine SHA, keine Nachbesserung", { taskId: task.id });
      return false;
    }
    const rounds = ROUNDS_DEF ? this.deps.settings.resolve(ROUNDS_DEF, project.id).value : 1;
    const maxRuns = MAX_RUNS_DEF ? this.deps.settings.resolve(MAX_RUNS_DEF, project.id).value : 6;
    const done = own?.fixRounds ?? 0;
    const runs = (await ci.taskState(task.id))?.fixRuns ?? 0;
    if (done >= rounds || runs >= maxRuns) {
      if (quiet) return false;
      const why = done >= rounds ? `die Nachbesserungsrunden nach dem Review (${rounds}) sind verbraucht` : `die Obergrenze für automatische Nachbesserungen (${maxRuns}) ist erreicht`;
      await this.fixComment(task, project, commit, `Der Review-Agent hat wichtige Befunde (Commit ${commit.slice(0, 12)}), aber ${why}. Bitte ansehen.${await this.unaddressedNote(task.id, project.id)}`);
      return false;
    }
    const shown = important.map(findingLine);
    // PR-Gruppe: Liegen alle wichtigen Befunde in einem Repo, wird dort nachgebessert (`fix.repoId`, Kopf dieses Repos); sonst ohne `repoId` im Haupt-Repo-Klon
    // (die Befunde tragen den Präfix `<repo-id>:`, der Agent sieht alle Repos).
    const prs = await this.prsOfTask(task, project);
    const known = new Set(prs.flatMap((p) => (p.repoId === undefined ? [] : [p.repoId])));
    const first = (prs.find((p) => p.main === true) ?? prs[0])?.repoId ?? "";
    const repos = new Set(important.map((f) => splitRepoFile(f.file, known, first).repoId));
    const target = known.size > 1 && repos.size === 1 ? prs.find((p) => p.repoId === [...repos][0]) : undefined;
    const mainPr = prs.find((p) => p.main === true) ?? prs[0];
    const fixHead = known.size > 1 ? (target ?? mainPr)?.headSha ?? commit : commit;
    if (!COMMIT_RE.test(fixHead)) {
      this.deps.log.warn("Review-Agent: Kopf des Repos ist keine SHA, keine Nachbesserung", { taskId: task.id });
      return false;
    }
    const fix: ReviewAgentFix = { kind: "review-agent", ...(target?.repoId === undefined ? {} : { repoId: target.repoId }), attempt: runs + 1, headSha: fixHead, text: limitText(shown.join("\n"), MAX_REVIEW_TEXT), round: done + 1, rounds };
    await this.mutate((s) => {
      const t = this.taskOf(s, task.id);
      t.fixed.push(commit);
      t.fixRounds += 1;
      const stored = runId === undefined ? undefined : s.results[runId];
      if (stored) stored.fix = { round: fix.round, of: rounds };
    });
    await ci.updateTask(task.id, (t) => {
      t.fixRuns += 1;
      t.runsByKind.review += 1;
      t.pendingFix = fix;
    });
    try {
      await ci.queueFix(task.id, fix);
    } catch (error) {
      if (error instanceof InvalidTransitionError || (error instanceof ApiError && error.status === 409)) return false;
      await this.mutate((s) => {
        const t = this.taskOf(s, task.id);
        t.fixed = t.fixed.filter((c) => c !== commit);
        t.fixRounds = Math.max(0, t.fixRounds - 1);
        const stored = runId === undefined ? undefined : s.results[runId];
        if (stored) delete stored.fix;
      }).catch(() => undefined);
      await ci
        .updateTask(task.id, (t) => {
          t.fixRuns = Math.max(0, t.fixRuns - 1);
          t.runsByKind.review = Math.max(0, t.runsByKind.review - 1);
          if (t.pendingFix?.kind === "review-agent" && t.pendingFix.attempt === fix.attempt) delete t.pendingFix;
        })
        .catch(() => undefined);
      this.deps.log.warn("Nachbesserung des Review-Agenten konnte nicht eingestellt werden", { taskId: task.id, message: message(error) });
      return false;
    }
    await this.markAddressed(task.id, important);
    this.deps.log.info("Review-Agent löst Nachbesserung aus", { taskId: task.id, runde: fix.round, von: rounds, commit: commit.slice(0, 12) });
    return true;
  }

  // ---- Offene Befunde (`fix.reviewFirst`) --------------------------------------

  /**
   * Wichtige Befunde des jüngsten Reviews der Aufgabe, die noch kein Nachbesserungslauf bearbeitet hat. Leer, wenn `fix.reviewFirst` aus
   * ist, der Review-Agent aus ist (mit `fix`: nicht `fix`), das jüngste Review keine wichtigen Befunde hat (ein neueres Review ohne
   * Befunde schließt alles) oder alle Befunde schon bearbeitet sind.
   */
  async openFindings(taskId: Id, projectId: Id, opts: { fix?: boolean } = {}): Promise<Finding[]> {
    if (!REVIEW_FIRST_DEF || !this.deps.settings.resolve(REVIEW_FIRST_DEF, projectId).value) return [];
    const mode = this.mode(projectId);
    if (mode === "off" || (opts.fix === true && mode !== "fix")) return [];
    const latest = await this.latestFor(taskId);
    if (!latest) return [];
    const addressed = new Set((await this.load()).tasks[taskId]?.addressed ?? []);
    return latest.findings.filter((f) => f.severity === "important" && !addressed.has(findingKey(f)));
  }

  /** Merkt Befunde als bearbeitet (ein Lauf hat sie bekommen). */
  async markAddressed(taskId: Id, findings: readonly Finding[]): Promise<void> {
    if (findings.length === 0) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      for (const f of findings) {
        const key = findingKey(f);
        if (!t.addressed.includes(key)) t.addressed.push(key);
      }
      t.addressed = t.addressed.slice(-MAX_ADDRESSED);
    });
  }

  /**
   * Konflikt bei offenem Befund (`fix.reviewFirst`): Erst der Befund wird nachgebessert (`review-agent`-Lauf auf dem Kopf `headSha`), der
   * Konflikt danach auf dem neuen Kopf. `true`, wenn ein Lauf eingestellt wurde; `false` (bisheriger Konfliktlauf): kein offener Befund,
   * Befund außerhalb des Plans (`review.changes` = `auto`), Runden oder Läufe verbraucht. Kein Kommentar.
   */
  async fixOpenFindings(task: Task, project: Project, headSha: string): Promise<boolean> {
    if (!this.ci) return false;
    const open = await this.openFindings(task.id, project.id, { fix: true });
    if (open.length === 0) return false;
    if (this.autoChanges(project.id) && classifyFindings(open) !== "fix") return false;
    return this.fixRound(undefined, task, project, headSha, open, true);
  }

  /**
   * Offene Befunde, auf die das Nachziehen von main warten soll (`fix.reviewFirst`): nur solche, die ein Nachbesserungslauf auch
   * bearbeiten würde. Leer bei `review.mode` ungleich `fix`, bei Befund außerhalb des Plans (`review.changes` = `auto`) und wenn die
   * Nachbesserungsrunden (`review.fixRounds`) verbraucht sind (Rückfall wie `fixOpenFindings`). Die Obergrenze `fix.maxRuns` zählt
   * hier nicht als Rückfall: dann wird blockiert und ein Hinweis geschrieben.
   */
  async blockingFindings(taskId: Id, projectId: Id): Promise<Finding[]> {
    const open = await this.openFindings(taskId, projectId, { fix: true });
    if (open.length === 0) return [];
    if (this.autoChanges(projectId) && classifyFindings(open) !== "fix") return [];
    const rounds = ROUNDS_DEF ? this.deps.settings.resolve(ROUNDS_DEF, projectId).value : 1;
    if (((await this.load()).tasks[taskId]?.fixRounds ?? 0) >= rounds) return [];
    return open;
  }

  /** Satz für Kommentare bei erreichter Grenze: nennt wichtige Befunde, die kein Lauf bearbeitet hat, und die Läufe je Art; sonst leer (mit führendem Leerzeichen). */
  async unaddressedNote(taskId: Id, projectId: Id): Promise<string> {
    const open = await this.openFindings(taskId, projectId);
    if (open.length === 0) return "";
    const runs = (await this.ci?.taskState(taskId))?.runsByKind;
    const shown = open.slice(0, MAX_NOTE_FINDINGS).map((f) => `${where(f)}${plain(f.reason, 200)}`);
    const more = open.length > shown.length ? `; … und ${open.length - shown.length} weitere` : "";
    return ` Wichtiger Befund wurde von keinem Lauf bearbeitet: ${shown.join("; ")}${more}. Läufe: Konflikt ${runs?.conflict ?? 0}, CI ${runs?.ci ?? 0}, Review ${runs?.review ?? 0}.`;
  }

  /** Wie `unaddressedNote`, aber nur, wenn die Grenze `fix.maxRuns` erreicht ist (für den Wartegrund der Aufgabe). */
  async limitNote(taskId: Id, projectId: Id): Promise<string> {
    const maxRuns = MAX_RUNS_DEF ? this.deps.settings.resolve(MAX_RUNS_DEF, projectId).value : 6;
    if (((await this.ci?.taskState(taskId))?.fixRuns ?? 0) < maxRuns) return "";
    return this.unaddressedNote(taskId, projectId);
  }

  /** Einmal je Commit „bitte ansehen“ im PR: erst der Merker, dann der Kommentar; scheitert er, wird der Merker zurückgenommen. */
  private async fixComment(task: Task, project: Project, commit: string, text: string): Promise<void> {
    await this.mutate((s) => {
      this.taskOf(s, task.id).fixed.push(commit);
    });
    try {
      const pr = await this.primaryPr(task, project);
      const entry = pr ? this.deps.scm.get(pr.scmPlugin) : undefined;
      if (!entry || !pr) return;
      await entry.scm.comment(pr.repoUrl, pr.number, withMarker(text, "fix", task.id));
    } catch (error) {
      await this.mutate((s) => {
        const t = this.taskOf(s, task.id);
        t.fixed = t.fixed.filter((c) => c !== commit);
      }).catch(() => undefined);
      this.deps.log.warn("Kommentar des Review-Agenten zu den Nachbesserungen fehlgeschlagen", { taskId: task.id, message: message(error) });
    }
  }

  /** Ein Mensch hat Änderungen verlangt (Web-UI, PR-Review, /quine-Auftrag): Der Review-Agent darf wieder Änderungen verlangen bzw. nachbessern. */
  async resetGate(taskId: Id): Promise<void> {
    const own = (await this.load()).tasks[taskId];
    if ((own?.gateRequests ?? 0) === 0 && (own?.fixRounds ?? 0) === 0) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      t.gateRequests = 0;
      t.fixRounds = 0;
    });
  }

  // ---- Datei -----------------------------------------------------------------

  private taskOf(state: State, taskId: Id): ReviewTaskState {
    return (state.tasks[taskId] ??= { reviewed: [], gated: [], gateRequests: 0, fixRounds: 0, fixed: [], addressed: [], retried: [], deltas: {}, planChecks: {} });
  }

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.read().then((s) => (this.state = s));
    return this.loading;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("review-agent.json konnte nicht gelesen werden; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {}, results: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("review-agent.json ist beschädigt und wird ignoriert; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {}, results: {} };
    }
  }

  /** Ändert eine Kopie des Zustands, schreibt sie atomar (temporäre Datei, dann `rename`) und übernimmt sie erst dann. */
  private mutate(fn: (state: State) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      fn(next);
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
