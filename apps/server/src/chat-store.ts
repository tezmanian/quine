import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Id, Logger } from "@quine/plugin-sdk";

/**
 * Zuordnung Chat-Thread ↔ Aufgabe (`<dataDir>/chat.json`, atomar geschrieben, nur der Server schreibt) und die zuletzt verarbeiteten
 * Ereignisse (Idempotenz: Der Dienst liefert nach einem Neustart oder einer Wiederholung dieselben Ereignisse noch einmal).
 * Kein Teil der Datenbank. Enthält nur Kennungen von Nachrichten, nie Text.
 */

export const MAX_THREADS = 5000;
export const MAX_SEEN = 2000;

export interface ChatTaskInfo {
  service: string;
  channel: string;
  /** Direktnachricht: gilt `chat.directMessages` statt der Kanalliste */
  direct: boolean;
  /** Verweis auf die Nachricht, mit der die Aufgabe begann (Antworten gehen als Antwort darauf) */
  root: string;
}

interface State {
  version: 1;
  /** `<dienst>|<verweis>` → Aufgabe */
  threads: Record<string, Id>;
  tasks: Record<Id, ChatTaskInfo>;
  /** `<dienst>:<id>` verarbeiteter Ereignisse, älteste zuerst */
  seen: string[];
  /** `<dienst>|<verweis>` einer Plan-Nachricht → Plan (Freigabe/Ablehnung gilt nur für diesen Plan) */
  plans: Record<string, Id>;
  /** `<dienst>:<id>` eines noch nicht abgeschlossenen Ereignisses → was dafür schon entstanden ist (Wiederholung legt nichts doppelt an) */
  progress: Record<string, ChatProgress>;
}

export interface ChatProgress {
  /** Das Ticket im Tracker, falls schon angelegt */
  ticket?: { externalId: string; url: string };
  /** Die Aufgabe, falls schon angelegt */
  taskId?: Id;
}

const empty = (): State => ({ version: 1, threads: {}, tasks: {}, seen: [], plans: {}, progress: {} });
const threadKey = (service: string, ref: string): string => `${service}|${ref}`;

export class ChatStore {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  /** Ereignisse in Arbeit (nur Arbeitsspeicher): eine doppelte, parallele Zustellung wird abgewiesen */
  private readonly running = new Set<string>();

  constructor(private readonly deps: { dataDir: string; log: Pick<Logger, "warn"> }) {
    this.file = join(deps.dataDir, "chat.json");
  }

  private async load(): Promise<State> {
    if (this.state) return this.state;
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<State>;
      this.state = { ...empty(), ...(raw.version === 1 ? raw : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("chat.json nicht lesbar, beginne leer", { message: error instanceof Error ? error.message : String(error) });
      this.state = empty();
    }
    return this.state;
  }

  /** Schreib-Warteschlange: ändert den Stand und schreibt atomar (temporäre Datei, dann umbenennen). */
  private mutate<T>(change: (state: State) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const state = await this.load();
      const result = change(state);
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(state)}\n`, "utf8");
      await rename(tmp, this.file);
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Beginnt die Verarbeitung; `false`, wenn das Ereignis schon verarbeitet wurde oder gerade verarbeitet wird. Danach `done` (Erfolg) oder `release` (Fehler). */
  async begin(key: string): Promise<boolean> {
    if (this.running.has(key)) return false;
    this.running.add(key);
    try {
      if ((await this.load()).seen.includes(key)) {
        this.running.delete(key);
        return false;
      }
      return true;
    } catch (error) {
      this.running.delete(key);
      throw error;
    }
  }

  /** Markiert das Ereignis als verarbeitet (erst nach Erfolg) und vergisst den Fortschritt. */
  async done(key: string): Promise<void> {
    try {
      await this.mutate((s) => {
        if (!s.seen.includes(key)) s.seen.push(key);
        if (s.seen.length > MAX_SEEN) s.seen.splice(0, s.seen.length - MAX_SEEN);
        delete s.progress[key];
      });
    } finally {
      this.running.delete(key);
    }
  }

  /** Nimmt die Bearbeitung zurück (Fehler): Eine Wiederholung wird wieder verarbeitet. */
  release(key: string): void {
    this.running.delete(key);
  }

  async progressOf(key: string): Promise<ChatProgress> {
    return { ...(await this.load()).progress[key] };
  }

  /** Hält fest, was für das Ereignis schon entstanden ist (Ticket, Aufgabe). */
  async setProgress(key: string, part: ChatProgress): Promise<void> {
    await this.mutate((s) => {
      s.progress[key] = { ...s.progress[key], ...part };
      const keys = Object.keys(s.progress);
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SEEN))) delete s.progress[k];
    });
  }

  /** Verknüpft eine Nachricht (Verweis) mit der Aufgabe; `info` nur beim Anlegen der Aufgabe. */
  async link(service: string, ref: string, taskId: Id, info?: ChatTaskInfo): Promise<void> {
    await this.mutate((s) => {
      s.threads[threadKey(service, ref)] = taskId;
      if (info) s.tasks[taskId] = info;
      const keys = Object.keys(s.threads);
      for (const key of keys.slice(0, Math.max(0, keys.length - MAX_THREADS))) delete s.threads[key];
    });
  }

  /** Verknüpft die gesendete Plan-Nachricht mit dem Plan. */
  async linkPlan(service: string, ref: string, planId: Id): Promise<void> {
    await this.mutate((s) => {
      s.plans[threadKey(service, ref)] = planId;
      const keys = Object.keys(s.plans);
      for (const key of keys.slice(0, Math.max(0, keys.length - MAX_THREADS))) delete s.plans[key];
    });
  }

  async planOf(service: string, ref: string): Promise<Id | undefined> {
    return (await this.load()).plans[threadKey(service, ref)];
  }

  async taskOf(service: string, ref: string): Promise<Id | undefined> {
    return (await this.load()).threads[threadKey(service, ref)];
  }

  async infoOf(taskId: Id): Promise<ChatTaskInfo | undefined> {
    return (await this.load()).tasks[taskId];
  }
}
