import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, StorageProvider, Task, TrackerComment } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import type { IntSettingDef, SettingsService, ChoiceSettingDef } from "./settings.js";
import { REGISTRY } from "./settings.js";
import { marker, neutralize } from "./ticket-comment.js";
import { hasQuineMarker } from "./ticket-decision.js";
import type { UnitOfWork } from "./unit.js";
import type { EventQueue, TaskWorkflow } from "./workflow.js";

/**
 * Klärung im Ticket (Entscheidung 0034, Baustein A): Der Planer schreibt `questions.json` statt `plan.json`, der Server speichert die
 * Fragen, schreibt sie als Kommentar ins Ticket und setzt die Aufgabe auf `waiting-for-info` („Rückfrage“). Berechtigte antworten
 * im Ticket oder in der Web-UI; die erste gültige Antwort (oder `/quine weiter`) führt zurück nach `planning`.
 *
 * Der Verlauf liegt nur beim Server in `<dataDir>/clarifications.json`. Alles Fremde (Antworten, Fragen, Annahmen) ist Text von außen
 * und wird mit `sanitizeText` entschärft, bevor es gespeichert oder weitergegeben wird.
 */

// ---- Grenzen -------------------------------------------------------------------

export const MAX_QUESTIONS = 10;
export const MAX_QUESTION_TEXT = 500;
export const MAX_OPTIONS = 10;
export const MAX_OPTION_TEXT = 200;
export const MAX_ASSUMPTION_TEXT = 500;
/** Höchstlänge einer einzelnen Antwort (Zeichen) */
export const MAX_ANSWER_TEXT = 2000;
/** Höchstlänge aller Antworten einer Eingabe zusammen (Zeichen) */
export const MAX_ANSWERS_TOTAL = 10_000;
/** Höchstzahl gemerkter Kommentar-IDs je Runde (Merker gegen Doppeltes) */
const MAX_SEEN = 500;

// ---- Fragen-Datei ----------------------------------------------------------------

const questionSchema = z.object({
  number: z.number().int().min(1).max(1000).optional(),
  text: z.string().trim().min(1, "text fehlt oder ist leer").max(MAX_QUESTION_TEXT, `text ist länger als ${MAX_QUESTION_TEXT} Zeichen`),
  options: z.array(z.string().trim().min(1).max(MAX_OPTION_TEXT, `Option ist länger als ${MAX_OPTION_TEXT} Zeichen`)).max(MAX_OPTIONS).optional(),
  assumption: z.string().trim().max(MAX_ASSUMPTION_TEXT, `assumption ist länger als ${MAX_ASSUMPTION_TEXT} Zeichen`).default(""),
  requiresHuman: z.boolean().default(false),
});

/** Inhalt von `/workspace/.quine/questions.json` (höchstens 10 Fragen je Runde) */
export const questionsFileSchema = z.object({
  questions: z.array(questionSchema).min(1, "keine Fragen").max(MAX_QUESTIONS, `mehr als ${MAX_QUESTIONS} Fragen`),
});
export type QuestionsFile = z.infer<typeof questionsFileSchema>;

export function parseQuestionsFile(value: unknown): { ok: true; data: QuestionsFile } | { ok: false; issues: string[] } {
  const parsed = questionsFileSchema.safeParse(value);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`) };
}

// ---- Entschärfung ----------------------------------------------------------------

/** Steuerzeichen (außer Zeilenumbruch und Tab), unsichtbare Richtungs- und Breitenzeichen */
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;
/** Zeile, die an irgendeiner Stelle ein `/quine` als eigenes Wort trägt */
const QUINE_WORD = /(^|[\s(\[>"'])\/quine(?![\p{L}\p{N}_-])/iu;

/** Schneidet auf höchstens `max` Zeichen, ohne ein Surrogat-Paar zu zerreißen. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = text.slice(0, max);
  if (/[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  return out;
}

/** Zeilen mit einem `/quine`-Befehl werden zu einem Zitat mit Code: Sie sind danach nie ein Befehl (und lösen nichts aus). */
function maskCommands(text: string): string {
  return text
    .split("\n")
    .map((line) => (QUINE_WORD.test(line) ? `> \`${line.replaceAll("`", "'").replaceAll("@", "@\u200B").trim()}\`` : line))
    .join("\n");
}

/**
 * Zentrale Entschärfung für fremden Text im Verlauf der Klärung (Antworten aus Ticket und Web, Fragen, Optionen und Annahmen des
 * Planers): Steuerzeichen raus, Länge begrenzt, HTML-Kommentare (auch in Code) maskiert, `/quine`-Zeilen als Zitat/Code maskiert,
 * `@`-Erwähnungen neutralisiert. Idempotent: Eine zweite Anwendung ändert nichts mehr.
 */
export function sanitizeText(text: string, max: number): string {
  let out = text.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS, "");
  out = cut(out, max * 2); // vor der Bearbeitung grob begrenzen (die Maskierung verlängert)
  out = out.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");
  out = neutralize(maskCommands(out));
  return cut(out, max + 200).trim();
}

/** Wie `sanitizeText`, aber auf eine Zeile (für Listen im Kommentar). */
export const sanitizeLine = (text: string, max: number): string => sanitizeText(text, max).replace(/^> /gm, "").replace(/\s*\n\s*/g, " ").trim();

// ---- Befehle und Antworten aus Kommentaren -----------------------------------------

export type ClarifyCommand = "weiter" | "abbrechen";

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Zeilen außerhalb von Code-Blöcken und ohne Zitat (`>`); nur diese zählen für Befehle. */
function plainLines(body: string): string[] {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const m = FENCE.exec(line);
    if (fence !== undefined) {
      if (m && (m[1] as string)[0] === fence[0] && (m[1] as string).length >= fence.length && line.trim() === (m[1] as string)) fence = undefined;
      continue;
    }
    if (m) {
      fence = m[1] as string;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) continue;
    out.push(line);
  }
  return out;
}

const COMMAND_LINE = /^\s*\/quine\s+(weiter|abbrechen)\s*$/i;

