import type { AgentTask } from "@quine/plugin-sdk";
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
