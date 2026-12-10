import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";

/**
 * Verlauf des Ignorierens von Abhängigkeiten (Entscheidung 0028): wer hat wann welche Abhängigkeit einer Aufgabe ignoriert.
 * `Task.ignoredDependencies` kennt nur die IDs; Person und Zeit stehen hier, in `<dataDir>/ignored-dependencies.json`.
 * Nur der Server schreibt; atomar (temporäre Datei, dann `rename`), Schreibvorgänge nacheinander. Eine kaputte Datei gilt als leer
 * (mit Warnung). Je (Aufgabe, Abhängigkeit) gibt es höchstens einen Eintrag: Das erste Ignorieren zählt.
 */

export const ignoredEntrySchema = z.object({ dependencyId: z.string().min(1), by: z.string(), at: z.string() });
export type IgnoredEntry = z.infer<typeof ignoredEntrySchema>;
const stateSchema = z.object({ tasks: z.record(z.array(ignoredEntrySchema)).default({}) });
type State = z.infer<typeof stateSchema>;

export class DependencyIgnoreLog {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger }) {
    this.file = join(deps.dataDir, "ignored-dependencies.json");
  }

  /** Die Einträge einer Aufgabe, älteste zuerst. */
  async list(taskId: Id): Promise<IgnoredEntry[]> {
    return structuredClone((await this.load()).tasks[taskId] ?? []);
  }

  /** Vermerkt das Ignorieren; schon vermerkt (gleiche Aufgabe und Abhängigkeit) = nichts zu tun. */
  async record(taskId: Id, entry: IgnoredEntry): Promise<void> {
    await this.mutate((s) => {
      const list = (s.tasks[taskId] ??= []);
      if (!list.some((e) => e.dependencyId === entry.dependencyId)) list.push({ ...entry });
    });
  }

  /** Nur lesend (Export, Entscheidung 0024): die Einträge der gegebenen Aufgaben. */
  async exportState(taskIds: readonly Id[]): Promise<Record<Id, IgnoredEntry[]>> {
    await this.chain;
    const state = await this.load();
    const out: Record<Id, IgnoredEntry[]> = {};
    for (const id of taskIds) if ((state.tasks[id]?.length ?? 0) > 0) out[id] = structuredClone(state.tasks[id] as IgnoredEntry[]);
    return out;
  }

  /** Schreibend (Import, Entscheidung 0024): ergänzt fehlende Einträge, überschreibt nie, doppelt nie. */
  async importState(entries: Record<Id, IgnoredEntry[]>): Promise<void> {
    if (Object.keys(entries).length === 0) return;
    await this.mutate((s) => {
      for (const [taskId, list] of Object.entries(entries)) {
        const own = (s.tasks[taskId] ??= []);
        for (const e of list) if (!own.some((x) => x.dependencyId === e.dependencyId)) own.push({ ...e });
      }
    });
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("ignored-dependencies.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("ignored-dependencies.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { tasks: {} };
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
