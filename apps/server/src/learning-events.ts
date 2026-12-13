import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import { neutralizeLog, stripAnsi } from "./ci-log.js";

/**
 * Rohdaten für den Lernlauf (Entscheidung 0033, Baustein A, Regel 1): knappe Ereignisse je Projekt in `<dataDir>/learning-events.json`
 * (atomar über eine Schreibkette wie `flaky.json`; eine kaputte Datei gilt als leer, mit Warnung). Nur der Server schreibt sie.
 *
 * Ein Ereignis hat eine Quelle, eine Zeit, einen Verweis (Aufgabe, PR, Lauf) und einen Text. Der Text ist fremd (Menschen, Agents, CI):
 * Er wird entschärft (`neutralizeLog`), von Steuerzeichen und Secrets befreit und auf 500 Zeichen gekürzt. Gesammelt wird nur bei
 * `learning.mode` ≠ `off`; Fehler beim Schreiben stören den Ablauf nie (Warnung).
 */

export const LEARNING_SOURCES = ["rejection", "review-finding", "feedback", "ci", "task-end", "review-missed"] as const;
export type LearningSource = (typeof LEARNING_SOURCES)[number];

export type LearningMode = "off" | "suggest" | "use-only";

export const MAX_EVENT_TEXT = 500;
export const MAX_EVENTS_PER_PROJECT = 500;

export const learningRefSchema = z
  .object({
    taskId: z.string().optional(),
    planId: z.string().optional(),
    runId: z.string().optional(),
    pr: z.number().int().min(1).optional(),
  })
  .strict();
export type LearningRef = z.infer<typeof learningRefSchema>;

export const learningEventSchema = z.object({
  /** Fortlaufende Nummer im Projekt */
  seq: z.number().int().min(1),
  /** Kennung für Verweise der Regeln (`E<seq>`) */
  id: z.string(),
  source: z.enum(LEARNING_SOURCES),
  at: z.string(),
  ref: learningRefSchema.default({}),
  text: z.string(),
});
export type LearningEvent = z.infer<typeof learningEventSchema>;

const stateSchema = z.object({
  projects: z.record(z.object({ nextSeq: z.number().int().min(1).default(1), events: z.array(learningEventSchema).default([]) })).default({}),
});
type State = z.infer<typeof stateSchema>;

/** Muster für Zugangsdaten; Treffer werden durch `[maskiert]` ersetzt. Absichtlich großzügig: lieber zu viel maskiert als ein Secret im Prompt. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:authorization|x-access-token|api[_-]?key|secret|token|passwd|password)\s*[:=]\s*\S+/gi,
  /\/\/[^\s/:@]+:[^\s/@]+@/g,
];
export const MASK = "[maskiert]";

/** Ersetzt Zugangsdaten im Text durch eine Marke. */
export function maskSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, MASK);
  return out;
}

/**
 * Fremden Text für ein Ereignis aufbereiten: ohne Farbsequenzen und Steuerzeichen, Secrets maskiert, entschärft (`@`, HTML-Kommentare),
 * Zeilenumbrüche zu Leerzeichen, auf `MAX_EVENT_TEXT` Zeichen gekürzt (nach dem Entschärfen, damit die Grenze für die Ausgabe gilt).
 */
export function sanitizeEventText(text: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = stripAnsi(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  const safe = neutralizeLog(maskSecrets(plain));
  if (safe.length <= MAX_EVENT_TEXT) return safe;
  let cut = safe.slice(0, MAX_EVENT_TEXT - 1);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

export interface LearningEventsDeps {
  dataDir: string;
  now: () => Date;
  log: Logger;
  /** Wirksames `learning.mode` des Projekts; ohne: `suggest` */
  mode?: (projectId: Id) => LearningMode;
}

export interface NewLearningEvent {
  source: LearningSource;
  text: string;
  ref?: LearningRef;
}

export class LearningEvents {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: LearningEventsDeps) {
    this.file = join(deps.dataDir, "learning-events.json");
  }

  modeOf(projectId: Id): LearningMode {
    return this.deps.mode?.(projectId) ?? "suggest";
  }

  /** Die Ereignisse eines Projekts, älteste zuerst; `afterSeq`: nur neuere. */
  async list(projectId: Id, afterSeq = 0): Promise<LearningEvent[]> {
    await this.chain;
    const own = (await this.load()).projects[projectId];
    return structuredClone((own?.events ?? []).filter((e) => e.seq > afterSeq));
  }

  /** Nummer des jüngsten Ereignisses (0 ohne). */
  async lastSeq(projectId: Id): Promise<number> {
    await this.chain;
    return ((await this.load()).projects[projectId]?.nextSeq ?? 1) - 1;
  }

  /**
   * Hält ein Ereignis fest (nur bei `learning.mode` ≠ `off`). Der Text wird entschärft, maskiert und gekürzt. Fehler beim Schreiben
   * werfen nie (Warnung); ein leerer Text nach der Aufbereitung zählt nicht.
   */
  async record(projectId: Id, event: NewLearningEvent): Promise<void> {
    try {
      if (this.modeOf(projectId) === "off") return;
      const text = sanitizeEventText(event.text);
      if (text === "") return;
      const ref = learningRefSchema.safeParse(event.ref ?? {});
      const at = this.deps.now().toISOString();
      await this.mutate((s) => {
        const own = (s.projects[projectId] ??= { nextSeq: 1, events: [] });
        const seq = own.nextSeq++;
        own.events.push({ seq, id: `E${seq}`, source: event.source, at, ref: ref.success ? ref.data : {}, text });
        if (own.events.length > MAX_EVENTS_PER_PROJECT) own.events.splice(0, own.events.length - MAX_EVENTS_PER_PROJECT);
      });
    } catch (error) {
      this.deps.log.warn("learning-events.json konnte nicht geschrieben werden", { message: error instanceof Error ? error.message : String(error) });
    }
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("learning-events.json konnte nicht gelesen werden; es gilt: leer", { message: String(error) });
      return { projects: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("learning-events.json ist beschädigt und wird ignoriert; es gilt: leer", { message: error instanceof Error ? error.message : String(error) });
      return { projects: {} };
    }
  }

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