/**
 * Befehl eines Kommentars: nur eine eigene Zeile `/quine weiter` oder `/quine abbrechen`, nicht in Code, nicht zitiert, nicht mitten im
 * Text. Kommentare mit Quine-Markierung zählen nie. Stehen beide Befehle da, gewinnt `abbrechen` (die vorsichtigere Wahl).
 */
export function parseClarifyCommand(body: string): ClarifyCommand | undefined {
  if (hasQuineMarker(body)) return undefined;
  let found: ClarifyCommand | undefined;
  for (const line of plainLines(body)) {
    const m = COMMAND_LINE.exec(line);
    if (!m) continue;
    const command = (m[1] as string).toLowerCase() as ClarifyCommand;
    if (command === "abbrechen") return command;
    found = command;
  }
  return found;
}

export interface ParsedAnswer {
  /** Nummer der Frage; `null` = freier Text (gilt für die ganze Runde) */
  number: number | null;
  text: string;
}

const NUMBERED = /^\s{0,3}(\d{1,3})\s*[:.)]\s*(.*)$/;

/**
 * Antworten eines Kommentars: nummeriert (`1: …`, `2) …`, mit Fortsetzungszeilen) oder freier Text. Befehlszeilen und zitierte Zeilen
 * zählen nicht. Nummern, die es in der Runde nicht gibt, kommen in `unknown`. Der Text ist noch NICHT entschärft.
 */
export function parseAnswerComment(body: string, valid: readonly number[]): { answers: ParsedAnswer[]; unknown: number[] } {
  const validSet = new Set(valid);
  const answers: ParsedAnswer[] = [];
  const unknown: number[] = [];
  let current: { number: number | null; lines: string[]; dropped: boolean } | undefined;
  let numbered = false;
  const flush = (): void => {
    if (!current || current.dropped) return;
    const text = current.lines.join("\n").trim();
    if (text !== "") answers.push({ number: current.number, text });
  };
  let inFence = false;
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const fenceLine = FENCE.test(line);
    if (fenceLine) inFence = !inFence;
    if (!inFence && !fenceLine) {
      if (/^\s{0,3}>/.test(line) || COMMAND_LINE.test(line)) continue;
      const m = NUMBERED.exec(line);
      if (m) {
        flush();
        numbered = true;
        const number = Number(m[1]);
        const known = validSet.has(number);
        if (!known) unknown.push(number);
        current = { number, lines: [m[2] as string], dropped: !known };
        continue;
      }
    }
    if (!current) current = { number: null, lines: [], dropped: false };
    current.lines.push(line);
  }
  flush();
  if (!numbered) return { answers: answers.filter((a) => a.number === null), unknown };
  return { answers, unknown };
}

// ---- Datenmodell ---------------------------------------------------------------------

export type RoundState = "open" | "answered" | "proceeded" | "timeout" | "cancelled" | "closed";

export interface QuestionItem {
  number: number;
  text: string;
  options: string[];
  assumption: string;
  requiresHuman: boolean;
}

export interface AnswerItem {
  number: number | null;
  text: string;
  by: string;
  via: "ticket" | "web";
  at: string;
  commentId?: string;
}

export interface RoundEntry {
  n: number;
  askedAt: string;
  /** Beginn der Zeitrechnung für Erinnerung und Frist (verschiebt sich um die Dauer einer Pause) */
  clockStart: string;
  pausedSince?: string;
  remindedAt?: string;
  questions: QuestionItem[];
  answers: AnswerItem[];
  state: RoundState;
  resolvedAt?: string;
  resolvedBy?: string;
  /** ID des Kommentars mit den Fragen im Ticket (erkannt am Inhalt, nicht nur an der Markierung) */
  commentId?: string;
  /** Prüfsumme des gesendeten Kommentars: Damit erkennt der Server seinen eigenen Kommentar wieder */
  postedHash?: string;
  /** Schon ausgewertete Kommentare des Tickets (Merker gegen Doppeltes) */
  seen: string[];
  /** Kommentare nicht berechtigter Personen: nur gezählt, nie weitergegeben */
  unverified: number;
}

export interface TaskEntry {
  /** Woher die Aufgabe nach `waiting-for-info` kam */
  resumeFrom: "triage" | "planning";
  /** Logins, die als Quine selbst erkannt wurden (Kommentare dieser Konten zählen nie als Antwort) */
  ownLogins: string[];
  /** Zahl der Runden, die vor dem jüngsten Plan lagen (zählen nicht mehr gegen `maxRounds`) */
  base: number;
  rounds: RoundEntry[];
}

const questionItem = z.object({ number: z.number().int(), text: z.string(), options: z.array(z.string()), assumption: z.string(), requiresHuman: z.boolean() });
const answerItem = z.object({ number: z.number().int().nullable(), text: z.string(), by: z.string(), via: z.enum(["ticket", "web"]), at: z.string(), commentId: z.string().optional() });
const roundEntry = z.object({
  n: z.number().int(),
  askedAt: z.string(),
  clockStart: z.string(),
  pausedSince: z.string().optional(),
  remindedAt: z.string().optional(),
  questions: z.array(questionItem),
  answers: z.array(answerItem),
  state: z.enum(["open", "answered", "proceeded", "timeout", "cancelled", "closed"]),
  resolvedAt: z.string().optional(),
  resolvedBy: z.string().optional(),
  commentId: z.string().optional(),
  postedHash: z.string().optional(),
  seen: z.array(z.string()).default([]),
  unverified: z.number().int().default(0),
});
export const taskEntrySchema = z.object({
  resumeFrom: z.enum(["triage", "planning"]),
  ownLogins: z.array(z.string()).default([]),
  base: z.number().int().default(0),
  rounds: z.array(roundEntry),
});

interface State {
  version: 1;
  tasks: Record<Id, TaskEntry>;
  /** Einträge, die nicht lesbar sind: bleiben unverändert in der Datei, gelten aber als fehlend */
  invalid: Record<Id, unknown>;
}

