import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTask } from "@quine/plugin-sdk";
import { SAFE_GIT_ARGS, type GitRunner } from "./push.js";
import { SKILL_NAME, type SkillRule } from "./settings.js";

/**
 * Skills aus dem Repo (Entscheidung 0029, Baustein B).
 *
 * Der Worker bestimmt die Skill-Namen im Standard-Branch (`.claude/skills/<name>/SKILL.md`, nie Arbeitsbaum oder PR-Branch),
 * schneidet sie mit der Einstellung der Rolle und gibt das Ergebnis als `AgentTask.skills` an das Agent-Plugin. Die Dateien
 * liest das Plugin selbst aus dem festen Stand des Standard-Branches (`SKILLS_REF`).
 */

/** Verzeichnis der Skills im Repo */
export const SKILLS_DIR = ".claude/skills";
/**
 * Referenz im Klon, die der Worker vor jedem Agent-Lauf auf den festgehaltenen Standard-Branch setzt. Das Agent-Plugin liest die
 * Skills nur von dort (`git archive`); der Agent kann `refs/remotes/origin/HEAD` im Klon ändern, die Referenz wird aber vor
 * jedem Lauf neu gesetzt. Gespiegelt im Plugin `agent-claude-code`.
 */
export const SKILLS_REF = "refs/quine/default-branch";
/**
 * Agent-Plugins (`AgentAdapter.id`), die `AgentTask.skills` umsetzen. Das SDK hat dafür keine Fähigkeit am Adapter; bei anderen
 * Plugins ignoriert der Adapter das Feld und der Worker warnt beim Start einmal.
 */
export const SKILLS_AGENT_IDS: readonly string[] = ["claude-code"];

/** Standard von `skills.paths` */
export const DEFAULT_SKILLS_PATHS: readonly string[] = [".claude/skills", ".agents/skills"];
/**
 * Ordner, aus denen das Agent-Plugin Skills bereitstellt (`AgentTask` hat kein Feld für Ordner, das SDK bleibt unverändert; siehe inbox/).
 * Skills, die nach dem Vorrang aus einem anderen Ordner stammen, werden gemeldet, aber nicht übergeben.
 */
export const PLUGIN_SKILLS_DIRS: readonly string[] = [SKILLS_DIR];

/** Mehr Skills im Standard-Branch werden nicht berücksichtigt */
export const MAX_SKILLS = 100;

/**
 * Skill-Namen aus der Ausgabe von `git ls-tree -r -z <ref> -- .claude/skills`: Ordner mit einer `SKILL.md` direkt darin,
 * gültiger Name, kein Symlink. Sortiert, ohne Duplikate.
 */
export function skillNamesFromLsTree(output: string, dir: string = SKILLS_DIR): string[] {
  const names = new Set<string>();
  for (const entry of output.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type] = entry.slice(0, tab).split(" ");
    if (type !== "blob" || mode === "120000") continue;
    const path = entry.slice(tab + 1);
    const prefix = `${dir}/`;
    const m = path.startsWith(prefix) ? /^([^/]+)\/SKILL\.md$/.exec(path.slice(prefix.length)) : null;
    if (m?.[1] !== undefined && SKILL_NAME.test(m[1])) names.add(m[1]);
  }
  return [...names].sort().slice(0, MAX_SKILLS);
}

export interface ResolvedSkills {
  /** Für `AgentTask.skills` */
  task: NonNullable<AgentTask["skills"]>;
  /** Zeilen für das Live-Log (ohne Präfix) */
  notes: string[];
}

/** Schnittmenge aus der Einstellung der Rolle und den vorhandenen Skills; Fehlendes wird gemeldet, nicht abgebrochen. */
export function resolveSkills(role: string, rule: SkillRule, available: string[]): ResolvedSkills {
  const key = `skills.${role}`;
  const none = (note: string): ResolvedSkills => ({ task: { mode: "none" }, notes: [note] });
  if (rule.invalid) return none(`${key} ist nicht lesbar; es gilt none`);
  if (rule.mode === "none") return none(`keine (${key} = none)`);
  if (rule.mode === "all") {
    if (available.length === 0) return none(`im Standard-Branch gibt es keine Skills (${SKILLS_DIR}/<name>/SKILL.md)`);
    return { task: { mode: "all" }, notes: [`${available.join(", ")} (${key} = all)`] };
  }
  const names = rule.names.filter((n) => available.includes(n));
  const missing = rule.names.filter((n) => !available.includes(n));
  const notes: string[] = [];
  if (missing.length > 0) notes.push(`${missing.join(", ")} (${key}) fehlen im Standard-Branch und werden übergangen`);
  if (names.length === 0) return { task: { mode: "none" }, notes: [...notes, `keine der gewünschten Skills ist vorhanden; es gilt none`] };
  return { task: { mode: "list", names }, notes: [`${names.join(", ")} (${key})`, ...notes] };
}

