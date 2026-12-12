import { createReadStream } from "node:fs";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import type { AgentEvent, Id, Logger } from "@quine/plugin-sdk";

/** Höchstgröße des Verlaufs je Lauf (Entscheidung 0013, Punkt 2). */
export const RUN_LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface HistoryEntry {
  /** Fortlaufende Nummer je Lauf, ab 1 (Entscheidung 0014, Punkt 7) */
  seq: number;
  /** Zeit beim Server */
  at: string;
  event: AgentEvent;
}

export interface RunHistoryResult {
  events: HistoryEntry[];
  /** Der Verlauf wurde bei der Größengrenze abgeschnitten */
  truncated: boolean;
  /** Der Verlauf wurde von der Aufbewahrung gelöscht (Marker in `runs-pruned.json`); sonst `false`, auch bei „nie vorhanden“ */
  deleted: boolean;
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
  /** Zuletzt vergebene `seq` je Lauf; nach einem Neustart aus der Datei gelesen */
  private readonly lastSeq = new Map<Id, number>();
  private readonly chains = new Map<Id, Promise<void>>();
  private madeDir = false;
  private seqLock: Promise<void> = Promise.resolve();
  private prunedLookup: (runId: Id) => { history: boolean } | undefined = () => undefined;

  constructor(
    dataDir: string,
    private readonly now: () => Date,
    private readonly log: Logger,
    private readonly maxBytes: number = RUN_LOG_MAX_BYTES,
  ) {
    this.dir = join(dataDir, "runs");
  }

  /** Wer „Verlauf gelöscht“ kennt (Marker der Aufbewahrung); ohne Aufruf gilt nichts als gelöscht. */
  setPrunedLookup(lookup: (runId: Id) => { history: boolean } | undefined): void {
    this.prunedLookup = lookup;
  }

  /**
   * Löscht den Verlauf eines Laufs (Aufbewahrung): wartet auf laufende Schreibvorgänge, leert die Zwischenspeicher und löscht die
   * Datei. `true`, wenn es eine Datei gab. Ungültige IDs tun nichts.
   */
  async deleteRun(runId: Id): Promise<boolean> {
    if (!SAFE_ID.test(runId)) return false;
    await this.flush(runId);
    const existed = (await stat(this.file(runId)).catch(() => undefined)) !== undefined;
    await rm(this.file(runId), { force: true });
    this.sizes.delete(runId);
    this.lastSeq.delete(runId);
    this.chains.delete(runId);
    return existed;
  }

  private file(runId: Id): string {
    return join(this.dir, `${runId}.jsonl`);
  }

  /**
   * Vergibt `count` fortlaufende Nummern für Ereignisse eines Laufs (die erste ist `seq`) und nimmt die Zeit. Die Nummern
   * setzen nach einem Neustart des Servers fort (aus der Datei), auch bei gekürztem Verlauf: gezählt wird, was angenommen wurde.
   */
  async reserve(runId: Id, count: number): Promise<{ seq: number; at: string }> {
    const at = this.now().toISOString();
    if (!SAFE_ID.test(runId)) return { seq: 1, at };
    if (!this.lastSeq.has(runId)) await this.flush(runId); // erst fertig schreiben, dann die Datei zählen
    return this.reserveNow(runId, count, at);
  }