export const clarificationsExportSchema = taskEntrySchema;
export type ClarificationsExport = TaskEntry;

// ---- Kommentare ins Ticket -------------------------------------------------------------

const url = (base: string, task: Pick<Task, "id">): string => `${base.replace(/\/+$/, "")}/tasks/${task.id}`;

/** Anleitung unter den Fragen */
function howToAnswer(webUrl: string): string {
  return [
    "Antworten: als Kommentar im Ticket mit `1: …`, `2: …` (je Frage) oder als freier Text, oder in der Web-UI. Es zählen nur Antworten von Personen, die dafür berechtigt sind: wer ein Konto in Quine hat, braucht das Recht zu antworten im Projekt, alle anderen müssen in `requesters` bzw. `approvers` der Tracker-Konfiguration stehen; Kommentare anderer werden nicht berücksichtigt.",
    "`/quine weiter` (eigene Zeile) plant mit den Annahmen weiter, `/quine abbrechen` bricht die Aufgabe ab.",
    `Aufgabe in der Web-UI: ${webUrl}`,
  ].join("\n\n");
}

/** Kommentar mit den Fragen: nummeriert, mit Optionen und Annahmen; alles Fremde entschärft; Marker am Ende. */
export function questionsComment(task: Pick<Task, "id">, round: RoundEntry, maxRounds: number, webPublicUrl: string): string {
  const items = round.questions.map((q) => {
    const lines = [`${q.number}. ${sanitizeLine(q.text, MAX_QUESTION_TEXT)}`];
    if (q.options.length > 0) lines.push(`   - Antwortmöglichkeiten: ${q.options.map((o) => sanitizeLine(o, MAX_OPTION_TEXT)).join(" | ")}`);
    lines.push(`   - Annahme ohne Antwort: ${q.assumption === "" ? "keine" : sanitizeLine(q.assumption, MAX_ASSUMPTION_TEXT)}`);
    if (q.requiresHuman) lines.push("   - Nur ein Mensch darf diese Frage beantworten (keine Frist).");
    return lines.join("\n");
  });
  const head = `## Rückfrage (Runde ${round.n} von ${maxRounds})\n\nBevor ein Plan entsteht, braucht Quine Angaben:`;
  return `${head}\n\n${items.join("\n\n")}\n\n${howToAnswer(url(webPublicUrl, task))}\n\n${marker("question", task.id)}`;
}

export function reminderComment(task: Pick<Task, "id">, round: RoundEntry, days: number, webPublicUrl: string): string {
  return `## Erinnerung: offene Fragen (Runde ${round.n})\n\nSeit ${days} Tag(en) gibt es keine Antwort auf die Fragen oben. Ohne Antwort geht es nicht weiter.\n\n${howToAnswer(url(webPublicUrl, task))}\n\n${marker("question-reminder", task.id)}`;
}

/** Vermerk, dass mit den Annahmen weitergeplant wird (Frist oder `/quine weiter`) */
export function proceedComment(task: Pick<Task, "id">, round: RoundEntry, kind: "proceeded" | "timeout", by?: string): string {
  const why = kind === "timeout" ? "Die Frist für Antworten ist abgelaufen." : `${by === undefined ? "Jemand" : sanitizeLine(by, 100)} hat „weiter“ gewählt.`;
  const assumptions = round.questions.filter((q) => !round.answers.some((a) => a.number === q.number)).map((q) => `${q.number}. ${q.assumption === "" ? "keine Annahme" : sanitizeLine(q.assumption, MAX_ASSUMPTION_TEXT)}`);
  return `## Weiter mit Annahmen (Runde ${round.n})\n\n${why} Quine plant mit diesen Annahmen weiter:\n\n${assumptions.length === 0 ? "–" : assumptions.join("\n")}\n\n${marker("question-proceed", task.id)}`;
}

/** Spiegelung einer Antwort aus der Web-UI ins Ticket (entschärft; mit Marker, zählt dort nie als Antwort) */
export function webAnswerComment(task: Pick<Task, "id">, by: string, answers: readonly { number: number | null; text: string }[]): string {
  const lines = answers.map((a) => `${a.number === null ? "Antwort" : `${a.number}`}: ${sanitizeText(a.text, MAX_ANSWER_TEXT)}`);
  return `## Antwort aus der Web-UI (${sanitizeLine(by, 100)})\n\n${lines.join("\n\n")}\n\n${marker("answer-web", task.id)}`;
}

// ---- Sicht für Prompts und Web-UI -----------------------------------------------------------

export interface HistoryRound {
  round: number;
  resolution: "open" | "answers" | "proceed" | "timeout" | "cancelled";
  questions: QuestionItem[];
  answers: { number: number | null; text: string }[];
}

/** Verlauf der Klärung für den Planer (nur Antworten Berechtigter sind überhaupt gespeichert) */
export interface ClarificationClaim {
  mode: "off" | "ask" | "always";
  /** Runden, die in dieser Planung schon gefragt wurden */
  round: number;
  maxRounds: number;
  /** Darf der Planer jetzt noch fragen? */
  canAsk: boolean;
  /** Muss der Planer fragen (`always`, noch keine Runde)? */
  mustAsk: boolean;
  history: HistoryRound[];
  /** Zahl ungeprüfter Kommentare (nicht berechtigt); nur die Zahl, nie der Text */
  unverified: number;
}

export interface ClarificationView {
  open: boolean;
  /** Offene Runde (falls es eine gibt) */
  round?: { n: number; askedAt: string; questions: QuestionItem[]; remindedAt?: string };
  history: (HistoryRound & { askedAt: string; resolvedAt?: string })[];
  maxRounds: number;
  unverified: number;
}

const resolutionOf = (state: RoundState): HistoryRound["resolution"] => (state === "answered" ? "answers" : state === "proceeded" ? "proceed" : state === "timeout" ? "timeout" : state === "cancelled" ? "cancelled" : state === "open" ? "open" : "answers");

export interface QaSettings {
  mode: "off" | "ask" | "always";
  maxRounds: number;
  remindAfterDays: number;
  timeoutDays: number;
}

