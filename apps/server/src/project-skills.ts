import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";
import { MAX_SKILL_PATHS, SKILL_NAME, skillRefOf, validateRepoPath, validateSkillList } from "./settings.js";

/**
 * Skills je Projekt (Entscheidung 0036, Baustein A, Abgleich je Projekt): Der Server kennt das Repo nicht. Der Worker meldet nach dem
 * Lesen des Standard-Branches die gefundenen Skill-Namen; der Server hält den letzten Stand je Projekt in
 * `<dataDir>/projects/<id>/skills-seen.json` und gleicht ihn mit dem wirksamen `skills`-Feld der Agenten ab. Der Stand ist der des
 * zuletzt gelaufenen Jobs, nicht live. Namen aus dem Repo sind untrusted: streng geprüft, begrenzt.
 */

export const MAX_SEEN_SKILLS = 100;
const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export const skillsReportSchema = z
  .object({
    lockToken: z.string().min(1),
    names: z.array(z.string().regex(SKILL_NAME)).max(MAX_SEEN_SKILLS),
    paths: z.array(z.string().max(200).refine((p) => validateRepoPath(p) === null, "ungültiger Ordner")).max(MAX_SKILL_PATHS),
    sha: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  })
  .strict();
export type SkillsReport = z.infer<typeof skillsReportSchema>;

const seenSchema = z.object({
  version: z.literal(1),
  names: z.array(z.string().regex(SKILL_NAME)).max(MAX_SEEN_SKILLS),
  paths: z.array(z.string()).max(MAX_SKILL_PATHS),
  checkedAt: z.string(),
  sha: z.string().optional(),
});
export type SeenSkills = Omit<z.infer<typeof seenSchema>, "version">;

export interface SkillsMatch {
  /** Von der Regel gewünschte und im Repo vorhandene Skills (`all`: alle vorhandenen) */
  available: string[];
  /** Gewünschte, aber nicht gefundene Skills (nur bei einer Liste) */
  missing: string[];
}

/** Regel des `skills`-Feldes (`all`, `none`, Liste) gegen die vorhandenen Namen; ungültige Regel wie `none` */
export function reconcile(rule: string, present: readonly string[]): SkillsMatch {
  if (validateSkillList(rule) !== null) return { available: [], missing: [] };
  const text = rule.trim();
  if (text === "none") return { available: [], missing: [] };
  if (text === "all") return { available: [...present], missing: [] };
  const wanted = [...new Set(text.split(",").map((p) => skillRefOf(p.trim()).name))];
  return { available: wanted.filter((n) => present.includes(n)), missing: wanted.filter((n) => !present.includes(n)) };
}

export interface SkillItem {
  name: string;
  /** Woher der Skill kommt (bei `missing` die gewünschte oder, ohne Präfix, die erwartete Quelle `repo`) */
  source: "repo" | "quine";
  /** Stand in der Sammlung (nur `quine`) */
  stand?: string;
  available: boolean;
  /** Ohne Präfix gewünscht, gibt es im Repo und in der Sammlung: das Repo hat Vorrang */
  conflict?: true;
}

/**
 * Wie `reconcile`, aber mit der Sammlung (Baustein D): `repo:<n>` nur Repo, `quine:<n>` nur Sammlung, ohne Präfix Repo vor Sammlung.
 * `all` meint nur die Skills des Repos. Die Sammlung wird live befragt, das Repo hat den Stand des letzten Jobs.
 */
export function reconcileItems(rule: string, repo: readonly string[], collection: Readonly<Record<string, string>>): SkillItem[] {
  if (validateSkillList(rule) !== null) return [];
  const text = rule.trim();
  if (text === "none") return [];
  if (text === "all") return repo.map((name) => ({ name, source: "repo" as const, available: true }));
  const seen = new Set<string>();
  const items: SkillItem[] = [];
  for (const part of text.split(",").map((p) => p.trim())) {
    if (seen.has(part)) continue;
    seen.add(part);
    const { name, source } = skillRefOf(part);
    const inRepo = repo.includes(name);
    const stand = collection[name];
    if (source === "quine") items.push({ name, source: "quine", ...(stand === undefined ? {} : { stand }), available: stand !== undefined });
    else if (source === "repo" || inRepo) items.push({ name, source: "repo", available: inRepo, ...(source === undefined && stand !== undefined ? { conflict: true as const } : {}) });
    else items.push({ name, source: "quine", ...(stand === undefined ? {} : { stand }), available: stand !== undefined });
  }
  return items;
}

export class ProjectSkills {
  private readonly cache = new Map<string, SeenSkills | null>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; log: Logger; now: () => Date }) {}

  private fileOf(projectId: string): string {
    if (!SAFE_PROJECT_ID.test(projectId)) throw new Error(`Ungültige Projektkennung: ${JSON.stringify(projectId.slice(0, 40))}`);
    return join(this.deps.dataDir, "projects", projectId, "skills-seen.json");
  }

  async get(projectId: string): Promise<SeenSkills | undefined> {
    const cached = this.cache.get(projectId);
    if (cached !== undefined) return cached ?? undefined;
    let value: SeenSkills | null = null;
    try {
      const { version: _v, ...rest } = seenSchema.parse(JSON.parse(await readFile(this.fileOf(projectId), "utf8")));
      value = rest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("skills-seen.json ist nicht lesbar und wird ignoriert", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
    }
    this.cache.set(projectId, value);
    return value ?? undefined;
  }

  async set(projectId: string, report: Pick<SkillsReport, "names" | "paths" | "sha">): Promise<void> {
    const file = this.fileOf(projectId);
    const entry: SeenSkills = { names: [...new Set(report.names)].sort(), paths: report.paths, checkedAt: this.deps.now().toISOString(), ...(report.sha === undefined ? {} : { sha: report.sha }) };
    const run = this.chain.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, `${JSON.stringify({ version: 1, ...entry }, null, 2)}\n`, "utf8");
      await rename(tmp, file);
      this.cache.set(projectId, entry);
    });
    this.chain = run.catch(() => undefined);
    await run;
  }
}