export interface SkillSources {
  /** Name → Ordner, aus dem der Skill gilt (erster Ordner der Liste gewinnt) */
  sources: Record<string, string>;
  /** Namen, die das Plugin bereitstellen kann (Quelle in `PLUGIN_SKILLS_DIRS`), sortiert */
  available: string[];
  /** Zeilen für das Live-Log */
  notes: string[];
}

/**
 * Skills aus mehreren Ordnern (`skills.paths`): `trees` hat je Ordner die Ausgabe von `git ls-tree -r -z <ref> -- <ordner>`.
 * Bei gleichem Namen gewinnt der erste Ordner der Liste (Hinweis im Live-Log). Skills, deren Ordner das Plugin nicht bereitstellt,
 * stehen in `sources`, aber nicht in `available` (Hinweis).
 */
export function skillSources(paths: readonly string[], trees: Record<string, string>): SkillSources {
  const sources: Record<string, string> = {};
  const notes: string[] = [];
  for (const dir of paths) {
    for (const name of skillNamesFromLsTree(trees[dir] ?? "", dir)) {
      const winner = sources[name];
      if (winner === undefined) sources[name] = dir;
      else notes.push(`${name} gibt es in ${winner} und ${dir}; es gilt ${winner}`);
    }
  }
  const all = Object.keys(sources).sort().slice(0, MAX_SKILLS);
  const unsupported = all.filter((n) => !PLUGIN_SKILLS_DIRS.includes(sources[n] as string));
  if (unsupported.length > 0) notes.push(`${unsupported.join(", ")}: Das Agent-Plugin stellt Skills nur aus ${PLUGIN_SKILLS_DIRS.join(", ")} bereit; sie werden übergangen`);
  return { sources, available: all.filter((n) => !unsupported.includes(n)), notes };
}

// ---------------------------------------------------------------------------
// Skill-Sammlung (Entscheidung 0036, Baustein D)
// ---------------------------------------------------------------------------

/**
 * Referenz im Klon mit den Skills der Sammlung (Baum `<name>/…`). Der Worker setzt sie vor jedem Agent-Lauf neu aus den vom Server
 * geladenen, geprüften Dateien; das Agent-Plugin liest sie wie `SKILLS_REF` per `git archive` und nie aus dem Arbeitsbaum.
 * Gespiegelt im Plugin `agent-claude-code`.
 */
export const COLLECTION_REF = "refs/quine/skills-collection";
export const COLLECTION_MAX_FILES = 200;
export const COLLECTION_MAX_BYTES = 5 * 1024 * 1024;

/** Skill der Sammlung, den der Claim nennt (Stand und Hash des Servers; `forced`: mit `quine:` erzwungen) */
export interface CollectionRef {
  name: string;
  stand: string;
  hash: string;
  forced?: boolean;
}
export interface SkillDownload {
  name: string;
  stand: string;
  hash: string;
  files: { path: string; sha256: string; exec: boolean; data: string }[];
}
export interface VerifiedSkill {
  name: string;
  stand: string;
  files: { path: string; data: Buffer; exec: boolean }[];
}

export interface SourcePlan {
  /** Namen, die aus dem Repo kommen (für `resolveSkills`) */
  repo: string[];
  /** Skills, die aus der Sammlung geladen werden */
  quine: CollectionRef[];
  notes: string[];
}

/**
 * Quelle je gewünschtem Skill: `repo:` und `quine:` erzwingen, ohne Präfix gewinnt das Repo vor der Sammlung (mit Zeile im Live-Log).
 * Derselbe Name kommt nur einmal vor (der erste Eintrag gilt), damit Repo und Sammlung nie unter demselben Namen ankommen.
 */