/** Berechtigung im Ticket: `requesters` und `approvers` (Kleinschreibung), Bot-Konten und Quine selbst nie */
export interface AnswerPolicy {
  /** Berechtigte Logins; `undefined` oder leer: niemand (fail closed) */
  allowed: readonly string[] | undefined;
  /** Zusätzlich als Bot gekennzeichnete Logins (Kleinschreibung) */
  bots: readonly string[];
  /** Logins mit Konto (Kleinschreibung) → darf antworten (`task.answer`); geht der Liste `allowed` vor */
  byLogin?: ReadonlyMap<string, boolean>;
  /** Ein Login mit Konto wurde abgewiesen: einmal je Kommentar (die Runde merkt sich gesehene Kommentare) */
  onDenied?: (comment: { id: string; author: string }) => Promise<void>;
}

/** Ist das Konto als Bot gekennzeichnet (GitHub: Login endet auf `[bot]`) oder in der Liste? */
export const isBotLogin = (login: string, bots: readonly string[] = []): boolean => /\[bot\]$/i.test(login) || bots.includes(login.toLowerCase());

const DAY_MS = 86_400_000;

// ---- Dienst -----------------------------------------------------------------------------------

const DEFS = {
  mode: REGISTRY.find((d): d is ChoiceSettingDef => d.key === "planning.qa.mode" && d.type === "choice"),
  maxRounds: REGISTRY.find((d): d is IntSettingDef => d.key === "planning.qa.maxRounds" && d.type === "int"),
  remind: REGISTRY.find((d): d is IntSettingDef => d.key === "planning.qa.remindAfterDays" && d.type === "int"),
  timeout: REGISTRY.find((d): d is IntSettingDef => d.key === "planning.qa.timeoutDays" && d.type === "int"),
};

export interface ClarificationsDeps {
  uow: UnitOfWork;
  workflow: TaskWorkflow;
  settings: Pick<SettingsService, "resolve">;
  dataDir: string;
  webPublicUrl: string;
  now: () => Date;
  log: Logger;
  reportError: (error: unknown, source: string) => void;
  /** Seit wann ist die Aufgabe pausiert (ISO-Zeit), sonst `undefined`? Die Pause hält Erinnerung und Frist an. */
  taskPausedSince?: (taskId: Id) => string | undefined;
  isProjectPaused?: (projectId: Id) => boolean;
}

/** Anbindung ans Ticket (kommt von der Ticket-Annahme; sie entsteht nach diesem Dienst) */
export interface TicketLink {
  /** Kommentar ins Ticket (einmal je `key`) */
  comment(taskId: Id, key: string, body: string): Promise<void>;
  /** Neue Kommentare des Tickets holen und auswerten (`processTicketComments`); Antworten gewinnen vor Frist und Erinnerung */
  pull(taskId: Id): Promise<void>;
}

export type Resolution = "answers" | "proceed" | "timeout";

export class Clarifications {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  /** Schreibt die Datei nacheinander */
  private writes: Promise<unknown> = Promise.resolve();
  /** Reihenfolge der Ereignisse je Dienst: Antwort, Frist, Erinnerung und Abbruch laufen nie gleichzeitig */
  private logic: Promise<unknown> = Promise.resolve();
  private ticket: TicketLink | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly file: string;
  private readonly warned = new Set<string>();

  constructor(private readonly deps: ClarificationsDeps) {
    this.file = join(deps.dataDir, "clarifications.json");
  }

  bindTicket(link: TicketLink | undefined): void {
    this.ticket = link;
  }

  // ---- Einstellungen ----------------------------------------------------------

  qa(projectId: Id): QaSettings {
    const s = this.deps.settings;
    return {
      mode: DEFS.mode ? (s.resolve(DEFS.mode, projectId).value as QaSettings["mode"]) : "ask",
      maxRounds: DEFS.maxRounds ? s.resolve(DEFS.maxRounds, projectId).value : 3,
      remindAfterDays: DEFS.remind ? s.resolve(DEFS.remind, projectId).value : 3,
      timeoutDays: DEFS.timeout ? s.resolve(DEFS.timeout, projectId).value : 14,
    };
  }

  // ---- Zeitplan -------------------------------------------------------------------

  /** Prüft Erinnerung und Frist regelmäßig (Standard jede Minute). */
  start(intervalMs = 60_000): void {
    if (this.timer || intervalMs <= 0) return;
    this.timer = setInterval(() => void this.tick().catch((e: unknown) => this.deps.reportError(e, "clarifications")), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // ---- Datei ----------------------------------------------------------------------

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.read().then((s) => (this.state = s));
    return this.loading;
  }

  private async read(): Promise<State> {
    const empty = (): State => ({ version: 1, tasks: {}, invalid: {} });
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      // Kaputte Datei: unverändert zur Seite legen (die Fragen gehen nicht verloren), mit leerem Zustand weitermachen.
      this.deps.log.warn("clarifications.json ist nicht lesbar: Aufgaben in Rückfrage gehen zurück nach triage (Datei als .broken gesichert)", { message: error instanceof Error ? error.message.split("\n")[0] : String(error) });
      await rename(this.file, `${this.file}.broken`).catch(() => undefined);
      return empty();
    }
    const state = empty();
    const tasks = typeof raw === "object" && raw !== null ? (raw as { tasks?: unknown }).tasks : undefined;
    if (typeof tasks !== "object" || tasks === null) {
      this.deps.log.warn("clarifications.json hat keinen gültigen Inhalt: wird ignoriert (Datei als .broken gesichert)");
      await rename(this.file, `${this.file}.broken`).catch(() => undefined);
      return state;
    }
    for (const [id, value] of Object.entries(tasks)) {
      const parsed = taskEntrySchema.safeParse(value);
      if (parsed.success) state.tasks[id] = parsed.data;
      else {
        state.invalid[id] = value;
        this.deps.log.warn("Eintrag in clarifications.json ist nicht lesbar: gilt als fehlend", { taskId: id });
      }
    }
    return state;
  }

