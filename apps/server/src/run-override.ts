import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import { EFFORTS } from "./agent-options.js";
import { AGENT_MODEL_PATTERN } from "./settings.js";

/**
 * Abweichung nur für den nächsten Lauf einer Aufgabe („Wiederholen“/„Nachbessern“ mit anderem Agenten, Modell oder Aufwand).
 * Der Server merkt sie je Aufgabe in `<dataDir>/run-override.json` (Version 1, `{ [taskId]: { agentId?, model?, effort?, at } }`),
 * wendet sie beim nächsten Claim eines plan-/build-Jobs an und verbraucht sie dort (`take`). Gilt nie dauerhaft.
 * Atomar geschrieben (temporäre Datei, dann `rename`), Schreibvorgänge nacheinander, nur der Server schreibt. Eine kaputte Datei
 * gilt als leer (mit Warnung).
 */

export const overrideFieldsSchema = z
  .object({
    agentId: z.string().min(1).max(40).optional(),
    model: z.string().regex(AGENT_MODEL_PATTERN).optional(),
    effort: z.enum(EFFORTS).optional(),
  })
  .strict();
export type RunOverride = z.infer<typeof overrideFieldsSchema>;
/** Ungeprüfte Eingabe der API (Zeichenketten); `checkOverride` des Dienstes macht daraus `RunOverride` */
export interface RawOverride {
  agentId?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
}

const entrySchema = z.object({
  agentId: z.string().max(40).optional(),
  model: z.string().max(128).optional(),
  effort: z.enum(EFFORTS).optional(),
  at: z.string(),
});
export type RunOverrideEntry = z.infer<typeof entrySchema>;
const stateSchema = z.object({ version: z.literal(1).default(1), tasks: z.record(entrySchema).default({}) });
type State = z.infer<typeof stateSchema>;

/** Nur die gesetzten Felder (leere Zeichenketten und `undefined` entfallen) */
export function cleanOverride(o: RawOverride): RunOverride {
  return {
    ...(o.agentId ? { agentId: o.agentId } : {}),
    ...(o.model ? { model: o.model } : {}),
    ...(o.effort ? { effort: o.effort as RunOverride["effort"] } : {}),
  };
}

export class RunOverrideStore {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger; now?: () => Date }) {
    this.file = join(deps.dataDir, "run-override.json");
  }

  async load(): Promise<void> {
    this.state = await this.read();
  }

  /** Die gemerkte Abweichung der Aufgabe (ohne sie zu verbrauchen) */
  peek(taskId: Id): RunOverrideEntry | undefined {
    const entry = this.state?.tasks[taskId];
    return entry ? { ...entry } : undefined;
  }

  /** Merkt die Abweichung (überschreibt eine unverbrauchte); ein leeres Objekt löscht sie. */
  async set(taskId: Id, override: RawOverride): Promise<void> {
    const clean = cleanOverride(override);
    const empty = Object.keys(clean).length === 0;
    await this.mutate((s) => {
      if (empty) {
        const had = s.tasks[taskId] !== undefined;
        delete s.tasks[taskId];
        return had;
      }
      s.tasks[taskId] = { ...clean, at: (this.deps.now?.() ?? new Date()).toISOString() };
      return true;
    });
  }

  /** Gibt die Abweichung zurück und entfernt sie (verbrauchen) */
  async take(taskId: Id): Promise<RunOverrideEntry | undefined> {
    let taken: RunOverrideEntry | undefined;
    await this.mutate((s) => {
      taken = s.tasks[taskId];
      delete s.tasks[taskId];
      return taken !== undefined;
    });
    return taken ? { ...taken } : undefined;
  }

  async remove(taskId: Id): Promise<boolean> {
    return (await this.take(taskId)) !== undefined;
  }

  taskIds(): Id[] {
    return Object.keys(this.state?.tasks ?? {});
  }

  /** Entfernt die Einträge von Aufgaben, die es nicht mehr gibt; Rückgabe: Anzahl */
  async prune(exists: (taskId: Id) => Promise<boolean>): Promise<number> {
    const gone: Id[] = [];
    for (const id of this.taskIds()) if (!(await exists(id))) gone.push(id);
    if (gone.length === 0) return 0;
    await this.mutate((s) => {
      for (const id of gone) delete s.tasks[id];
      return true;
    });
    return gone.length;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("run-override.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("run-override.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, tasks: {} };
    }
  }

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
