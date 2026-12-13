import { randomBytes } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import type { Id, Logger } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import { RUN_ID } from "./run-files.js";
import { ZipError, readZip } from "./skill-zip.js";

/** Standardgrenze der Artefakte je Lauf (`QUINE_ARTIFACT_MAX_BYTES`): 50 MiB (entpackt). */
export const ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;
/** Höchstzahl der Dateien je Lauf */
export const ARTIFACT_MAX_FILES = 2000;
const MAX_PATH_LENGTH = 500;
const MAX_SEGMENT_LENGTH = 200;
const DIR_NAME = "artifacts";
/** Ordner der Vorschau-Bilder im Satz (Vorschau je PR): nur PNG und `manifest.json` */
export const PREVIEW_DIR = "preview";
export const PREVIEW_MANIFEST = `${PREVIEW_DIR}/manifest.json`;
export const PREVIEW_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PREVIEW_MAX_MANIFEST_BYTES = 256 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Ist `data` ein PNG (Signatur und mindestens ein Byte danach)? */
export const isPng = (data: Uint8Array): boolean => data.length > 8 && Buffer.from(data.buffer, data.byteOffset, 8).equals(PNG_SIGNATURE);

/**
 * Prüft eine Datei unter `preview/`: nur `preview/manifest.json` (gültiges JSON, höchstens 256 KiB) und `preview/(after|before)/<name>.png`
 * (PNG-Signatur, höchstens 8 MiB). Liefert die Meldung oder `null`; Pfade außerhalb von `preview/` gehen diese Prüfung nichts an.
 */