  /** Atomar: temporäre Datei schreiben, dann umbenennen. Schreibvorgänge laufen nacheinander. */
  private persist(): Promise<void> {
    const run = this.writes.then(async () => {
      const state = this.state;
      if (!state) return;
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify({ version: 1, tasks: { ...state.invalid, ...state.tasks } }, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /** Läuft nacheinander mit anderen Ereignissen. Nie aus einer Transaktion aufrufen (Verklemmung). */
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const run = this.logic.then(job, job);
    this.logic = run.catch(() => undefined);
    return run;
  }

  private warnOnce(key: string, message: string, extra: Record<string, unknown>): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.deps.log.warn(message, extra);
  }

  // ---- Abfragen ----------------------------------------------------------------------

  /**
   * Woher die Aufgabe kam, für `info-received`. Fehlt die Datei, der Eintrag oder ist er nicht lesbar: `undefined` (der Workflow
   * nimmt dann den alten, sicheren Weg zurück nach `triage`), mit Warnung im Log. Nie raten, nie werfen.
   */
  async resumeFromOf(taskId: Id): Promise<"triage" | "planning" | undefined> {
    try {
      const state = await this.load();
      const entry = state.tasks[taskId];
      if (entry) return entry.resumeFrom;
      this.warnOnce(`resume:${taskId}`, "Herkunft der Rückfrage unbekannt (Eintrag in clarifications.json fehlt oder ist nicht lesbar): Aufgabe geht zurück nach triage", { taskId });
    } catch (error) {
      this.warnOnce(`resume-error:${taskId}`, "clarifications.json nicht lesbar: Aufgabe geht zurück nach triage", { taskId, message: error instanceof Error ? error.message.split("\n")[0] : String(error) });
    }
    return undefined;
  }

  private last(entry: TaskEntry | undefined): RoundEntry | undefined {
    return entry?.rounds.at(-1);
  }

  /** Die offene Runde der Aufgabe, falls es eine gibt. */
  private async openRound(taskId: Id): Promise<{ entry: TaskEntry; round: RoundEntry } | undefined> {
    const entry = (await this.load()).tasks[taskId];
    const round = this.last(entry);
    return entry && round?.state === "open" ? { entry, round } : undefined;
  }

  /** Hat die Aufgabe einen Verlauf der Klärung? (für den Hinweis im Plan-Kommentar) */
  async hasHistory(taskId: Id): Promise<boolean> {
    return ((await this.load()).tasks[taskId]?.rounds.length ?? 0) > 0;
  }

  /** Sicht für den Claim eines plan-Jobs. `undefined`, wenn nichts zu sagen ist (Modus `off` und kein Verlauf): Verhalten wie bisher. */
  async claimFor(task: Pick<Task, "id" | "projectId">): Promise<ClarificationClaim | undefined> {
    const qa = this.qa(task.projectId);
    const entry = (await this.load()).tasks[task.id];
    if (qa.mode === "off" && (entry?.rounds.length ?? 0) === 0) return undefined;
    const rounds = entry?.rounds ?? [];
    const inCycle = rounds.length - (entry?.base ?? 0);
    const canAsk = qa.mode !== "off" && inCycle < qa.maxRounds;
    const history: HistoryRound[] = rounds.map((r) => ({
      round: r.n,
      resolution: resolutionOf(r.state),
      questions: r.questions,
      answers: r.answers.map((a) => ({ number: a.number, text: a.text })),
    }));
    return {
      mode: qa.mode,
      round: inCycle,
      maxRounds: qa.maxRounds,
      canAsk,
      mustAsk: qa.mode === "always" && inCycle === 0 && canAsk,
      history,
      unverified: rounds.reduce((n, r) => n + r.unverified, 0),
    };
  }

  /** Sicht für die Web-UI und die API. */
  async view(task: Pick<Task, "id" | "projectId">): Promise<ClarificationView | undefined> {
    const entry = (await this.load()).tasks[task.id];
    if (!entry || entry.rounds.length === 0) return undefined;
    const open = this.last(entry)?.state === "open" ? this.last(entry) : undefined;
    return {
      open: open !== undefined,
      ...(open ? { round: { n: open.n, askedAt: open.askedAt, questions: open.questions, ...(open.remindedAt ? { remindedAt: open.remindedAt } : {}) } } : {}),
      history: entry.rounds.map((r) => ({
        round: r.n,
        askedAt: r.askedAt,
        ...(r.resolvedAt ? { resolvedAt: r.resolvedAt } : {}),
        resolution: resolutionOf(r.state),
        questions: r.questions,
        answers: r.answers.map((a) => ({ number: a.number, text: a.text })),
      })),
      maxRounds: this.qa(task.projectId).maxRounds,
      unverified: entry.rounds.reduce((n, r) => n + r.unverified, 0),
    };
  }

  // ---- Fragen stellen (aus `complete` eines plan-Jobs, in dessen Transaktion) ---------------

  /** Wie viele Runden darf der Planer in dieser Planung noch fragen? */
  async mayAsk(task: Pick<Task, "id" | "projectId">): Promise<boolean> {
    const qa = this.qa(task.projectId);
    if (qa.mode === "off") return false;
    const entry = (await this.load()).tasks[task.id];
    return (entry?.rounds.length ?? 0) - (entry?.base ?? 0) < qa.maxRounds;
  }

  /**
   * Fragen speichern und `need-info` anwenden (in der Transaktion `tx`). Gibt eine Folge zurück, die NACH dem Commit läuft
   * (Kommentar ins Ticket). Die Datei wird zuletzt geschrieben; scheitert danach der Commit, bleibt ein Eintrag zu einer Aufgabe, die
   * nicht in `waiting-for-info` steht (harmlos, er wird bei der nächsten Runde überschrieben).
   */
  async ask(tx: StorageProvider, out: EventQueue, task: Task, file: QuestionsFile): Promise<() => Promise<void>> {
    const state = await this.load();
    const qa = this.qa(task.projectId);
    const now = this.deps.now().toISOString();
    const questions: QuestionItem[] = file.questions.map((q, i) => ({
      number: i + 1,
      text: sanitizeText(q.text, MAX_QUESTION_TEXT),
      options: (q.options ?? []).map((o) => sanitizeLine(o, MAX_OPTION_TEXT)).filter((o) => o !== ""),
      assumption: sanitizeText(q.assumption, MAX_ASSUMPTION_TEXT),
      requiresHuman: q.requiresHuman,
    }));
    await this.deps.workflow.apply(tx, task.id, "need-info", out, "Rückfrage des Planers");
    const entry: TaskEntry = state.tasks[task.id] ?? { resumeFrom: "planning", ownLogins: [], base: 0, rounds: [] };
    entry.resumeFrom = "planning";
    for (const r of entry.rounds) if (r.state === "open") r.state = "closed"; // überholt
    const round: RoundEntry = { n: entry.rounds.length + 1, askedAt: now, clockStart: now, questions, answers: [], state: "open", seen: [], unverified: 0 };
    const body = questionsComment(task, round, qa.maxRounds, this.deps.webPublicUrl);
    round.postedHash = hash(body);
    entry.rounds.push(round);
    state.tasks[task.id] = entry;
    delete state.invalid[task.id];
    await this.persist();
    return async () => {
      try {
        await this.ticket?.comment(task.id, `question:${task.id}:${round.n}`, body);
      } catch (error) {
        this.deps.reportError(error, "clarifications");
      }
    };
  }

  /** Ein Plan ist entstanden: frühere Runden zählen nicht mehr gegen `maxRounds` (Verlauf bleibt). */
  async planCreated(taskId: Id): Promise<void> {
    const entry = (await this.load()).tasks[taskId];
    if (!entry || entry.base === entry.rounds.length) return;
    entry.base = entry.rounds.length;
    await this.persist();
  }

  // ---- Antworten ------------------------------------------------------------------------

  /** Nummern der Fragen der offenen Runde */
  async openNumbers(taskId: Id): Promise<number[]> {
    return (await this.openRound(taskId))?.round.questions.map((q) => q.number) ?? [];
  }

  private store(round: RoundEntry, answers: readonly ParsedAnswer[], by: string, via: "ticket" | "web", at: string, commentId?: string): number {
    let stored = 0;
    for (const a of answers) {
      const text = sanitizeText(a.text, MAX_ANSWER_TEXT);
      if (text === "") continue;
      // Spätere Antwort zur selben Nummer überschreibt die frühere.
      round.answers = round.answers.filter((x) => x.number !== a.number);
      round.answers.push({ number: a.number, text, by, via, at, ...(commentId === undefined ? {} : { commentId }) });
      stored++;
    }
    return stored;
  }

  /**
   * Antwort aus der Web-UI. Der Aufrufer hat die Rolle schon geprüft; hier gilt: Status `waiting-for-info` (sonst 409), offene Runde,
   * bekannte Fragennummern, Längengrenzen (je Antwort und gesamt). Gespeichert wird entschärft; danach `info-received`.
   * Gleichzeitige Ticket-Antworten: die erste gültige gewinnt das Ereignis, weitere sind wirkungslos (idempotent), Antworten zur
   * selben Nummer überschreiben einander (die spätere gilt).
   */
  async answerFromWeb(taskId: Id, input: { answers: readonly { number: number | null; text: string }[]; by: string }): Promise<{ resolved: boolean }> {
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task) throw new ApiError(404, "not_found", `Aufgabe ${taskId} nicht gefunden`);
    if (task.status !== "waiting-for-info") throw new ApiError(409, "invalid_state", `Die Aufgabe ist im Status ${task.status}: Antworten sind nur in „Rückfrage“ möglich`);
    const open = await this.openRound(taskId);
    if (!open) throw new ApiError(409, "invalid_state", "Es gibt keine offene Rückfrage");
    const valid = new Set(open.round.questions.map((q) => q.number));
    if (input.answers.length === 0) throw new ApiError(400, "invalid_request", "Keine Antwort angegeben");
    let total = 0;
    for (const a of input.answers) {
      if (a.number !== null && !valid.has(a.number)) throw new ApiError(400, "unknown_question", `Frage ${a.number} gibt es in dieser Runde nicht`);
      if (a.text.length > MAX_ANSWER_TEXT) throw new ApiError(400, "answer_too_long", `Eine Antwort darf höchstens ${MAX_ANSWER_TEXT} Zeichen lang sein`);
      total += a.text.length;
    }
    if (total > MAX_ANSWERS_TOTAL) throw new ApiError(400, "answers_too_long", `Alle Antworten zusammen dürfen höchstens ${MAX_ANSWERS_TOTAL} Zeichen lang sein`);
    const clean = input.answers.map((a) => ({ number: a.number, text: sanitizeText(a.text, MAX_ANSWER_TEXT) })).filter((a) => a.text !== "");
    if (clean.length === 0) throw new ApiError(400, "invalid_request", "Keine Antwort angegeben");
    return this.exclusive(async () => {
      const again = await this.openRound(taskId);
      if (!again || again.round.n !== open.round.n) throw new ApiError(409, "invalid_state", "Die Rückfrage ist inzwischen beantwortet");
      const current = await this.deps.uow.read.tasks.get(taskId);
      if (current?.status !== "waiting-for-info") throw new ApiError(409, "invalid_state", "Antworten sind nur in „Rückfrage“ möglich");
      const at = this.deps.now().toISOString();
      this.store(again.round, clean, input.by, "web", at);
      await this.persist();
      // Spiegel ins Ticket, damit der Verlauf dort vollständig ist (entschärft, mit Marker)
      try {
        await this.ticket?.comment(taskId, `answer-web:${taskId}:${again.round.n}:${at}`, webAnswerComment(task, input.by, clean));
      } catch (error) {
        this.deps.reportError(error, "clarifications");
      }
      return { resolved: await this.resolveLocked(taskId, again.round.n, "answers", input.by) };
    });
  }

  /** `/quine weiter` aus der Web-UI. 409, wenn nicht in `waiting-for-info`. */
  async proceedFromWeb(taskId: Id, by: string): Promise<void> {
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task) throw new ApiError(404, "not_found", `Aufgabe ${taskId} nicht gefunden`);
    if (task.status !== "waiting-for-info") throw new ApiError(409, "invalid_state", `Die Aufgabe ist im Status ${task.status}: „Weiter“ gibt es nur in „Rückfrage“`);
    const open = await this.openRound(taskId);
    if (!open) throw new ApiError(409, "invalid_state", "Es gibt keine offene Rückfrage");
    const ok = await this.resolve(taskId, open.round.n, "proceed", by);
    if (!ok) throw new ApiError(409, "invalid_state", "Die Rückfrage ist inzwischen erledigt");
  }

