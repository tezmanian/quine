import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, join } from "node:path";
import type { Id, Logger } from "@quine/plugin-sdk";

/**
 * Gemeinsame Hilfen für die Dateien je Lauf (Aufbewahrung, Obergrenze von `runs/`). Alles liegt unter `<dataDir>/runs`
 * (Verlauf `<id>.jsonl`, Ordner `<id>/` mit dem Patch) bzw. in kleinen Dateien daneben (`run-agent.json`). Lauf-IDs gelten nur
 * als gültig, wenn sie `SAFE_ID` entsprechen; kein Pfad verlässt je `runs/`. Eine weitere Dateiart (z. B. `run-usage.json`, #280)
 * trägt sich als `RunFileKind` ein und wird dann mit gelöscht.
 */

export const RUN_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** Eine Dateiart je Lauf, die beim Löschen mit entfernt wird. `remove` meldet, ob es etwas zu löschen gab. Wirft nie bei „fehlt“. */
export interface RunFileKind {
  name: "history" | "patch" | "agent" | "artifacts" | (string & {});
  remove(runId: Id): Promise<boolean>;
}

export type PruneReason = "retention" | "size";

export interface PrunedEntry {
  at: string;
  reason: PruneReason;
  /** Es gab einen Verlauf, der gelöscht wurde */
  history: boolean;
  /** Es gab einen Patch, der gelöscht wurde */
  patch: boolean;
  /** Es gab Artefakte, die gelöscht wurden (fehlt in alten Dateien = `false`) */
  artifacts?: boolean;
}

/** Marker „Verlauf gelöscht“: `<dataDir>/runs-pruned.json` (`{ [runId]: PrunedEntry }`), atomar geschrieben; kaputt = leer. */
export class PrunedStore {
  private state: Record<string, PrunedEntry> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger }) {
    this.file = join(deps.dataDir, "runs-pruned.json");
  }

  async load(): Promise<void> {
    this.state = await this.read();
  }

  /** Eintrag oder `undefined` (nie gelöscht, ungültige ID oder noch nicht geladen). */
  get(runId: Id): PrunedEntry | undefined {
    if (!RUN_ID.test(runId)) return undefined;
    const entry = this.state?.[runId];
    return entry ? { ...entry } : undefined;
  }

  async set(runId: Id, entry: PrunedEntry): Promise<void> {
    if (!RUN_ID.test(runId)) return;
    const run = this.chain.then(async () => {
      this.state ??= await this.read();
      const next = { ...this.state, [runId]: entry };
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
        await rename(tmp, this.file);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
      this.state = next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async read(): Promise<Record<string, PrunedEntry>> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("runs-pruned.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return {};
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("kein Objekt");
      return Object.fromEntries(Object.entries(parsed as Record<string, PrunedEntry>).filter(([id, e]) => RUN_ID.test(id) && typeof e?.at === "string"));
    } catch (error) {
      this.deps.log.warn("runs-pruned.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return {};
    }
  }
}

export interface RunFileUsage {
  runId: Id;
  bytes: number;
  /** Letzte Änderung der jüngsten Datei (ms) */
  mtimeMs: number;
}

/**
 * Dateien je Lauf in `<dataDir>/runs` mit Größe und Änderungszeit: `<id>.jsonl` und die Dateien direkt in `<id>/`. Geht nacheinander
 * und asynchron durch den Ordner (keine Rekursion), blockiert also den Event-Loop nicht. Namen, die keine gültige Lauf-ID ergeben, und
 * Verknüpfungen (Symlinks) werden ignoriert. Ein fehlender Ordner ergibt eine leere Liste.
 */
export async function scanRunFiles(dataDir: string): Promise<Map<Id, RunFileUsage>> {
  const root = join(dataDir, "runs");
  const result = new Map<Id, RunFileUsage>();
  let names: Dirent[];
  try {
    names = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }
  const add = (runId: string, bytes: number, mtimeMs: number): void => {
    const before = result.get(runId);
    result.set(runId, { runId, bytes: (before?.bytes ?? 0) + bytes, mtimeMs: Math.max(before?.mtimeMs ?? 0, mtimeMs) });
  };
  for (const entry of names) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      const m = /^(.+)\.jsonl$/.exec(entry.name);
      if (!m?.[1] || !RUN_ID.test(m[1])) continue;
      const info = await stat(join(root, entry.name)).catch(() => undefined);
      if (info) add(m[1], info.size, info.mtimeMs);
    } else if (entry.isDirectory() && RUN_ID.test(entry.name)) {
      const dir = join(root, entry.name);
      const inner = await readdir(dir, { withFileTypes: true }).catch(() => []);
      add(entry.name, 0, 0);
      for (const f of inner) {
        if (f.isDirectory() && f.name === "artifacts") {
          await addArtifacts(join(dir, f.name), (bytes, mtimeMs) => add(entry.name, bytes, mtimeMs));
          continue;
        }
        if (!f.isFile()) continue;
        const info = await stat(join(dir, f.name)).catch(() => undefined);
        if (info) add(entry.name, info.size, info.mtimeMs);
      }
    }
  }
  return result;
}