  /** Reservierungen laufen nacheinander, damit zwei gleichzeitige nie dieselben Nummern bekommen. */
  private reserveNow(runId: Id, count: number, at: string): Promise<{ seq: number; at: string }> {
    const result = this.seqLock.then(async () => {
      const last = this.lastSeq.get(runId) ?? (await this.countStored(runId));
      this.lastSeq.set(runId, last + count);
      return { seq: last + 1, at };
    });
    this.seqLock = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Nummer der letzten Zeile in der Datei (Zeilen ohne `seq` aus alten Verläufen zählen der Reihe nach). */
  private async countStored(runId: Id): Promise<number> {
    const { events } = await this.readFile(runId);
    return events.at(-1)?.seq ?? 0;
  }

  /**
   * Hängt ein Ereignis an. Aufrufe je Lauf laufen nacheinander, die Reihenfolge bleibt erhalten. Wirft nie.
   * `meta` trägt `seq` und `at`, die der Server beim Annehmen vergeben hat; fehlen sie, werden sie hier vergeben.
   */
  append(runId: Id, event: AgentEvent, meta: { seq?: number | undefined; at?: string | undefined } = {}): void {
    if (!SAFE_ID.test(runId)) return;
    const previous = this.chains.get(runId) ?? Promise.resolve();
    const at = meta.at ?? this.now().toISOString(); // Zeit des Ereignisses, nicht die des Schreibens
    const next = previous
      .then(async () => {
        const seq = meta.seq ?? (await this.reserveNow(runId, 1, at)).seq; // im Takt der Kette: nicht flush() (Selbstwartezeit)
        await this.write(runId, event, at, seq);
      }).catch((error: unknown) => {
      this.log.warn("Verlauf konnte nicht geschrieben werden", { runId, message: error instanceof Error ? error.message.split("\n")[0] : String(error) });
    });
    this.chains.set(runId, next);
  }

  private async write(runId: Id, event: AgentEvent, at: string, seq: number): Promise<void> {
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
    const line = `${JSON.stringify({ at, seq, event })}\n`;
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
    if (!SAFE_ID.test(runId)) return { events: [], truncated: false, deleted: false };
    await this.flush(runId);
    const result = await this.readFile(runId);
    if (result.events.length === 0 && !result.truncated && this.prunedLookup(runId)?.history) return { ...result, deleted: true };
    return result;
  }

  /**
   * Die Zeilen der Verlaufsdatei eines Laufs, eine nach der anderen (Export, Entscheidung 0024): nie die ganze Datei im
   * Speicher. Leere Zeilen entfallen; ein Lauf ohne Datei ergibt nichts. Wartet vorher, bis alles Angenommene geschrieben ist.
   */
  async *readLines(runId: Id): AsyncGenerator<string> {
    if (!SAFE_ID.test(runId)) return;
    await this.flush(runId);
    const input = createReadStream(this.file(runId), { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) if (line !== "") yield line;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    } finally {
      lines.close();
      input.destroy();
    }
  }

  /**
   * Import (Entscheidung 0024): schreibt den Verlauf eines Laufs aus fertigen Zeilen, atomar (temporäre Datei, dann `rename`).
   * Hat der Lauf schon einen Verlauf, bleibt er unverändert (`false`). Die Zeilen sind geprüfte Objekte aus der Exportdatei.
   */
  async importLines(runId: Id, lines: readonly unknown[]): Promise<boolean> {
    if (!SAFE_ID.test(runId)) return false;
    await this.flush(runId);
    await mkdir(this.dir, { recursive: true });
    this.madeDir = true;
    if ((await stat(this.file(runId)).catch(() => undefined)) !== undefined) return false;
    const tmp = `${this.file(runId)}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, lines.map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });
      await rename(tmp, this.file(runId));
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
    return true;
  }

  private async readFile(runId: Id): Promise<RunHistoryResult> {
    let text: string;
    try {
      text = await readFile(this.file(runId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [], truncated: false, deleted: false };
      throw error;
    }
    const events: HistoryEntry[] = [];
    let truncated = false;
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const parsed = JSON.parse(line) as { at: string; seq?: number; event?: AgentEvent; truncated?: boolean };
        if (parsed.truncated === true) truncated = true;
        else if (parsed.event !== undefined) events.push({ at: parsed.at, seq: parsed.seq ?? events.length + 1, event: parsed.event });
      } catch {
        // halb geschriebene letzte Zeile (Absturz mitten im Schreiben): überspringen
      }
    }
    return { events, truncated, deleted: false };
  }
}
