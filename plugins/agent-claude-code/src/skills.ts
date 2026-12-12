import type { AgentTask, Workspace } from "@quine/plugin-sdk";
import { ArgumentError } from "./args.js";
import { SKILLS_PLUGIN_NAME } from "./tools.js";

/**
 * Skills aus dem Repo (Entscheidung 0029, Baustein B).
 *
 * Quelle ist nur der Standard-Branch: Der Worker setzt vor jedem Lauf `SKILLS_REF` im Klon auf dessen Commit (der Klon ist im
 * Container gemountet). Das Plugin liest `.claude/skills/<name>/…` von dort mit `git ls-tree` und `git archive` und legt die erlaubten
 * Skills als Claude-Code-Plugin `quine-skills` in das Konfigurationsverzeichnis des Laufs (tmpfs, wird nach dem Lauf gelöscht).
 * Die Skills im Arbeitsbaum (`.claude/skills/` des PR-Branches) werden nie geladen und mit `skillOverrides` ausgeblendet.
 */

/** Referenz im Klon (gesetzt vom Worker, `apps/worker/src/skills.ts`) mit dem Stand des Standard-Branches */
export const SKILLS_REF = "refs/quine/default-branch";
/**
 * Zweite Referenz im Klon (gesetzt vom Worker, `apps/worker/src/skills.ts`): Skills der Quine-Sammlung (Entscheidung 0036, Baustein D),
 * Baum `<name>/…`. Sie enthält nur Skills, die der Worker für diesen Lauf gewählt und geprüft hat; Repo und Sammlung kommen so nie
 * unter demselben Namen an (bei einem Namen in beiden Referenzen gilt die Sammlung, denn nur ein ausdrückliches `quine:` oder ein
 * fehlender Repo-Skill legt ihn dort ab). Das SDK hat dafür kein Feld; siehe inbox/2026-12-11-skills-d-offene-punkte.md.
 */
export const COLLECTION_REF = "refs/quine/skills-collection";
export const SKILLS_DIR = ".claude/skills";
/** Gültiger Skill-Name (Ordnername); gespiegelt aus dem Server */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const LIMITS = {
  /** Skills je Lauf */
  maxSkills: 100,
  /** Dateien je Skill und insgesamt */
  maxFilesPerSkill: 200,
  maxFiles: 1000,
  /** Größe einer Datei, eines Skills und aller Skills zusammen */
  maxFileBytes: 1024 * 1024,
  maxSkillBytes: 4 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
} as const;

/** Was `buildClaudeArgs` aus der Vorbereitung der Skills braucht */
export interface SkillArgs {
  /** Alle Skills und Befehle abschalten (`--disable-slash-commands`) */
  disable?: boolean;
  /** Plugin-Verzeichnis mit den erlaubten Skills */
  pluginDir?: string;
  /** Namen der Skills im Plugin (für `--allowedTools`) */
  names?: string[];
  /** JSON für `--settings` */
  settings?: string;
}

export interface PreparedSkills {
  args: SkillArgs | undefined;
  /** Hinweise für das Live-Log */
  notes: string[];
}

/**
 * Skills, die Claude Code 2.1.330 selbst mitbringt und die `disableBundledSkills` nicht abschaltet (Plugins `cc-plugin-*@builtin`,
 * mit der echten CLI geprüft). Sie gehören nicht zum Repo und werden ausgeblendet; die Regeln in `--allowedTools` sperren sie ohnehin.
 */
export const BUILTIN_SKILLS = ["doctor", "plugin-authoring"] as const;

const NONE: SkillArgs = { disable: true };

interface TreeEntry {
  mode: string;
  size: number;
  path: string;
}

/** Ausgabe von `git ls-tree -r -z -l`: nur normale Dateien (kein Symlink, kein Submodul, kein Ordner) */
export function parseLsTree(output: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const record of output.split("\0")) {
    const m = /^(\d{6}) (\w+) [0-9a-f]+ +(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!m) continue;
    const [, mode, type, size, path] = m;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    // eslint-disable-next-line no-control-regex
    if (path === undefined || /[\u0000-\u001f\u007f]/.test(path) || path.split("/").some((s) => s === "" || s === "." || s === "..")) continue;
    out.push({ mode: mode, size: Number(size), path });
  }
  return out;
}