export function planSources(refs: readonly { name: string; source?: "quine" | "repo" }[], repoAvailable: readonly string[], collection: readonly CollectionRef[]): SourcePlan {
  const plan: SourcePlan = { repo: [], quine: [], notes: [] };
  const seen = new Set<string>();
  for (const r of refs) {
    if (seen.has(r.name)) {
      plan.notes.push(`Skill ${r.name}: mehrfach genannt; es gilt der erste Eintrag`);
      continue;
    }
    seen.add(r.name);
    const col = collection.find((c) => c.name === r.name);
    const inRepo = repoAvailable.includes(r.name);
    if (r.source === "repo") plan.repo.push(r.name);
    else if (r.source === "quine") {
      if (col) plan.quine.push(col);
      else plan.notes.push(`Skill ${r.name}: quine:${r.name} gibt es in der Sammlung nicht und wird übergangen`);
    } else if (inRepo) {
      plan.repo.push(r.name);
      if (col) plan.notes.push(`Skill ${r.name}: Repo hat Vorrang vor Sammlung`);
    } else if (col) plan.quine.push(col);
    else plan.repo.push(r.name);
  }
  return plan;
}

const SAFE_SEGMENT = /^[^\0-\x1f\x7f/\\:]{1,100}$/;
/** Pfad im Skill: relativ, ohne `..`, `.`, `.git`, Doppelpunkt, Rückwärtsschrägstrich, Steuerzeichen */
export function safeSkillPath(path: string): boolean {
  if (path.length === 0 || path.length > 200 || path.startsWith("/")) return false;
  return path.split("/").every((s) => s !== "." && s !== ".." && s !== ".git" && SAFE_SEGMENT.test(s));
}