  /** Wertet Kommentare des Tickets aus. Nur im Status `waiting-for-info` mit offener Runde. */
  async processTicketComments(task: Task, comments: readonly TrackerComment[], policy: AnswerPolicy, cancel: (by: string) => Promise<void>): Promise<void> {
    if (task.status !== "waiting-for-info") return;
    const outcome = await this.exclusive(async () => {
      const open = await this.openRound(task.id);
      if (!open) return undefined;
      const { entry, round } = open;
      const sorted = [...comments].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      // Quines eigenes Konto am Inhalt des gesendeten Kommentars erkennen (nicht nur an der Markierung: die kann jeder abschreiben).
      if (round.commentId === undefined && round.postedHash !== undefined) {
        const own = sorted.find((c) => hasQuineMarker(c.body) && (hash(c.body) === round.postedHash || hash(c.body.trim()) === round.postedHash));
        if (own) {
          round.commentId = own.id;
          if (own.author !== "" && !entry.ownLogins.includes(own.author.toLowerCase())) entry.ownLogins.push(own.author.toLowerCase());
        }
      }
      const valid = round.questions.map((q) => q.number);
      const from = Date.parse(round.askedAt);
      let result: { kind: "cancel"; by: string } | { kind: "proceed" | "answers"; by: string } | undefined;
      let changed = false;
      const denied: { id: string; author: string }[] = [];
      for (const c of sorted) {
        if (round.seen.includes(c.id)) continue;
        if (Date.parse(c.createdAt) < from || c.id === round.commentId) continue;
        round.seen.push(c.id);
        changed = true;
        if (round.seen.length > MAX_SEEN) round.seen.splice(0, round.seen.length - MAX_SEEN);
        const login = c.author.toLowerCase();
        // Nie als Antwort: Quine selbst, Bot-Konten, Kommentare mit Quine-Markierung (Fragen, Erinnerung, Plan …), leere
        if (login === "" || entry.ownLogins.includes(login) || isBotLogin(c.author, policy.bots) || hasQuineMarker(c.body) || c.body.trim() === "") continue;
        const account = policy.byLogin?.get(login);
        if (!(account ?? (policy.allowed ?? []).includes(login))) {
          round.unverified++;
          if (account === false) denied.push({ id: c.id, author: c.author });
          continue;
        }
        const command = parseClarifyCommand(c.body);
        if (command === "abbrechen") {
          result = { kind: "cancel", by: `ticket:${c.author}` };
          break; // Abbrechen gewinnt vor allem
        }
        const parsed = parseAnswerComment(c.body, valid);
        if (this.store(round, parsed.answers, `ticket:${c.author}`, "ticket", c.createdAt, c.id) > 0 && result?.kind !== "proceed") result = { kind: "answers", by: `ticket:${c.author}` };
        if (command === "weiter") result = { kind: "proceed", by: `ticket:${c.author}` };
      }
      if (changed) await this.persist();
      return { result, denied };
    });
    // Abweisungen außerhalb der Sperre melden (der Kommentar geht über die Warteschlange des Tickets)
    for (const d of outcome?.denied ?? []) {
      try {
        await policy.onDenied?.(d);
      } catch (error) {
        this.deps.reportError(error, "clarifications");
      }
    }
    const action = outcome?.result;
    if (!action) return;
    if (action.kind === "cancel") {
      await this.exclusive(async () => {
        const open = await this.openRound(task.id);
        if (!open) return;
        await cancel(action.by);
      });
      return;
    }
    const open = await this.openRound(task.id);
    if (open) await this.resolve(task.id, open.round.n, action.kind, action.by);
  }