export interface FoundSkill {
  name: string;
  files: string[];
}

/** Gültige Skills aus den Dateien: Ordner mit `SKILL.md` direkt darin, Grenzen eingehalten; Übersprungenes steht in `notes`. */
export function groupSkills(entries: TreeEntry[], notes: string[], prefix: string = `${SKILLS_DIR}/`): FoundSkill[] {
  const byName = new Map<string, TreeEntry[]>();
  for (const e of entries) {
    if (!e.path.startsWith(prefix)) continue;
    const [name, ...rest] = e.path.slice(prefix.length).split("/");
    if (name === undefined || rest.length === 0 || !SKILL_NAME.test(name)) continue;
    byName.set(name, [...(byName.get(name) ?? []), e]);
  }
  const found: FoundSkill[] = [];
  let files = 0;
  let bytes = 0;
  for (const [name, list] of [...byName].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const skip = (why: string): void => void notes.push(`Skill ${name} wird übersprungen: ${why}`);
    if (!list.some((e) => e.path === `${prefix}${name}/SKILL.md`)) continue;
    const size = list.reduce((n, e) => n + e.size, 0);
    if (list.length > LIMITS.maxFilesPerSkill) skip(`mehr als ${LIMITS.maxFilesPerSkill} Dateien`);
    else if (list.some((e) => e.size > LIMITS.maxFileBytes)) skip("eine Datei ist größer als 1 MiB");
    else if (size > LIMITS.maxSkillBytes) skip("größer als 4 MiB");
    else if (found.length >= LIMITS.maxSkills || files + list.length > LIMITS.maxFiles || bytes + size > LIMITS.maxTotalBytes) skip("Obergrenze für alle Skills erreicht");
    else {
      files += list.length;
      bytes += size;
      found.push({ name, files: list.map((e) => e.path) });
    }
  }
  return found;
}

/** Namen von Skills und Befehlen im Arbeitsbaum (PR-Branch); sie werden ausgeblendet. Nicht lesbar = keine. */
async function worktreeSkillNames(ws: Workspace): Promise<string[]> {
  const names = new Set<string>();
  for (const [dir, suffix] of [[`${ws.path}/.claude/skills`, ""], [`${ws.path}/.claude/commands`, ".md"]] as const) {
    const r = await ws.exec(["ls", "-1A", "--", dir], { timeoutMs: 30_000 }).catch(() => undefined);
    if (r?.code !== 0) continue;
    for (const line of r.stdout.split("\n")) {
      const name = suffix !== "" ? (line.endsWith(suffix) ? line.slice(0, -suffix.length) : "") : line;
      if (SKILL_NAME.test(name)) names.add(name);
    }
  }
  return [...names].sort();
}

const GIT = (ws: Workspace): string[] => ["git", "-c", `safe.directory=${ws.path}`, "-C", ws.path];

/**
 * Bereitet die Skills eines Laufs vor. `undefined` (Feld fehlt, älterer Worker): nichts ändern (wie bisher, `Skill` bleibt gesperrt).
 * `none`: alle Skills abschalten. `all`/`list`: erlaubte Skills aus `SKILLS_REF` als Plugin unter `<configDir>/skills-plugin`.
 * Alles, was schiefgeht (Referenz fehlt, Archiv nicht lesbar), ergibt `none` mit Hinweis (fail closed); nur ungültige Namen in `list`
 * sind ein Fehler (`ArgumentError`).
 */
