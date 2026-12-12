import { inflateRawSync } from "node:zlib";

/**
 * Minimaler Zip-Leser für den Skill-Upload (Entscheidung 0036, Baustein D). Liest nur im Speicher, prüft die Größen **vor** dem
 * Entpacken (Zip-Bombe) und lehnt alles Ungewöhnliche ab (Verschlüsselung, Zip64, mehrere Platten). Pfade werden nicht bereinigt,
 * sondern unverändert geliefert; `validateSkillTree` lehnt unzulässige Pfade ab.
 */

export interface ZipEntry {
  path: string;
  kind: "file" | "symlink" | "other";
  /** Unix-Rechte (nur wenn der Ersteller Unix war), sonst 0 */
  mode: number;
  data: Buffer;
}

export class ZipError extends Error {}

export interface ZipLimits {
  /** Höchstzahl der Einträge (inklusive Ordner) */
  maxEntries: number;
  /** Höchstsumme der entpackten Größe */
  maxTotalBytes: number;
}

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;

export function readZip(buf: Buffer, limits: ZipLimits): ZipEntry[] {
  if (buf.length < 22) throw new ZipError("Die Datei ist kein Zip-Archiv");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("Die Datei ist kein Zip-Archiv");
  const disk = buf.readUInt16LE(eocd + 4);
  const count = buf.readUInt16LE(eocd + 10);
  const cenSize = buf.readUInt32LE(eocd + 12);
  const cenOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || buf.readUInt16LE(eocd + 8) !== count) throw new ZipError("Zip-Archive über mehrere Platten werden nicht unterstützt");
  if (count === 0xffff || cenSize === 0xffffffff || cenOffset === 0xffffffff) throw new ZipError("Zip64 wird nicht unterstützt");
  if (count > limits.maxEntries) throw new ZipError(`Das Archiv hat mehr als ${limits.maxEntries} Einträge`);
  if (cenOffset + cenSize > eocd) throw new ZipError("Das Zip-Verzeichnis ist beschädigt");

  type Raw = { name: string; flags: number; method: number; csize: number; usize: number; mode: number; local: number };
  const raws: Raw[] = [];
  let pos = cenOffset;
  let declared = 0;
  for (let n = 0; n < count; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== CEN) throw new ZipError("Das Zip-Verzeichnis ist beschädigt");
    const made = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const csize = buf.readUInt32LE(pos + 20);
    const usize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const external = buf.readUInt32LE(pos + 38);
    const local = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > buf.length) throw new ZipError("Das Zip-Verzeichnis ist beschädigt");
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff) throw new ZipError("Zip64 wird nicht unterstützt");
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const unix = made >> 8 === 3;
    raws.push({ name, flags, method, csize, usize, mode: unix ? external >>> 16 : 0, local });
    declared += usize;
    if (declared > limits.maxTotalBytes) throw new ZipError(`Die entpackte Größe übersteigt ${limits.maxTotalBytes} Bytes`);
    pos += 46 + nameLen + extraLen + commentLen;
  }

  const out: ZipEntry[] = [];
  for (const r of raws) {
    if (r.flags & 1) throw new ZipError("Verschlüsselte Zip-Archive werden nicht unterstützt");
    const type = r.mode & 0o170000;
    if (r.name.endsWith("/")) {
      if (r.usize !== 0) throw new ZipError("Ungültiger Ordnereintrag im Archiv");
      out.push({ path: r.name, kind: "other", mode: r.mode, data: Buffer.alloc(0) });
      continue;
    }
    if (r.local + 30 > buf.length || buf.readUInt32LE(r.local) !== LOC) throw new ZipError("Das Zip-Archiv ist beschädigt");
    const start = r.local + 30 + buf.readUInt16LE(r.local + 26) + buf.readUInt16LE(r.local + 28);
    if (start + r.csize > buf.length) throw new ZipError("Das Zip-Archiv ist beschädigt");
    const raw = buf.subarray(start, start + r.csize);
    let data: Buffer;
    if (r.method === 0) {
      if (r.csize !== r.usize) throw new ZipError("Das Zip-Archiv ist beschädigt");
      data = Buffer.from(raw);
    } else if (r.method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, r.usize) });
      } catch {
        throw new ZipError("Ein Eintrag des Archivs lässt sich nicht entpacken oder ist größer als angegeben");
      }
      if (data.length !== r.usize) throw new ZipError("Die Größe eines Eintrags weicht von der Angabe ab");
    } else throw new ZipError("Nicht unterstützte Komprimierung im Archiv");
    const kind = type === 0o120000 ? "symlink" : type === 0 || type === 0o100000 ? "file" : "other";
    out.push({ path: r.name, kind, mode: r.mode, data });
  }
  return out;
}

/** Schreibt ein Zip ohne Komprimierung (für Tests) */
export function writeZip(entries: { path: string; data: Buffer; mode?: number; symlink?: boolean; deflate?: boolean }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.path, "utf8");
    const crc = crc32(e.data);
    const stored = e.deflate ? deflateRaw(e.data) : e.data;
    const method = e.deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOC, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, stored);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(CEN, 0);
    cen.writeUInt16LE((3 << 8) | 20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(stored.length, 20);
    cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    const mode = e.path.endsWith("/") ? 0o040755 : (e.symlink ? 0o120000 : 0o100000) | (e.mode ?? 0o644);
    cen.writeUInt32LE((mode << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + stored.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cenBuf, end]);
}

import { deflateRawSync } from "node:zlib";
const deflateRaw = (b: Buffer): Buffer => deflateRawSync(b);

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const b of data) c = (TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