  // ---- Auflösen ----------------------------------------------------------------------------

  private resolve(taskId: Id, n: number, how: Resolution, by: string): Promise<boolean> {
    return this.exclusive(() => this.resolveLocked(taskId, n, how, by));
  }

  /**
   * Beendet die Runde `n`: Status unmittelbar vor dem Ereignis prüfen (in der Transaktion), `info-received` anwenden. Idempotent:
   * Ist die Runde schon beendet oder die Aufgabe nicht mehr in `waiting-for-info` (abgebrochen, bereits beantwortet), passiert nichts.
   */
  private async resolveLocked(taskId: Id, n: number, how: Resolution, by: string): Promise<boolean> {
    const entry = (await this.load()).tasks[taskId];
    const round = entry?.rounds.find((r) => r.n === n);
    if (!entry || !round || round.state !== "open") return false;
    const applied = await this.deps.uow.run(async (tx, out) => {
      const current = await tx.tasks.get(taskId);
      if (current?.status !== "waiting-for-info") return undefined;
      // `info-received` fragt die Herkunft selbst ab (TaskWorkflow.setResumeFrom → resumeFromOf); ohne Eintrag: triage.
      return this.deps.workflow.tryApply(tx, taskId, "info-received", out, how === "timeout" ? "Frist für Antworten abgelaufen" : how === "proceed" ? "weiter mit Annahmen" : "Antwort erhalten");
    });
    if (!applied) return false;
    round.state = how === "answers" ? "answered" : how === "proceed" ? "proceeded" : "timeout";
    round.resolvedAt = this.deps.now().toISOString();
    round.resolvedBy = by;
    await this.persist();
    if (how !== "answers") {
      const task = await this.deps.uow.read.tasks.get(taskId);
      if (task) {
        try {
          await this.ticket?.comment(taskId, `proceed:${taskId}:${n}`, proceedComment(task, round, how === "timeout" ? "timeout" : "proceeded", by));
        } catch (error) {
          this.deps.reportError(error, "clarifications");
        }
      }
    }
    return true;
  }

