import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import { SKILL_NAME } from "./settings.js";
import { fileHash, isExec, pathProblem, standOf, treeHash, validateSkillTree, type SkillFile } from "./skill-validate.js";

/**
 * Skill-Sammlung (Entscheidung 0036, Baustein D): globale Skills, die Admins in Quine ablegen. Speicher:
 * `<dataDir>/skills/<name>/<stand>/{manifest.json,tree/…}` und der Index `<dataDir>/skills/index.json`. Ein Stand ist der Kurz-Hash
 * (16 Hex, SHA-256) über die kanonische Dateiliste und ändert sich nie; frühere Stände bleiben, bis nichts sie mehr braucht.
 * Nur der Server schreibt, atomar (tmp + rename) und serialisiert.
 */

export const STAND = /^[0-9a-f]{16}$/;
/** Höchstzahl der Skills in der Sammlung */
export const MAX_COLLECTION_SKILLS = 200;
/** So viele frühere Stände je Skill bleiben mindestens erhalten */
export const KEEP_STANDS = 3;

const gitSchema = z.object({ url: z.string(), commit: z.string(), ref: z.string().optional(), subdir: z.string().optional() }).strict();
const standSchema = z.object({
  stand: z.string().regex(STAND),
  hash: z.string().length(64),
  addedAt: z.string(),
  addedBy: z.string(),
  source: z.enum(["upload", "git", "import"]),
  git: gitSchema.optional(),
  description: z.string(),
  scripts: z.boolean(),
  files: z.number().int(),
  bytes: z.number().int(),
});
const entrySchema = z.object({ current: z.string().regex(STAND), stands: z.array(standSchema).min(1) });
const indexSchema = z.object({ version: z.literal(1), skills: z.record(entrySchema) });

export type StandInfo = z.infer<typeof standSchema>;
export type SkillEntry = z.infer<typeof entrySchema>;
type Index = z.infer<typeof indexSchema>;

export interface SkillSummary {
  name: string;
  description: string;
  source: StandInfo["source"];
  stand: string;
  git?: StandInfo["git"];
  scripts: boolean;
  files: number;
  bytes: number;
  addedBy: string;
  addedAt: string;
  stands: number;
}

export interface ManifestFile {
  path: string;
  sha256: string;
  size: number;
  exec: boolean;
}
export interface SkillManifest {
  name: string;
  stand: string;
  /** SHA-256 über die kanonische Dateiliste */
  hash: string;
  files: ManifestFile[];
}

export interface AddMeta {
  source: StandInfo["source"];
  git?: StandInfo["git"];
  by: string;
  /** Wenn gesetzt, muss der Skill-Name dazu passen (Update) */
  expectedName?: string;
}
export interface AddResult {
  name: string;
  stand: string;
  /** Falsch, wenn der Stand schon vorhanden war */
  created: boolean;
}

export interface SkillUsage {
  /** Namen von Agenten-Profilen (global/Projekt), die den Skill nennen, Form `<projekt|global>/<agent>` */
  profiles: (name: string) => Promise<string[]>;
  /** `<name>@<stand>`, die ein laufender Lauf braucht */
  activeStands: () => Promise<Set<string>>;
}

export class SkillStore {
  private index: Index | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly root: string;

  constructor(private readonly deps: { dataDir: string; log: Logger; now: () => Date; usage?: SkillUsage }) {
    this.root = join(deps.dataDir, "skills");
  }

  private file = (): string => join(this.root, "index.json");
  private standDir = (name: string, stand: string): string => {
    if (!SKILL_NAME.test(name) || !STAND.test(stand)) throw new ApiError(400, "invalid_skill", "Ungültiger Skill-Name oder Stand");
    return join(this.root, name, stand);
  };

  async load(): Promise<void> {
    this.index = await this.read();
  }

