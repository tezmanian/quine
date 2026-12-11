import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";

/**
 * Handarchivierung einzelner Aufgaben. `Task` und `TaskStatus` liegen im SDK und bleiben unverändert: Das Merkmal speichert nur der
 * Server in `<dataDir>/task-archive.json` (Version 1, `{ [taskId]: { state, at, by } }`), wie die Aufgabenpause.
 * `archived`: von Hand archiviert (gilt immer). `restored`: von Hand zurückgeholt; die automatische Regel zählt `archiveAfterDays` ab `at`.
 * Atomar (temporäre Datei, dann `rename`), Schreibvorgänge nacheinander; eine kaputte Datei gilt als leer (mit Warnung).
 */

export const archiveEntrySchema = z.object({ state: z.enum(["archived", "restored"]), at: z.string(), by: z.string(), status: z.string().optional() });
export type ArchiveEntry = z.infer<typeof archiveEntrySchema>;
const stateSchema = z.object({ version: z.literal(1).default(1), tasks: z.record(archiveEntrySchema).default({}) });
type State = z.infer<typeof stateSchema>;

export class TaskArchiveStore {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger; now?: () => Date }) {
    this.file = join(deps.dataDir, "task-archive.json");
  }

  /** Liest die Datei; danach antwortet `get` synchron. */
  async load(): Promise<void> {
    this.state = await this.read();
  }

  get(taskId: Id): ArchiveEntry | undefined {
    const entry = this.state?.tasks[taskId];
    return entry ? { ...entry } : undefined;
  }

  /** Archiviert von Hand und merkt den Status; ein Eintrag mit gleichem (oder ohne) Status bleibt, ein abweichender wird ersetzt. */
  archive(taskId: Id, by: string, status?: string): Promise<ArchiveEntry> {
    return this.set(taskId, "archived", by, status);
  }

  /** Holt zurück; ist sie schon zurückgeholt, bleibt der erste Eintrag (die Frist läuft ab dem ersten Zurückholen). */
  restore(taskId: Id, by: string): Promise<ArchiveEntry> {
    return this.set(taskId, "restored", by);
  }

  private async set(taskId: Id, state: ArchiveEntry["state"], by: string, status?: string): Promise<ArchiveEntry> {
    let result: ArchiveEntry | undefined;
    await this.mutate((s) => {
      const existing = s.tasks[taskId];
      if (existing?.state === state && (state !== "archived" || existing.status === undefined || existing.status === status)) {
        result = existing;
        return false;
      }
      result = { state, at: (this.deps.now?.() ?? new Date()).toISOString(), by, ...(state === "archived" && status ? { status } : {}) };
      s.tasks[taskId] = result;
      return true;
    });
    return { ...(result as ArchiveEntry) };
  }

  /** Vergisst die Aufgabe (gelöscht o. Ä.). */
  async forget(taskId: Id): Promise<void> {
    await this.mutate((s) => {
      const had = s.tasks[taskId] !== undefined;
      delete s.tasks[taskId];
      return had;
    });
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("task-archive.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("task-archive.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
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