  /** Eine Aufgabe wurde abgebrochen (oder verlässt `waiting-for-info` auf anderem Weg): offene Runde schließen. */
  async onStatus(taskId: Id, status: string): Promise<void> {
    if (status === "waiting-for-info") return;
    await this.exclusive(async () => {
      const entry = (await this.load()).tasks[taskId];
      const round = this.last(entry);
      if (!round || round.state !== "open") return;
      round.state = status === "cancelled" ? "cancelled" : "closed";
      round.resolvedAt = this.deps.now().toISOString();
      await this.persist();
    });
  }

  // ---- Erinnerung und Frist --------------------------------------------------------------------

  /**
   * Ein Takt: Für jede offene Runde in `waiting-for-info` gilt die Reihenfolge Abbruch > Antwort > Frist > Erinnerung.
   * - Vor Frist und Erinnerung werden neue Ticket-Antworten geholt; findet sich eine, gewinnt sie.
   * - Pause hält die Zeit an (die Dauer der Pause wird nach der Fortsetzung auf den Beginn aufgeschlagen).
   * - Der Status wird unmittelbar vor dem Ereignis erneut geprüft (in `resolveLocked` in der Transaktion).
   * - Keine Frist, solange eine Frage mit `requiresHuman` unbeantwortet ist; die Erinnerung gibt es trotzdem.
   */
  async tick(): Promise<void> {
    const state = await this.load();
    for (const [taskId, entry] of Object.entries(state.tasks)) {
      const round = this.last(entry);
      if (!round || round.state !== "open") continue;
      try {
        await this.tickTask(taskId, round.n);
      } catch (error) {
        this.deps.reportError(error, "clarifications");
      }
    }
  }

  private async tickTask(taskId: Id, n: number): Promise<void> {
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task || task.status !== "waiting-for-info") return;
    const now = this.deps.now().getTime();
    const taskPausedAt = this.deps.taskPausedSince?.(taskId);
    const paused = taskPausedAt !== undefined || this.deps.isProjectPaused?.(task.projectId) === true;
    const open = await this.openRound(taskId);
    if (!open || open.round.n !== n) return;
    const round = open.round;
    if (paused) {
      if (round.pausedSince === undefined) {
        // Die Pause zählt ab ihrem Beginn (bei einer Pause des Projekts ab dem ersten Takt, der sie sieht).
        round.pausedSince = new Date(Math.min(now, taskPausedAt === undefined ? now : Date.parse(taskPausedAt))).toISOString();
        await this.persist();
      }
      return;
    }
    if (round.pausedSince !== undefined) {
      // Fortsetzung: Die Zeit der Pause zählt nicht mit.
      const shifted = Date.parse(round.clockStart) + (now - Date.parse(round.pausedSince));
      round.clockStart = new Date(shifted).toISOString();
      delete round.pausedSince;
      await this.persist();
    }
    const qa = this.qa(task.projectId);
    const elapsed = now - Date.parse(round.clockStart);
    const timeoutDue = qa.timeoutDays > 0 && elapsed >= qa.timeoutDays * DAY_MS;
    const remindDue = qa.remindAfterDays > 0 && round.remindedAt === undefined && elapsed >= qa.remindAfterDays * DAY_MS;
    if (!timeoutDue && !remindDue) return;
    // Antworten im Ticket gewinnen vor Frist und Erinnerung: erst holen, dann neu entscheiden.
    await this.ticket?.pull(taskId);
    const fresh = await this.openRound(taskId);
    if (!fresh || fresh.round.n !== n) return;
    const humanOpen = fresh.round.questions.some((q) => q.requiresHuman && !fresh.round.answers.some((a) => a.number === q.number));
    if (timeoutDue && !humanOpen) {
      await this.resolve(taskId, n, "timeout", "system");
      return;
    }
    if (remindDue) await this.remind(taskId, n, qa.remindAfterDays);
  }

  private remind(taskId: Id, n: number, days: number): Promise<void> {
    return this.exclusive(async () => {
      const open = await this.openRound(taskId);
      if (!open || open.round.n !== n || open.round.remindedAt !== undefined) return;
      const task = await this.deps.uow.read.tasks.get(taskId); // Status unmittelbar vor dem Ereignis
      if (task?.status !== "waiting-for-info") return;
      open.round.remindedAt = this.deps.now().toISOString();
      await this.persist();
      try {
        await this.ticket?.comment(taskId, `reminder:${taskId}:${n}`, reminderComment(task, open.round, days, this.deps.webPublicUrl));
      } catch (error) {
        this.deps.reportError(error, "clarifications");
      }
    });
  }

  // ---- Export und Import ---------------------------------------------------------------------------

  async exportState(taskIds: readonly Id[]): Promise<Record<Id, ClarificationsExport>> {
    await this.logic;
    const state = await this.load();
    const out: Record<Id, ClarificationsExport> = {};
    for (const id of taskIds) if (state.tasks[id]) out[id] = structuredClone(state.tasks[id] as TaskEntry);
    return out;
  }

  /** Vorhandenes wird nie überschrieben (Wiederholung ist harmlos). */
  async importState(input: Record<Id, ClarificationsExport>): Promise<void> {
    const state = await this.load();
    let changed = false;
    for (const [id, entry] of Object.entries(input)) {
      if (state.tasks[id] || state.invalid[id] !== undefined) continue;
      state.tasks[id] = structuredClone(entry);
      changed = true;
    }
    if (changed) await this.persist();
  }
}

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
export type { QuestionsFile as ClarificationQuestionsFile };