/** Größe des Ordners `artifacts/` (nur reguläre Dateien, keine Symlinks, nie über Ordner-Symlinks hinweg); Tiefe und Menge begrenzt. */
async function addArtifacts(root: string, add: (bytes: number, mtimeMs: number) => void): Promise<void> {
  let budget = 10_000;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 40) return;
    const names = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const f of names) {
      if (budget-- <= 0) return;
      if (f.isSymbolicLink()) continue;
      if (f.isDirectory()) await walk(join(dir, f.name), depth + 1);
      else if (f.isFile()) {
        const info = await lstat(join(dir, f.name)).catch(() => undefined);
        if (info?.isFile()) add(info.size, info.mtimeMs);
      }
    }
  };
  await walk(root, 0);
}

/** Gesamtgröße der Lauf-Dateien in Bytes. */
export function totalBytes(usage: Iterable<RunFileUsage>): number {
  let sum = 0;
  for (const u of usage) sum += u.bytes;
  return sum;
}

export interface DeleteResult {
  /** Es wurde mindestens eine Datei gelöscht */
  deleted: boolean;
  history: boolean;
  patch: boolean;
  artifacts: boolean;
}

/**
 * Löscht alle Dateien eines Laufs (jede Art einzeln; ein Fehler bei einer Art stoppt die anderen nicht, der erste wird danach
 * geworfen) und merkt „gelöscht“ in `pruned`. Ungültige IDs tun nichts.
 */
export async function deleteRunFiles(runId: Id, kinds: readonly RunFileKind[], pruned: Pick<PrunedStore, "set">, reason: PruneReason, now: () => Date): Promise<DeleteResult> {
  const result: DeleteResult = { deleted: false, history: false, patch: false, artifacts: false };
  if (!RUN_ID.test(runId)) return result;
  let failure: unknown;
  for (const kind of kinds) {
    try {
      if (await kind.remove(runId)) {
        result.deleted = true;
        if (kind.name === "history") result.history = true;
        if (kind.name === "patch") result.patch = true;
        if (kind.name === "artifacts") result.artifacts = true;
      }
    } catch (error) {
      failure ??= error;
    }
  }
  if (result.history || result.patch || result.artifacts) await pruned.set(runId, { at: now().toISOString(), reason, history: result.history, patch: result.patch, ...(result.artifacts ? { artifacts: true } : {}) });
  if (failure !== undefined) throw failure;
  return result;
}

/**
 * Wählt die ältesten Läufe aus `candidates` (nach `mtimeMs` aufsteigend), deren Löschen die Gesamtgröße unter `limitBytes` bringt.
 * Gibt die Reihenfolge zurück; reicht alles nicht, sind es alle Kandidaten.
 */
export function pickOldestUntilBelow(candidates: readonly RunFileUsage[], currentBytes: number, limitBytes: number): RunFileUsage[] {
  const picked: RunFileUsage[] = [];
  let size = currentBytes;
  for (const c of [...candidates].sort((a, b) => a.mtimeMs - b.mtimeMs || a.runId.localeCompare(b.runId))) {
    if (size <= limitBytes) break;
    if (c.bytes <= 0) continue;
    picked.push(c);
    size -= c.bytes;
  }
  return picked;
}
