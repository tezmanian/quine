import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";

/**
 * Pause einzelner Aufgaben. `TaskStatus` und `Task` liegen im SDK und bleiben unverändert: Die Pause ist kein Status, sondern ein
 * Merkmal, das nur der Server in `<dataDir>/task-pause.json` speichert (Version 1, `{ [taskId]: { at, by, via } }`).
 * Atomar (temporäre Datei, dann `rename`), Schreibvorgänge nacheinander; eine kaputte Datei gilt als leer (mit Warnung).
 * `via` merkt die Quelle: Eine Pause per Ticket-Label (`label`) hebt nur das Entfernen des Labels auf, eine Pause per Web (`web`) nicht.
 */

export const pauseEntrySchema = z.object({ at: z.string(), by: z.string(), via: z.enum(["web", "label"]).default("web") });
export type PauseEntry = z.infer<typeof pauseEntrySchema>;
const stateSchema = z.object({ version: z.literal(1).default(1), tasks: z.record(pauseEntrySchema).default({}) });
type State = z.infer<typeof stateSchema>;

export class TaskPauseStore {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger; now?: () => Date }) {
    this.file = join(deps.dataDir, "task-pause.json");
  }

  /** Liest die Datei; danach antworten `isPaused`/`get` synchron. */
  async load(): Promise<void> {
    this.state = await this.read();
  }

  isPaused(taskId: Id): boolean {
    return this.state?.tasks[taskId] !== undefined;
  }

  get(taskId: Id): PauseEntry | undefined {
    const entry = this.state?.tasks[taskId];
    return entry ? { ...entry } : undefined;
  }

  /** Pausiert die Aufgabe; ist sie schon pausiert, bleibt der erste Eintrag (Zeitpunkt, Urheber) bestehen. Gibt den Eintrag zurück. */
  async pause(taskId: Id, by: string, via: "web" | "label" = "web"): Promise<PauseEntry> {
    let result: PauseEntry | undefined;
    await this.mutate((s) => {
      const existing = s.tasks[taskId];
      if (existing) {
        result = existing;
        return false;
      }
      result = { at: (this.deps.now?.() ?? new Date()).toISOString(), by, via };
      s.tasks[taskId] = result;
      return true;
    });
    return { ...(result as PauseEntry) };
  }

  /** Setzt fort; idempotent. `true`, wenn die Aufgabe pausiert war. */
  async resume(taskId: Id): Promise<boolean> {
    let was = false;
    await this.mutate((s) => {
      was = s.tasks[taskId] !== undefined;
      delete s.tasks[taskId];
      return was;
    });
    return was;
  }

  /** Vergisst die Aufgabe (gelöscht o. Ä.). */
  async forget(taskId: Id): Promise<void> {
    await this.resume(taskId);
  }

  /** Entfernt Einträge von Aufgaben, die es nicht mehr gibt. */
  async prune(exists: (taskId: Id) => Promise<boolean>): Promise<void> {
    for (const id of Object.keys(this.state?.tasks ?? {})) if (!(await exists(id))) await this.forget(id);
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("task-pause.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("task-pause.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, tasks: {} };
    }
  }

  /** `fn` ändert eine Kopie und gibt zurück, ob geschrieben werden soll. Der Stand im Speicher ändert sich erst nach dem Schreiben. */
  private mutate(fn: (state: State) => boolean): Promise<void> {
    const run = this.chain.then(async () => {
      this.state ??= await this.read();
      const next = structuredClone(this.state);
      if (!fn(next)) return;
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