  private async read(): Promise<Index> {
    let text: string;
    try {
      text = await readFile(this.file(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("skills/index.json konnte nicht gelesen werden; es gilt: leer", { message: String(error).split("\n")[0] });
      return { version: 1, skills: {} };
    }
    try {
      return indexSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("skills/index.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, skills: {} };
    }
  }

  private async idx(): Promise<Index> {
    this.index ??= await this.read();
    return this.index;
  }

  /** Führt `fn` serialisiert aus; `fn` ändert eine Kopie, die danach atomar geschrieben wird (Rückgabe falsch = nichts schreiben) */
  private mutate<T>(fn: (index: Index) => Promise<{ write: boolean; result: T }> | { write: boolean; result: T }): Promise<T> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.idx());
      const { write, result } = await fn(next);
      if (write) {
        await mkdir(this.root, { recursive: true });
        const tmp = `${this.file()}.${randomBytes(4).toString("hex")}.tmp`;
        await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
        await rename(tmp, this.file());
        this.index = next;
      }
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async list(): Promise<SkillSummary[]> {
    const index = await this.idx();
    return Object.keys(index.skills).sort().map((n) => this.summary(n, index));
  }

  private summary(name: string, index: Index): SkillSummary {
    const e = index.skills[name] as SkillEntry;
    const cur = e.stands.find((s) => s.stand === e.current) ?? (e.stands[0] as StandInfo);
    return { name, description: cur.description, source: cur.source, stand: cur.stand, ...(cur.git ? { git: cur.git } : {}), scripts: cur.scripts, files: cur.files, bytes: cur.bytes, addedBy: cur.addedBy, addedAt: cur.addedAt, stands: e.stands.length };
  }

  async get(name: string): Promise<(SkillSummary & { current: string; stands: StandInfo[] }) | undefined> {
    const index = await this.idx();
    const e = index.skills[name];
    if (!e) return undefined;
    return { ...this.summary(name, index), current: e.current, stands: e.stands as never } as never;
  }

  /** Aktueller Stand je Name (live, für den Abgleich der Agenten) */
  async currentStands(): Promise<Record<string, string>> {
    const index = await this.idx();
    return Object.fromEntries(Object.entries(index.skills).map(([n, e]) => [n, e.current]));
  }

  /** Aktueller Stand mit Hash (synchron, aus dem Index im Speicher) */
  ref(name: string): { name: string; stand: string; hash: string } | undefined {
    const e = this.index?.skills[name];
    const cur = e?.stands.find((s) => s.stand === e.current);
    return e && cur ? { name, stand: cur.stand, hash: cur.hash } : undefined;
  }

  has(name: string, stand?: string): boolean {
    const e = this.index?.skills[name];
    return e !== undefined && (stand === undefined || e.stands.some((s) => s.stand === stand));
  }

  /** Prüft, speichert (falls neu) und setzt den Stand als aktuell */
  async add(files: SkillFile[], meta: AddMeta): Promise<AddResult> {
    const check = validateSkillTree(files, meta.expectedName === undefined ? {} : { expectedName: meta.expectedName });
    if (!check.ok || !check.info) throw new ApiError(422, "invalid_skill", `Der Skill ist ungültig: ${check.errors.join("; ")}`);
    const info = check.info;
    const stand = standOf(files);
    return this.mutate(async (index) => {
      const existing = index.skills[info.name];
      if (!existing && Object.keys(index.skills).length >= MAX_COLLECTION_SKILLS) throw new ApiError(422, "too_many_skills", `Die Sammlung hat höchstens ${MAX_COLLECTION_SKILLS} Skills`);
      const dir = this.standDir(info.name, stand);
      const known = existing?.stands.find((s) => s.stand === stand);
      if (!(await exists(dir))) await this.writeStand(info.name, stand, files);
      else if (!known) await this.verifyOnDisk(info.name, stand, files);
      const entry: StandInfo = {
        stand, hash: treeHash(files), addedAt: this.deps.now().toISOString(), addedBy: meta.by, source: meta.source, ...(meta.git ? { git: meta.git } : {}),
        description: info.description, scripts: info.scripts, files: info.files, bytes: info.bytes,
      };
      if (!existing) index.skills[info.name] = { current: stand, stands: [entry] };
      else {
        if (known) {
          // gleicher Inhalt: nur die Herkunft (z. B. Commit) nachführen, Zeitpunkt des ersten Hinzufügens bleibt
          Object.assign(known, { source: entry.source, ...(entry.git ? { git: entry.git } : {}) });
        } else existing.stands.push(entry);
        existing.current = stand;
      }
      return { write: true, result: { name: info.name, stand, created: !known } };
    });
  }

  private async verifyOnDisk(name: string, stand: string, files: SkillFile[]): Promise<void> {
    // Verzeichnis ohne Indexeintrag (Rest eines Absturzes): Inhalt muss stimmen, sonst neu schreiben
    try {
      await this.readTree(name, stand);
    } catch {
      await rm(this.standDir(name, stand), { recursive: true, force: true });
      await this.writeStand(name, stand, files);
    }
  }

  private async writeStand(name: string, stand: string, files: SkillFile[]): Promise<void> {
    const dir = this.standDir(name, stand);
    const tmp = join(this.root, `.tmp-${randomBytes(6).toString("hex")}`);
    try {
      for (const f of files) {
        if (pathProblem(f.path) !== null) throw new ApiError(422, "invalid_skill", "Ungültiger Pfad");
        const target = join(tmp, "tree", f.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, f.data, { mode: isExec(f) ? 0o755 : 0o644 });
        await chmod(target, isExec(f) ? 0o755 : 0o644);
      }
      await mkdir(join(tmp, "tree"), { recursive: true });
      await writeFile(join(tmp, "manifest.json"), `${JSON.stringify(manifestOf(name, stand, files))}\n`, "utf8");
      await mkdir(dirname(dir), { recursive: true });
      await rename(tmp, dir);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** Liest einen Stand von der Platte und prüft Hashes gegen Manifest und Stand; wirft bei Abweichung */
  async readTree(name: string, stand: string): Promise<SkillFile[]> {
    const dir = this.standDir(name, stand);
    const manifest = manifestSchema.parse(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
    const files: SkillFile[] = [];
    for (const m of manifest.files) {
      if (pathProblem(m.path) !== null) throw new Error("Ungültiger Pfad im Manifest");
      const data = await readFile(join(dir, "tree", m.path));
      if (fileHash(data) !== m.sha256) throw new Error("Hash einer Datei weicht vom Manifest ab");
      files.push({ path: m.path, data, mode: m.exec ? 0o755 : 0o644, kind: "file" });
    }
    if (standOf(files) !== stand) throw new Error("Der Stand passt nicht zum Inhalt");
    return files;
  }

  async manifest(name: string, stand: string): Promise<SkillManifest | undefined> {
    if (!this.has(name, stand)) return undefined;
    const files = await this.readTree(name, stand);
    return manifestOf(name, stand, files);
  }

  async remove(name: string): Promise<void> {
    const usedBy = (await this.deps.usage?.profiles(name)) ?? [];
    if (usedBy.length > 0) throw new ApiError(409, "skill_in_use", `Der Skill wird noch von Agenten genannt: ${usedBy.slice(0, 5).join(", ")}`);
    const active = await this.activeOf(name);
    if (active.length > 0) throw new ApiError(409, "skill_in_use", "Ein laufender Lauf braucht diesen Skill noch");
    await this.mutate(async (index) => {
      if (!index.skills[name]) throw new ApiError(404, "not_found", "Skill nicht gefunden");
      delete index.skills[name];
      await rm(join(this.root, name), { recursive: true, force: true });
      return { write: true, result: undefined };
    });
  }

  async removeStand(name: string, stand: string): Promise<void> {
    const active = await this.activeOf(name);
    if (active.includes(stand)) throw new ApiError(409, "skill_in_use", "Ein laufender Lauf braucht diesen Stand noch");
    await this.mutate(async (index) => {
      const e = index.skills[name];
      if (!e || !e.stands.some((s) => s.stand === stand)) throw new ApiError(404, "not_found", "Stand nicht gefunden");
      if (e.current === stand) throw new ApiError(409, "skill_in_use", "Der aktuelle Stand lässt sich nicht löschen; den Skill löschen oder zuerst aktualisieren");
      e.stands = e.stands.filter((s) => s.stand !== stand);
      await rm(this.standDir(name, stand), { recursive: true, force: true });
      return { write: true, result: undefined };
    });
  }

  private async activeOf(name: string): Promise<string[]> {
    const set = (await this.deps.usage?.activeStands()) ?? new Set<string>();
    return [...set].filter((k) => k.startsWith(`${name}@`)).map((k) => k.slice(name.length + 1));
  }

  /** Löscht frühere Stände, die weder aktuell noch unter den letzten `KEEP_STANDS` noch von einem Lauf gebraucht sind */
  async prune(): Promise<number> {
    const active = (await this.deps.usage?.activeStands()) ?? new Set<string>();
    return this.mutate(async (index) => {
      let removed = 0;
      for (const [name, e] of Object.entries(index.skills)) {
        const sorted = [...e.stands].sort((a, b) => (a.addedAt < b.addedAt ? 1 : -1));
        const keep = new Set(sorted.slice(0, KEEP_STANDS).map((s) => s.stand));
        keep.add(e.current);
        const drop = e.stands.filter((s) => !keep.has(s.stand) && !active.has(`${name}@${s.stand}`));
        for (const s of drop) await rm(this.standDir(name, s.stand), { recursive: true, force: true });
        e.stands = e.stands.filter((s) => !drop.includes(s));
        removed += drop.length;
      }
      return { write: removed > 0, result: removed };
    });
  }
}

const manifestSchema = z.object({
  name: z.string(),
  stand: z.string(),
  hash: z.string(),
  files: z.array(z.object({ path: z.string(), sha256: z.string().length(64), size: z.number().int(), exec: z.boolean() })),
});

export function manifestOf(name: string, stand: string, files: readonly SkillFile[]): SkillManifest {
  return {
    name,
    stand,
    hash: treeHash(files),
    files: [...files].sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => ({ path: f.path, sha256: fileHash(f.data), size: f.data.length, exec: isExec(f) })),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Alle Skill-Ordner im Speicher (für Tests und Diagnose) */
export async function listDirs(dataDir: string): Promise<string[]> {
  try {
    return (await readdir(join(dataDir, "skills"))).filter((n) => !n.startsWith(".") && n !== "index.json").sort();
  } catch {
    return [];
  }
}