export async function prepareSkills(ws: Workspace, configDir: string, wanted: AgentTask["skills"]): Promise<PreparedSkills> {
  if (wanted === undefined) return { args: undefined, notes: [] };
  if (wanted.mode === "none") return { args: NONE, notes: [] };
  if (wanted.mode !== "all" && wanted.mode !== "list") throw new ArgumentError(`skills.mode ungültig: ${JSON.stringify(String(wanted.mode)).slice(0, 30)}`);
  let requested: string[] | undefined;
  if (wanted.mode === "list") {
    requested = wanted.names ?? [];
    for (const n of requested) if (typeof n !== "string" || !SKILL_NAME.test(n)) throw new ArgumentError(`Skill-Name ungültig: ${JSON.stringify(String(n)).slice(0, 60)}`);
  }
  const notes: string[] = [];
  const fail = (why: string): PreparedSkills => ({ args: NONE, notes: [...notes, `keine Skills: ${why}`] });
  try {
    const tree = await ws.exec([...GIT(ws), "ls-tree", "-r", "-z", "-l", SKILLS_REF, "--", SKILLS_DIR], { timeoutMs: 60_000 });
    const repoFound = tree.code === 0 ? groupSkills(parseLsTree(tree.stdout), notes) : [];
    // Sammlung: nur bei einer Liste (`all` meint die Skills des Repos); fehlt die Referenz, gibt es keine
    let colFound: FoundSkill[] = [];
    if (requested !== undefined) {
      const col = await ws.exec([...GIT(ws), "ls-tree", "-r", "-z", "-l", COLLECTION_REF], { timeoutMs: 60_000 });
      if (col.code === 0) colFound = groupSkills(parseLsTree(col.stdout), notes, "");
    }
    if (tree.code !== 0 && colFound.length === 0) return fail(`${SKILLS_REF} ist im Klon nicht lesbar`);
    // Je Name genau eine Quelle: gibt es ihn in der Sammlung, gilt sie
    const fromCollection = requested === undefined ? [] : colFound.filter((s) => requested.includes(s.name));
    const fromRepo = (requested === undefined ? repoFound : repoFound.filter((s) => requested.includes(s.name))).filter((s) => !fromCollection.some((c) => c.name === s.name));
    const chosen = [...fromRepo, ...fromCollection].sort((x, y) => (x.name < y.name ? -1 : 1));
    if (requested) for (const n of requested) if (!chosen.some((s) => s.name === n)) notes.push(`Skill ${n} fehlt im Standard-Branch`);
    if (chosen.length === 0) return fail("kein erlaubter Skill im Standard-Branch");

    const pluginDir = `${configDir}/skills-plugin`;
    const manifest = JSON.stringify({ name: SKILLS_PLUGIN_NAME, version: "0.0.0", description: "Skills aus dem Standard-Branch des Repos und der Quine-Sammlung" });
    // $1 Plugin-Ordner, $2 Klon, $3 Referenz, $4 plugin.json, $5 Ebenen vor dem Namen, $6 schreibgeschützt (1), Rest: Dateien.
    // Symlinks und Ordner sind nicht dabei (parseLsTree). Dateien aus der Sammlung verlieren das Schreibrecht.
    const script = [
      "set -e",
      'dir=$1; repo=$2; ref=$3; manifest=$4; strip=$5; ro=$6; shift 6',
      'umask 077',
      'mkdir -p "$dir/.claude-plugin" "$dir/skills"',
      'printf %s "$manifest" > "$dir/.claude-plugin/plugin.json"',
      'git -c safe.directory="$repo" -C "$repo" --literal-pathspecs archive --format=tar "$ref" -- "$@" | tar -x -C "$dir/skills" --strip-components="$strip" --no-same-owner',
      'if [ "$ro" = 1 ]; then for f in "$@"; do chmod a-w "$dir/skills/${f}"; done; fi',
    ].join("\n");
    for (const [ref, strip, ro, list] of [[SKILLS_REF, "2", "0", fromRepo], [COLLECTION_REF, "0", "1", fromCollection]] as const) {
      if (list.length === 0) continue;
      const files = list.flatMap((x) => x.files);
      const made = await ws.exec(["sh", "-c", script, "sh", pluginDir, ws.path, ref, manifest, strip, ro, ...files], { timeoutMs: 120_000 });
      if (made.code !== 0) return fail(`Plugin-Verzeichnis konnte nicht angelegt werden: ${made.stderr.trim().slice(0, 200) || `Code ${made.code}`}`);
    }

    const hide = await worktreeSkillNames(ws);
    const settings = JSON.stringify({ disableBundledSkills: true, skillOverrides: Object.fromEntries([...new Set([...hide, ...BUILTIN_SKILLS])].sort().map((n) => [n, "off"])) });
    return { args: { pluginDir, names: chosen.map((s) => s.name), settings }, notes };
  } catch (error) {
    if (error instanceof ArgumentError) throw error;
    return fail(error instanceof Error ? error.message.slice(0, 200) : "Fehler");
  }
}
