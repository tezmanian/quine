import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";

/**
 * Verlauf der Änderungen an Projekt-Einstellungen mit Prompt-Texten (Entscheidung 0029, Baustein A): wer hat wann welchen Wert
 * gesetzt oder zurückgesetzt. Die Datei `<dataDir>/settings-history.json` speichert bewusst **nicht den Text** (Prompts können
 * Secrets enthalten, wenn Menschen sie dort eintragen), nur Schlüssel, Aktion und Länge. Nur der Server schreibt; atomar
 * (temporäre Datei, dann `rename`), Schreibvorgänge nacheinander. Je Projekt bleiben die letzten `MAX_HISTORY_ENTRIES` Einträge.
 * Eine kaputte Datei gilt als leer (mit Warnung).
 *
 * Ausnahme: Einträge zu Agenten (`agents:<id>`, Entscheidung 0036) tragen zusätzlich `field`, `old` und `new` mit auf
 * `MAX_HISTORY_VALUE` Zeichen gekürztem Text. Agententexte laufen durch `noToken` (keine Zugangsdaten-Muster); alte Texte
 * aus der Migration filtert der Aufrufer zusätzlich mit `hasTokenPattern`. `prompts.*` bleibt ohne Text.
 */

export const MAX_HISTORY_ENTRIES = 200;
/** Nur Schlüssel mit diesem Präfix landen im Verlauf */
export const HISTORY_KEY_PREFIX = "prompts.";

/** Höchstlänge eines gespeicherten alten/neuen Werts (ohne die Auslassung) */
export const MAX_HISTORY_VALUE = 200;

/** Kürzt einen Wert für den Verlauf auf `MAX_HISTORY_VALUE` Zeichen und hängt „…“ an, wenn etwas fehlt. */
export function clipHistoryValue(value: string): string {
  return value.length > MAX_HISTORY_VALUE ? `${value.slice(0, MAX_HISTORY_VALUE)}…` : value;
}

export const historyEntrySchema = z.object({
  key: z.string().min(1),
  action: z.enum(["set", "reset"]),
  /** Länge des neuen Textes in Zeichen (nur bei `set`) */
  length: z.number().int().min(0).optional(),
  /** Anzeigename des Benutzers (oder `system`) und seine ID */
  /** Nur Agenten-Einträge: geändertes Feld und gekürzter alter/neuer Wert (bei `reset` fehlt `new` = erbt) */
  field: z.string().min(1).max(40).optional(),
  old: z.string().max(MAX_HISTORY_VALUE + 1).optional(),
  new: z.string().max(MAX_HISTORY_VALUE + 1).optional(),
  by: z.string(),
  byId: z.string(),
  at: z.string(),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;
const stateSchema = z.object({ projects: z.record(z.array(historyEntrySchema)).default({}) });
type State = z.infer<typeof stateSchema>;

export class SettingsHistory {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger }) {
    this.file = join(deps.dataDir, "settings-history.json");
  }

  /** Die Einträge eines Projekts, neueste zuerst; `key` filtert auf einen Schlüssel. */
  async list(projectId: Id, key?: string): Promise<HistoryEntry[]> {
    await this.chain;
    const list = (await this.load()).projects[projectId] ?? [];
    return structuredClone(list.filter((e) => key === undefined || e.key === key).reverse());
  }

  /** Hängt Einträge an (je Projekt gekürzt auf die letzten 200). */
  async record(projectId: Id, entries: readonly HistoryEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const job = this.chain.then(async () => {
      const state = structuredClone(await this.load());
      const list = [...(state.projects[projectId] ?? []), ...entries.map((e) => ({ ...e }))];
      state.projects[projectId] = list.slice(-MAX_HISTORY_ENTRIES);
      await this.write(state);
      this.state = state;
    });
    this.chain = job.catch(() => undefined);
    await job;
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("settings-history.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { projects: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("settings-history.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { projects: {} };
    }
  }

  private async write(state: State): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmp, this.file);
  }
}
