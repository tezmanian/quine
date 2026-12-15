import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import { cleanTestName } from "./flaky-names.js";

/**
 * Bekannte Wackler je Projekt: Name des fehlgeschlagenen Tests oder, ohne Testnamen (Annotations), des roten Laufs, erstes und letztes Auftreten, Zähler. Gespeichert in `<dataDir>/flaky.json`
 * (atomar über eine Schreibkette wie `ci.json`; eine kaputte Datei gilt als leer, mit Warnung). Nur der Server schreibt sie.
 */

export const flakyEntrySchema = z.object({ name: z.string(), firstSeen: z.string(), lastSeen: z.string(), count: z.number().int().min(1) });
export type FlakyEntry = z.infer<typeof flakyEntrySchema>;
const stateSchema = z.object({ projects: z.record(z.array(flakyEntrySchema)).default({}) });
type State = z.infer<typeof stateSchema>;

const MAX_PER_PROJECT = 500;
const MAX_NAME = 200;

export interface FlakyDeps {
  dataDir: string;
  now: () => Date;
  log: Logger;
  /** Wird nach dem Zählen gerufen (Rohdaten für den Lernlauf, Entscheidung 0033); Fehler darin ändern nichts */
  onRecord?: (projectId: Id, names: readonly string[]) => void | Promise<void>;
}

export class FlakyTests {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: FlakyDeps) {
    this.file = join(deps.dataDir, "flaky.json");
  }

  /** Die Einträge eines Projekts, häufigste zuerst. */
  async list(projectId: Id): Promise<FlakyEntry[]> {
    await this.chain;
    const entries = (await this.load()).projects[projectId] ?? [];
    return structuredClone(entries).sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen) || a.name.localeCompare(b.name));
  }

  /** Zählt je Name einmal hoch. Fehler beim Schreiben stören die CI-Auswertung nicht (Warnung). */
  async record(projectId: Id, names: readonly string[]): Promise<void> {
    const unique = [...new Set(names.map((n) => cleanTestName(n).slice(0, MAX_NAME)))].filter((n) => n !== "");
    if (unique.length === 0) return;
    const at = this.deps.now().toISOString();
    try {
      await this.mutate((s) => {
        const list = (s.projects[projectId] ??= []);
        for (const name of unique) {
          const entry = list.find((e) => e.name === name);
          if (entry) {
            entry.count += 1;
            entry.lastSeen = at;
          } else list.push({ name, firstSeen: at, lastSeen: at, count: 1 });
        }
        if (list.length > MAX_PER_PROJECT) {
          list.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
          list.length = MAX_PER_PROJECT;
        }
      });
      await this.deps.onRecord?.(projectId, unique);
    } catch (error) {
      this.deps.log.warn("flaky.json konnte nicht geschrieben werden", { message: error instanceof Error ? error.message : String(error) });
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("flaky.json konnte nicht gelesen werden; es gilt: leer", { message: String(error) });
      return { projects: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("flaky.json ist beschädigt und wird ignoriert; es gilt: leer", { message: error instanceof Error ? error.message : String(error) });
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
