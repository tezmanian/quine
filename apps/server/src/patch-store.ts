import { randomBytes } from "node:crypto";
import { createReadStream, type ReadStream } from "node:fs";
import { mkdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Id, Logger } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";

/** Standardgrenze für einen Patch (`QUINE_PATCH_MAX_BYTES`): 20 MiB. */
export const PATCH_MAX_BYTES = 20 * 1024 * 1024;

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export interface PatchInfo {
  bytes: number;
  /** Zeitpunkt der letzten Änderung der Datei (ISO) */
  createdAt: string;
}

/**
 * Patch eines gescheiterten Laufs: `<dataDir>/runs/<runId>/changes.patch` (Entscheidung 0019, Baustein A).
 * Nur der Server schreibt. Geschrieben wird über eine temporäre Datei im selben Ordner und `rename`, damit ein
 * gleichzeitiges Lesen nie eine halbe Datei sieht. Ein neuer Upload für denselben Lauf überschreibt (letzter Stand gilt).
 * Die Datei ist die einzige Quelle: Die Datenbank weiß nichts vom Patch.
 */
export class PatchStore {
  private readonly root: string;

  constructor(
    dataDir: string,
    private readonly log: Logger,
    readonly maxBytes: number = PATCH_MAX_BYTES,
  ) {
    this.root = join(dataDir, "runs");
  }

  private dir(runId: Id): string {
    if (!SAFE_ID.test(runId)) throw new ApiError(400, "invalid_request", "Ungültige Lauf-ID");
    return join(this.root, runId);
  }

  private file(runId: Id): string {
    return join(this.dir(runId), "changes.patch");
  }

  async save(runId: Id, data: Uint8Array): Promise<PatchInfo> {
    if (data.byteLength === 0) throw new ApiError(400, "invalid_request", "Der Patch ist leer");
    if (data.byteLength > this.maxBytes) throw new ApiError(413, "patch_too_large", `Der Patch ist größer als ${this.maxBytes} Bytes (QUINE_PATCH_MAX_BYTES)`);
    const dir = this.dir(runId);
    // Ein gleichzeitiges delete() kann den (leeren) Ordner zwischen mkdir und rename entfernen (rmdir);
    // dann den Ordner neu anlegen und erneut schreiben.
    for (let attempt = 0; ; attempt++) {
      const tmp = join(dir, `changes.patch.${randomBytes(6).toString("hex")}.tmp`);
      try {
        // auch mkdir kann an einem gleichzeitigen rmdir scheitern (ENOENT), daher im try
        await mkdir(dir, { recursive: true });
        await writeFile(tmp, data, { mode: 0o600 });
        await rename(tmp, join(dir, "changes.patch"));
        break;
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && attempt < 20) continue;
        throw error;
      }
    }
    this.log.info("Patch gespeichert", { runId, bytes: data.byteLength });
    return { bytes: data.byteLength, createdAt: new Date().toISOString() };
  }

  /** Import (Entscheidung 0024): speichert den Patch nur, wenn der Lauf noch keinen hat; `false`, wenn er schon einen hat. */
  async import(runId: Id, data: Uint8Array): Promise<boolean> {
    if ((await this.info(runId)) !== null) return false;
    await this.save(runId, data);
    return true;
  }

  /** `null`, wenn es keinen Patch gibt oder die Lauf-ID ungültig ist. */
  async info(runId: Id): Promise<PatchInfo | null> {
    if (!SAFE_ID.test(runId)) return null;
    try {
      const s = await stat(this.file(runId));
      if (!s.isFile()) return null;
      return { bytes: s.size, createdAt: s.mtime.toISOString() };
    } catch {
      return null;
    }
  }

  /** Stream der Datei (mit `maxBytes` nur der Anfang); vorher `info()` prüfen. */
  read(runId: Id, maxBytes?: number): ReadStream {
    return createReadStream(this.file(runId), maxBytes === undefined ? {} : { start: 0, end: Math.max(0, maxBytes - 1) });
  }

  /** Idempotent: Ein fehlender Patch ist kein Fehler. Der Ordner des Laufs verschwindet mit, wenn er leer ist. */
  async delete(runId: Id): Promise<void> {
    if (!SAFE_ID.test(runId)) return;
    await rm(this.file(runId), { force: true });
    await rmdir(this.dir(runId)).catch(() => undefined); // nicht leer oder fehlt: bleibt
  }
}
