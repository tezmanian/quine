import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentEvent, Id, Logger } from "@quine/plugin-sdk";

/** Höchstgröße des Verlaufs je Lauf (Entscheidung 0013, Punkt 2). */
export const RUN_LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface HistoryEntry {
  at: string;
  event: AgentEvent;
}

export interface RunHistoryResult {
  events: HistoryEntry[];
  /** Der Verlauf wurde bei der Größengrenze abgeschnitten */
  truncated: boolean;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * Verlauf der Lauf-Ereignisse: eine JSON-Zeile je Ereignis in `<dataDir>/runs/<runId>.jsonl`. Das ist Protokoll, keine
 * Domänendaten: Die Datenbank bleibt frei davon, die UI kann das Live-Log auch nach einem Neustart oder Neuladen der Seite
 * zeigen. Ab `maxBytes` je Lauf kommt eine Abschlusszeile `{ truncated: true }`, danach wird nichts mehr geschrieben.
 */
export class RunHistory {
  private readonly dir: string;
  private readonly sizes = new Map<Id, number>();
  private readonly chains = new Map<Id, Promise<void>>();
  private madeDir = false;

  constructor(
    dataDir: string,
    private readonly now: () => Date,
    private readonly log: Logger,
    private readonly maxBytes: number = RUN_LOG_MAX_BYTES,
  ) {
    this.dir = join(dataDir, "runs");
  }

  private file(runId: Id): string {
    return join(this.dir, `${runId}.jsonl`);
  }

  /** Hängt ein Ereignis an. Aufrufe je Lauf laufen nacheinander, die Reihenfolge bleibt erhalten. Wirft nie. */
  append(runId: Id, event: AgentEvent): void {
    if (!SAFE_ID.test(runId)) return;
    const previous = this.chains.get(runId) ?? Promise.resolve();
    const at = this.now().toISOString(); // Zeit des Ereignisses, nicht die des Schreibens
    const next = previous.then(() => this.write(runId, event, at)).catch((error: unknown) => {
      this.log.warn("Verlauf konnte nicht geschrieben werden", { runId, message: error instanceof Error ? error.message.split("\n")[0] : String(error) });
    });
    this.chains.set(runId, next);
  }

  private async write(runId: Id, event: AgentEvent, at: string): Promise<void> {
    if (!this.madeDir) {
      await mkdir(this.dir, { recursive: true });
      this.madeDir = true;
    }
    let size = this.sizes.get(runId);
    if (size === undefined) {
      size = await this.existingSize(runId); // nach einem Neustart weiterschreiben
      this.sizes.set(runId, size);
    }
    if (size >= this.maxBytes) return; // Abschlusszeile steht schon
    const line = `${JSON.stringify({ at, event })}\n`;
    const bytes = Buffer.byteLength(line);
    if (size + bytes > this.maxBytes) {
      const end = `${JSON.stringify({ at, truncated: true, message: "Verlauf gekürzt: Größengrenze je Lauf erreicht" })}\n`;
      await appendFile(this.file(runId), end);
      this.sizes.set(runId, this.maxBytes); // ab jetzt nichts mehr
      return;
    }
    await appendFile(this.file(runId), line);
    this.sizes.set(runId, size + bytes);
  }

  /** Größe der vorhandenen Datei; endet sie mit der Abschlusszeile, gilt sie als voll (nach einem Neustart wird nicht weitergeschrieben). */
  private async existingSize(runId: Id): Promise<number> {
    const info = await stat(this.file(runId)).catch(() => undefined);
    if (info === undefined || info.size === 0) return 0;
    const text = await readFile(this.file(runId), "utf8");
    const last = text.trimEnd().split(/\r?\n/).at(-1) ?? "";
    return last.includes('"truncated":true') ? this.maxBytes : info.size;
  }

  /** Wartet, bis alles Angenommene geschrieben ist (Lesen, Beenden, Tests). */
  async flush(runId?: Id): Promise<void> {
    if (runId !== undefined) await this.chains.get(runId);
    else await Promise.all([...this.chains.values()]);
  }

  /** Liest den Verlauf eines Laufs; ein Lauf ohne Ereignisse ergibt eine leere Liste. */
  async read(runId: Id): Promise<RunHistoryResult> {
    if (!SAFE_ID.test(runId)) return { events: [], truncated: false };
    await this.flush(runId);
    let text: string;
    try {
      text = await readFile(this.file(runId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [], truncated: false };
      throw error;
    }
    const events: HistoryEntry[] = [];
    let truncated = false;
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const parsed = JSON.parse(line) as { at: string; event?: AgentEvent; truncated?: boolean };
        if (parsed.truncated === true) truncated = true;
        else if (parsed.event !== undefined) events.push({ at: parsed.at, event: parsed.event });
      } catch {
        // halb geschriebene letzte Zeile (Absturz mitten im Schreiben): überspringen
      }
    }
    return { events, truncated };
  }
}
