import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";

/**
 * Globale Pause („Alle Jobs pausieren“, nur Admin): Der Server vergibt keine neuen Jobs (Scheduler und `WorkerService.claim`, alle
 * Job-Arten); laufende Jobs laufen fertig. Server-eigene Datei `<dataDir>/system-pause.json` (Version 1, `{ pause?: { at, by, reason? } }`),
 * atomar wie `task-pause.json`; eine kaputte Datei gilt als „nicht pausiert“ (mit Warnung). Kein Teil des Exports.
 */

export const systemPauseSchema = z.object({ at: z.string(), by: z.string(), reason: z.string().max(300).optional() });
export type SystemPause = z.infer<typeof systemPauseSchema>;
const stateSchema = z.object({ version: z.literal(1).default(1), pause: systemPauseSchema.optional() });
type State = z.infer<typeof stateSchema>;

export class SystemPauseStore {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger; now?: () => Date }) {
    this.file = join(deps.dataDir, "system-pause.json");
  }

  /** Liest die Datei; danach antworten `isPaused`/`get` synchron. */
  async load(): Promise<void> {
    this.state = await this.read();
  }

  isPaused(): boolean {
    return this.state?.pause !== undefined;
  }

  get(): SystemPause | undefined {
    const p = this.state?.pause;
    return p ? { ...p } : undefined;
  }

  /** Pausiert; ist schon pausiert, bleibt der erste Eintrag (Zeitpunkt, Urheber) bestehen. `changed`: war vorher nicht pausiert. */
  async pause(by: string, reason?: string): Promise<{ pause: SystemPause; changed: boolean }> {
    let result: SystemPause | undefined;
    let changed = false;
    await this.mutate((s) => {
      if (s.pause) {
        result = s.pause;
        return false;
      }
      result = { at: (this.deps.now?.() ?? new Date()).toISOString(), by, ...(reason ? { reason } : {}) };
      s.pause = result;
      changed = true;
      return true;
    });
    return { pause: { ...(result as SystemPause) }, changed };
  }

  /** Setzt fort; idempotent. `true`, wenn pausiert war. */
  async resume(): Promise<boolean> {
    let was = false;
    await this.mutate((s) => {
      was = s.pause !== undefined;
      delete s.pause;
      return was;
    });
    return was;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("system-pause.json konnte nicht gelesen werden; es gilt: nicht pausiert", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1 };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("system-pause.json ist beschädigt und wird ignoriert; es gilt: nicht pausiert", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1 };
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
