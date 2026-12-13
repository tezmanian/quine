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
}

const empty = (): State => ({ version: 1, threads: {}, tasks: {}, seen: [] });
const threadKey = (service: string, ref: string): string => `${service}|${ref}`;

export class ChatStore {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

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

  /** Merkt das Ereignis; `false`, wenn es schon verarbeitet wurde (oder verarbeitet wird). Vor der Verarbeitung aufrufen: höchstens einmal. */
  async claim(key: string): Promise<boolean> {
    const state = await this.load();
    if (state.seen.includes(key)) return false;
    return this.mutate((s) => {
      if (s.seen.includes(key)) return false;
      s.seen.push(key);
      if (s.seen.length > MAX_SEEN) s.seen.splice(0, s.seen.length - MAX_SEEN);
      return true;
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

  async taskOf(service: string, ref: string): Promise<Id | undefined> {
    return (await this.load()).threads[threadKey(service, ref)];
  }

  async infoOf(taskId: Id): Promise<ChatTaskInfo | undefined> {
    return (await this.load()).tasks[taskId];
  }
}