export function validatePreviewFile(path: string, data: Uint8Array): string | null {
  if (!path.startsWith(`${PREVIEW_DIR}/`)) return null;
  if (path === PREVIEW_MANIFEST) {
    if (data.length > PREVIEW_MAX_MANIFEST_BYTES) return "Das Manifest der Vorschau ist zu groß";
    try {
      const parsed: unknown = JSON.parse(Buffer.from(data).toString("utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("kein Objekt");
    } catch {
      return "Das Manifest der Vorschau ist kein gültiges JSON-Objekt";
    }
    return null;
  }
  if (!/^preview\/(after|before)\/[A-Za-z0-9._-]{1,120}\.png$/.test(path)) return "Unter preview/ sind nur preview/manifest.json und PNG-Bilder in after/ und before/ erlaubt";
  if (data.length > PREVIEW_MAX_IMAGE_BYTES) return "Ein Vorschau-Bild ist größer als 8 MiB";
  if (!isPng(data)) return "Ein Vorschau-Bild ist kein PNG";
  return null;
}

export interface ArtifactFile {
  path: string;
  bytes: number;
}

export interface ArtifactListing {
  files: ArtifactFile[];
  totalBytes: number;
  /** Zeitpunkt der letzten Änderung des Ordners (ISO) */
  createdAt: string;
}

const invalidPath = (message: string): ApiError => new ApiError(400, "invalid_artifact_path", message);

/**
 * Prüft den relativen Pfad einer Artefakt-Datei (immer `/`-getrennt). Lehnt ab, normalisiert nicht: leer, absolut, Laufwerk,
 * Backslash, Doppelpunkt, Steuerzeichen, leere/`.`/`..`-Segmente, `.git`/`.quine`, zu lang. Liefert die Meldung oder `null`.
 */
export function validateArtifactPath(path: string): string | null {
  if (path.length === 0) return "Der Pfad darf nicht leer sein";
  if (path.length > MAX_PATH_LENGTH) return `Der Pfad darf höchstens ${MAX_PATH_LENGTH} Zeichen lang sein`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return "Der Pfad darf keine Steuerzeichen enthalten";
  if (path.includes("\\")) return "Der Pfad darf nur / als Trenner verwenden";
  if (path.includes(":")) return "Der Pfad darf keinen Doppelpunkt enthalten";
  if (path.startsWith("/")) return "Der Pfad muss relativ sein";
  for (const segment of path.split("/")) {
    if (segment === "") return "Der Pfad darf keine leeren Segmente enthalten";
    if (segment === "." || segment === "..") return "Der Pfad darf kein . oder .. enthalten";
    if (segment.length > MAX_SEGMENT_LENGTH) return `Ein Segment darf höchstens ${MAX_SEGMENT_LENGTH} Zeichen lang sein`;
    if (segment !== segment.trim()) return "Ein Segment darf nicht mit Leerzeichen beginnen oder enden";
    if (segment === ".git" || segment === ".quine") return `Der Pfad darf kein Segment ${segment} enthalten`;
  }
  return null;
}

/**
 * Artefakte eines Laufs: `<dataDir>/runs/<runId>/artifacts/<relativer Pfad>`. Nur der Server schreibt. Der Upload kommt als ein
 * ZIP; jeder Eintrag wird hier unabhängig vom Worker geprüft (Pfad, Art, Größe, Summe). Ein neuer Upload ersetzt den ganzen
 * Satz (Wiederholung des Jobs). Lesen und Auflisten folgen nie einem Symlink.
 */
export class ArtifactStore {
  private readonly root: string;

  constructor(
    dataDir: string,
    private readonly log: Logger,
    readonly maxBytes: number = ARTIFACT_MAX_BYTES,
    private readonly maxFiles: number = ARTIFACT_MAX_FILES,
  ) {
    this.root = join(dataDir, "runs");
  }

  /** Höchstgröße des hochgeladenen ZIP (die Dateien sind höchstens `maxBytes` groß, dazu Köpfe und Verzeichnis) */
  get maxUploadBytes(): number {
    return this.maxBytes + this.maxFiles * 600 + 4096;
  }

  private runDir(runId: Id): string {
    if (!RUN_ID.test(runId)) throw new ApiError(400, "invalid_request", "Ungültige Lauf-ID");
    return join(this.root, runId);
  }

  private dir(runId: Id): string {
    return join(this.runDir(runId), DIR_NAME);
  }

  /** Entpackt und speichert den Satz (ersetzt einen vorhandenen). Wirft 400 `invalid_artifact_path` bzw. 413 `artifacts_too_large`. */
  async save(runId: Id, zip: Uint8Array): Promise<{ files: number; bytes: number }> {
    const runDir = this.runDir(runId);
    if (zip.byteLength === 0) throw new ApiError(400, "invalid_request", "Das ZIP ist leer");
    let entries;
    try {
      entries = readZip(Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength), { maxEntries: this.maxFiles * 2, maxTotalBytes: this.maxBytes });
    } catch (error) {
      if (error instanceof ZipError) {
        if (/Einträge|entpackte Größe/.test(error.message)) throw this.tooLarge();
        throw new ApiError(400, "invalid_request", error.message);
      }
      throw error;
    }
    const files: { path: string; data: Buffer }[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const entry of entries) {
      if (entry.path.endsWith("/")) {
        if (entry.path.length > 1 && validateArtifactPath(entry.path.slice(0, -1)) !== null) throw invalidPath(`Ungültiger Pfad im ZIP: ${JSON.stringify(entry.path.slice(0, 80))}`);
        continue; // Ordnereinträge tragen keine Daten
      }
      const reason = validateArtifactPath(entry.path);
      if (reason) throw invalidPath(`Ungültiger Pfad im ZIP (${JSON.stringify(entry.path.slice(0, 80))}): ${reason}`);
      if (entry.kind !== "file") throw invalidPath(`Der Eintrag ${JSON.stringify(entry.path.slice(0, 80))} ist keine reguläre Datei (Symlinks und Sonderdateien sind nicht erlaubt)`);
      const previewReason = validatePreviewFile(entry.path, entry.data);
      if (previewReason) throw new ApiError(400, "invalid_preview_file", `${previewReason} (${JSON.stringify(entry.path.slice(0, 80))})`);
      if (seen.has(entry.path)) throw invalidPath(`Der Pfad ${JSON.stringify(entry.path.slice(0, 80))} steht doppelt im ZIP`);
      seen.add(entry.path);
      total += entry.data.length;
      if (total > this.maxBytes || files.length + 1 > this.maxFiles) throw this.tooLarge();
      files.push({ path: entry.path, data: entry.data });
    }
    // Ein Pfad darf nicht zugleich Datei und Ordner sein (a und a/b)
    for (const f of files) {
      const parts = f.path.split("/");
      for (let i = 1; i < parts.length; i++) if (seen.has(parts.slice(0, i).join("/"))) throw invalidPath(`Der Pfad ${JSON.stringify(f.path.slice(0, 80))} liegt unter einer Datei`);
    }
    if (files.length === 0) {
      await this.delete(runId);
      return { files: 0, bytes: 0 };
    }

    const stamp = randomBytes(6).toString("hex");
    const fresh = join(runDir, `${DIR_NAME}.${stamp}.tmp`);
    const old = join(runDir, `${DIR_NAME}.${stamp}.old`);
    const target = join(runDir, DIR_NAME);
    await mkdir(runDir, { recursive: true });
    try {
      await mkdir(fresh, { mode: 0o700 });
      for (const f of files) {
        const file = resolve(fresh, ...f.path.split("/"));
        if (!file.startsWith(fresh + sep)) throw invalidPath("Der Pfad verlässt den Ordner"); // Gürtel und Hosenträger
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, f.data, { mode: 0o600, flag: "wx" });
      }
      const hadOld = await rename(target, old).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
        throw error;
      });
      await rename(fresh, target);
      if (hadOld) await rm(old, { recursive: true, force: true }).catch(() => undefined);
    } catch (error) {
      await rm(fresh, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    this.log.info("Artefakte gespeichert", { runId, files: files.length, bytes: total });
    return { files: files.length, bytes: total };
  }

  private tooLarge(): ApiError {
    return new ApiError(413, "artifacts_too_large", `Die Artefakte sind größer als ${this.maxBytes} Bytes oder haben mehr als ${this.maxFiles} Dateien (QUINE_ARTIFACT_MAX_BYTES)`);
  }

  /** Alle regulären Dateien (ohne Symlinks), sortiert nach Pfad; `null`, wenn es keinen Satz gibt oder die Lauf-ID ungültig ist. */
  async list(runId: Id): Promise<ArtifactListing | null> {
    if (!RUN_ID.test(runId)) return null;
    const base = this.dir(runId);
    const top = await lstat(base).catch(() => undefined);
    if (!top?.isDirectory()) return null;
    const files: ArtifactFile[] = [];
    let total = 0;
    const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
      if (depth > 40 || files.length >= this.maxFiles) return;
      let names: Dirent[];
      try {
        names = await readdir(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of names) {
        if (files.length >= this.maxFiles) return;
        const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await walk(join(abs, entry.name), childRel, depth + 1);
        else if (entry.isFile()) {
          const info = await lstat(join(abs, entry.name)).catch(() => undefined);
          if (!info?.isFile() || validateArtifactPath(childRel) !== null) continue;
          files.push({ path: childRel, bytes: info.size });
          total += info.size;
        }
      }
    };
    await walk(base, "", 0);
    if (files.length === 0) return null;
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { files, totalBytes: total, createdAt: top.mtime.toISOString() };
  }

  /**
   * Manifest der Vorschau mit der Liste der Bilder, oder `null`, wenn es keine Vorschau gibt. Das Manifest wird nur gelesen,
   * nicht ausgeführt; unlesbares JSON zählt als „keine Vorschau“.
   */
  async preview(runId: Id): Promise<{ manifest: unknown; files: ArtifactFile[] } | null> {
    const listing = await this.list(runId);
    if (!listing) return null;
    const files = listing.files.filter((f) => f.path.startsWith(`${PREVIEW_DIR}/`) && f.path !== PREVIEW_MANIFEST);
    if (!listing.files.some((f) => f.path === PREVIEW_MANIFEST)) return null;
    const opened = await this.read(runId, PREVIEW_MANIFEST);
    if (!opened || opened.bytes > PREVIEW_MAX_MANIFEST_BYTES) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) chunks.push(chunk as Buffer);
    try {
      return { manifest: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown, files };
    } catch {
      return null;
    }
  }

  /** Ein Vorschau-Bild als Bytes (nur `preview/…png`; Signatur wird beim Lesen nochmals geprüft); `null`, wenn es fehlt oder kein PNG ist. 400 bei ungültigem Pfad. */
  async previewImage(runId: Id, path: string): Promise<Buffer | null> {
    if (!/^preview\/(after|before)\/[A-Za-z0-9._-]{1,120}\.png$/.test(path)) throw invalidPath("Kein Pfad eines Vorschau-Bildes");
    const opened = await this.read(runId, path);
    if (!opened) return null;
    if (opened.bytes > PREVIEW_MAX_IMAGE_BYTES) {
      opened.stream.destroy();
      return null;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) chunks.push(chunk as Buffer);
    const data = Buffer.concat(chunks);
    return isPng(data) ? data : null;
  }

  /** Anzahl und Summe der Dateien oder `null` */
  async usage(runId: Id): Promise<{ files: number; bytes: number } | null> {
    const listing = await this.list(runId);
    return listing ? { files: listing.files.length, bytes: listing.totalBytes } : null;
  }

  /**
   * Öffnet eine Datei zum Lesen. Der Pfad wird segmentweise geprüft, der Zielpfad muss unter dem Ordner des Laufs liegen
   * (`realpath` des Elternordners), die Datei muss regulär und kein Symlink sein (`lstat`, beim Öffnen `O_NOFOLLOW`).
   * `null`, wenn es sie nicht gibt; 400 bei ungültigem Pfad.
   */
  async read(runId: Id, path: string): Promise<{ stream: Readable; bytes: number } | null> {
    const reason = validateArtifactPath(path);
    if (reason) throw invalidPath(reason);
    if (!RUN_ID.test(runId)) return null;
    const base = this.dir(runId);
    const file = resolve(base, ...path.split("/"));
    if (!file.startsWith(base + sep)) throw invalidPath("Der Pfad verlässt den Ordner");
    try {
      const realBase = await realpath(base);
      const realParent = await realpath(dirname(file));
      if (realParent !== realBase && !realParent.startsWith(realBase + sep)) return null;
      const info = await lstat(file);
      if (!info.isFile()) return null;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size !== info.size) {
        await handle.close();
        return null;
      }
      return { stream: handle.createReadStream(), bytes: opened.size };
    } catch {
      return null;
    }
  }

  /**
   * ZIP aller Dateien als Strom (STORE; je Datei zuerst die CRC-Summe, dann die Daten; es liegt nie mehr als ein Stück im
   * Speicher). `null`, wenn es keinen Satz gibt.
   */
  async zip(runId: Id): Promise<{ stream: Readable; entries: number } | null> {
    const listing = await this.list(runId);
    if (!listing) return null;
    const self = this;
    async function* generate(): AsyncGenerator<Buffer> {
      const central: Buffer[] = [];
      let offset = 0;
      for (const f of listing!.files) {
        const opened = await self.read(runId, f.path);
        if (!opened) continue; // inzwischen gelöscht oder ersetzt
        let crc = 0;
        let size = 0;
        for await (const chunk of opened.stream) {
          crc = crc32(chunk as Buffer, crc);
          size += (chunk as Buffer).length;
        }
        const again = await self.read(runId, f.path);
        if (!again) continue;
        if (again.bytes !== size) {
          again.stream.destroy();
          throw new Error("Eine Artefakt-Datei hat sich während des Packens geändert");
        }
        const name = Buffer.from(f.path, "utf8");
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6); // Namen in UTF-8
        local.writeUInt32LE(crc >>> 0, 14);
        local.writeUInt32LE(size, 18);
        local.writeUInt32LE(size, 22);
        local.writeUInt16LE(name.length, 26);
        yield local;
        yield name;
        let sent = 0;
        for await (const chunk of again.stream) {
          sent += (chunk as Buffer).length;
          yield chunk as Buffer;
        }
        if (sent !== size) throw new Error("Eine Artefakt-Datei hat sich während des Packens geändert");
        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0);
        cen.writeUInt16LE((3 << 8) | 20, 4);
        cen.writeUInt16LE(20, 6);
        cen.writeUInt16LE(0x0800, 8);
        cen.writeUInt32LE(crc >>> 0, 16);
        cen.writeUInt32LE(size, 20);
        cen.writeUInt32LE(size, 24);
        cen.writeUInt16LE(name.length, 28);
        cen.writeUInt32LE((0o100644 << 16) >>> 0, 38);
        cen.writeUInt32LE(offset, 42);
        central.push(cen, name);
        offset += 30 + name.length + size;
      }
      const cenBuf = Buffer.concat(central);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(central.length / 2, 8);
      end.writeUInt16LE(central.length / 2, 10);
      end.writeUInt32LE(cenBuf.length, 12);
      end.writeUInt32LE(offset, 16);
      yield cenBuf;
      yield end;
    }
    return { stream: Readable.from(generate(), { objectMode: false }), entries: listing.files.length };
  }

  /** Idempotent. Meldet, ob es einen Satz gab. Der Ordner des Laufs verschwindet mit, wenn er leer ist. */
  async delete(runId: Id): Promise<boolean> {
    if (!RUN_ID.test(runId)) return false;
    const target = this.dir(runId);
    const existed = (await lstat(target).catch(() => undefined)) !== undefined;
    await rm(target, { recursive: true, force: true });
    await rmdir(this.runDir(runId)).catch(() => undefined); // nicht leer oder fehlt: bleibt
    return existed;
  }
}