/** Gleiche Formel wie der Server: SHA-256 über die sortierten Zeilen `pfad\0x|-\0sha256\n` */
export function collectionTreeHash(files: readonly { path: string; sha256: string; exec: boolean }[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${f.path}\0${f.exec ? "x" : "-"}\0${f.sha256}\n`);
  return h.digest("hex");
}

/** Prüft einen Download gegen Name, Stand und Hash des Claims, Grenzen und Hash jeder Datei; wirft bei jeder Abweichung (fail closed) */
export function verifyDownload(d: SkillDownload, expected: CollectionRef): VerifiedSkill {
  if (d.name !== expected.name || d.stand !== expected.stand) throw new Error("Name oder Stand der Antwort passen nicht zur Anfrage");
  if (!Array.isArray(d.files) || d.files.length === 0 || d.files.length > COLLECTION_MAX_FILES) throw new Error(`Zahl der Dateien ungültig (höchstens ${COLLECTION_MAX_FILES})`);
  const files: VerifiedSkill["files"] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const f of d.files) {
    if (typeof f.path !== "string" || !safeSkillPath(f.path)) throw new Error("ungültiger Dateipfad");
    if (seen.has(f.path.toLowerCase())) throw new Error("Pfad doppelt");
    seen.add(f.path.toLowerCase());
    const data = Buffer.from(String(f.data), "base64");
    bytes += data.length;
    if (bytes > COLLECTION_MAX_BYTES) throw new Error(`größer als ${COLLECTION_MAX_BYTES} Bytes`);
    if (createHash("sha256").update(data).digest("hex") !== f.sha256) throw new Error("Hash einer Datei weicht ab");
    files.push({ path: f.path, data, exec: f.exec === true });
  }
  if (!files.some((f) => f.path === "SKILL.md")) throw new Error("SKILL.md fehlt");
  const hash = collectionTreeHash(files.map((f) => ({ path: f.path, sha256: createHash("sha256").update(f.data).digest("hex"), exec: f.exec })));
  if (hash !== expected.hash || d.hash !== expected.hash) throw new Error("Gesamt-Hash weicht vom Claim ab");
  return { name: d.name, stand: d.stand, files };
}

/**
 * Legt die Skills als Commit unter `COLLECTION_REF` im Klon ab (Baum `<name>/…`): Blobs mit `git hash-object -w`, Baum über einen
 * temporären Index (`update-index --cacheinfo`, `write-tree`), dann `commit-tree` und `update-ref`. Ohne Skills wird die Referenz entfernt.
 */
export async function writeCollectionRef(git: GitRunner, dir: string, skills: readonly VerifiedSkill[], env: Record<string, string>): Promise<void> {
  const base = (args: string[], extra: Record<string, string> = {}) => git([...SAFE_GIT_ARGS, ...args], { cwd: dir, env: { ...env, ...extra }, timeoutMs: 60_000 });
  const must = async (r: ReturnType<GitRunner>, what: string): Promise<string> => {
    const res = await r;
    if (res.code !== 0) throw new Error(`${what} fehlgeschlagen`);
    return res.stdout.trim();
  };
  if (skills.length === 0) {
    await base(["update-ref", "-d", COLLECTION_REF]);
    return;
  }
  const tmp = await mkdtemp(join(tmpdir(), "quine-skills-"));
  try {
    const index = join(tmp, "index");
    let n = 0;
    for (const s of skills) {
      for (const f of s.files) {
        const file = join(tmp, `blob-${n++}`);
        await writeFile(file, f.data);
        const sha = await must(base(["hash-object", "-w", "--no-filters", "--", file]), "git hash-object");
        await must(base(["update-index", "--add", "--cacheinfo", `${f.exec ? "100755" : "100644"},${sha},${s.name}/${f.path}`], { GIT_INDEX_FILE: index }), "git update-index");
      }
    }
    const tree = await must(base(["write-tree"], { GIT_INDEX_FILE: index }), "git write-tree");
    const commit = await must(base(["-c", "user.name=quine", "-c", "user.email=quine@localhost", "commit-tree", tree, "-m", "quine skills collection"]), "git commit-tree");
    await must(base(["update-ref", COLLECTION_REF, commit]), "git update-ref");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Mehrere Repos (Entscheidung 0039, Baustein A)
// ---------------------------------------------------------------------------

/** Ordner der Agent-Definitionen im Repo */
export const AGENTS_DIR = ".claude/agents";

/** Namen und Quelle je Repo; das Haupt-Repo steht zuerst */
export interface RepoNames {
  repo: string;
  names: readonly string[];
}

/**
 * Führt die Namen (Skills oder Agents) aller Repos zusammen: Bei gleichem Namen gewinnt das erste Repo der Liste (das Haupt-Repo);
 * das Verdecken steht als Hinweis im Live-Log. Ergebnis: Name → Repo, Namen sortiert.
 */
export function mergeRepoNames(kind: "Skill" | "Agent", perRepo: readonly RepoNames[]): { winners: Record<string, string>; names: string[]; notes: string[] } {
  const winners: Record<string, string> = {};
  const notes: string[] = [];
  for (const { repo, names } of perRepo) {
    for (const name of names) {
      const winner = winners[name];
      if (winner === undefined) winners[name] = repo;
      else if (winner !== repo) notes.push(`${kind} ${name} gibt es in ${winner} und ${repo}; es gilt ${winner}`);
    }
  }
  return { winners, names: Object.keys(winners).sort(), notes };
}

/** Namen der Agent-Definitionen (`<dir>/<name>.md`, kein Symlink) aus `git ls-tree -r -z`; sortiert, ohne Duplikate */
export function agentNamesFromLsTree(output: string, dir: string = AGENTS_DIR): string[] {
  const names = new Set<string>();
  for (const entry of output.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type] = entry.slice(0, tab).split(" ");
    if (type !== "blob" || mode === "120000") continue;
    const path = entry.slice(tab + 1);
    const m = path.startsWith(`${dir}/`) ? /^([^/]+)\.md$/.exec(path.slice(dir.length + 1)) : null;
    if (m?.[1] !== undefined && SKILL_NAME.test(m[1])) names.add(m[1]);
  }
  return [...names].sort().slice(0, MAX_SKILLS);
}

/** Dateien eines Skills (`<dir>/<name>/…`, keine Symlinks) aus `git ls-tree -r -z`: Pfad relativ zum Skill-Ordner, Blob-ID, ausführbar */
export function skillFilesFromLsTree(output: string, dir: string, name: string): { path: string; blob: string; exec: boolean }[] {
  const files: { path: string; blob: string; exec: boolean }[] = [];
  const prefix = `${dir}/${name}/`;
  for (const entry of output.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, blob] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (type !== "blob" || mode === "120000" || blob === undefined || !path.startsWith(prefix)) continue;
    files.push({ path: path.slice(prefix.length), blob, exec: mode === "100755" });
  }
  return files;
}
