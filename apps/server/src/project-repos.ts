import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger, Project } from "@quine/plugin-sdk";
import { hasTokenPattern } from "./agents.js";

/**
 * Weitere Repos eines Projekts (Entscheidung 0039, Baustein A): `<dataDir>/projects/<id>/repos.json`. Das Haupt-Repo bleibt
 * `Project.repoUrl` (das SDK ändert sich nicht); hier stehen nur die bis zu 5 weiteren. Nur der Server schreibt (atomar, serialisiert).
 * Die Datei enthält nie Zugangsdaten: Die Anmeldung läuft über das SCM-Plugin.
 */

export const REPO_ID_PATTERN = /^[a-z0-9-]{1,20}$/;
export const MAX_EXTRA_REPOS = 5;
/** IDs, die als Ordner im Arbeitsbereich nicht in Frage kommen */
export const RESERVED_REPO_IDS: ReadonlySet<string> = new Set(["quine", "git", "node-modules"]);
const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export const repoSchema = z
  .object({
    id: z.string().regex(REPO_ID_PATTERN, "id: 1 bis 20 Zeichen aus a-z, 0-9 und -"),
    repoUrl: z.string().trim().min(1).max(500),
    scmPlugin: z.string().regex(/^[@A-Za-z0-9][@A-Za-z0-9/._-]{0,99}$/, "Ungültige Plugin-Kennung"),
    base: z.string().trim().max(200).default(""),
    description: z.string().trim().max(500).default(""),
    setupCommand: z.string().max(1000).default(""),
    checks: z.object({ command: z.string().max(1000).default("") }).strict().default({}),
    mergeOrder: z.number().int().min(0).max(1000).default(0),
  })
  .strict();
export type ProjectRepo = z.infer<typeof repoSchema>;

/** Ein Repo im Claim: das Haupt-Repo (`main`) und die weiteren; Befehle sind roh (leer = der Worker nimmt den Projektwert) */
export interface ClaimRepo {
  id: string;
  main: boolean;
  repoUrl: string;
  scmPlugin: string;
  base: string;
  description: string;
  setupCommand: string;
  checks: { command: string };
  mergeOrder: number;
}

const fileSchema = z.object({ version: z.literal(1), repos: z.array(repoSchema).max(MAX_EXTRA_REPOS) });

export class ReposProblem extends Error {
  constructor(readonly code: "invalid" | "not_found", message: string, readonly problems: string[] = []) {
    super(message);
  }
}

/** Haupt-Repo-ID aus dem Namen der URL (`…/web-app.git` → `web-app`); ungeeignete Zeichen werden zu `-`, leer → `main` */
export function mainRepoId(repoUrl: string): string {
  const last = repoUrl.trim().replace(/[/\\]+$/, "").split(/[/\\:]/).pop() ?? "";
  const id = last.replace(/\.git$/i, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20).replace(/-+$/g, "");
  return id === "" ? "main" : id;
}

const normalizeUrl = (url: string): string => url.trim().replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();

/** Alle Probleme der Liste (leer = in Ordnung); `main` ist das Haupt-Repo des Projekts */
export function validateRepos(repos: readonly ProjectRepo[], main: Pick<Project, "repoUrl">): string[] {
  const problems: string[] = [];
  if (repos.length > MAX_EXTRA_REPOS) problems.push(`Höchstens ${MAX_EXTRA_REPOS} weitere Repos`);
  const mainId = mainRepoId(main.repoUrl);
  const ids = new Set<string>();
  const urls = new Set<string>([normalizeUrl(main.repoUrl)]);
  for (const r of repos) {
    if (RESERVED_REPO_IDS.has(r.id)) problems.push(`${r.id}: reservierte ID`);
    if (r.id === mainId) problems.push(`${r.id}: gleich der ID des Haupt-Repos (aus dem Namen von ${"repoUrl"} abgeleitet)`);
    if (ids.has(r.id)) problems.push(`${r.id}: ID doppelt`);
    ids.add(r.id);
    const url = normalizeUrl(r.repoUrl);
    if (urls.has(url)) problems.push(`${r.id}: repoUrl doppelt oder gleich dem Haupt-Repo`);
    urls.add(url);
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*@/i.test(r.repoUrl)) problems.push(`${r.id}: repoUrl enthält Zugangsdaten (Anmeldung läuft über das SCM-Plugin)`);
    for (const [label, value] of [["repoUrl", r.repoUrl], ["setupCommand", r.setupCommand], ["checks.command", r.checks.command], ["description", r.description]] as const) {
      if (hasTokenPattern(value)) problems.push(`${r.id}: ${label} enthält ein Muster, das wie ein Zugangsdatum aussieht`);
    }
  }
  return problems;
}

export class ReposStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; log: Logger }) {}

  private file(projectId: string): string {
    if (!SAFE_PROJECT_ID.test(projectId)) throw new ReposProblem("invalid", "Ungültige Projektkennung");
    return join(this.deps.dataDir, "projects", projectId, "repos.json");
  }

  /** Weitere Repos des Projekts; fehlende oder beschädigte Datei = keine */
  async list(projectId: string): Promise<ProjectRepo[]> {
    let text: string;
    const file = this.file(projectId);
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("repos.json konnte nicht gelesen werden; es gilt: keine weiteren Repos");
      return [];
    }
    try {
      return fileSchema.parse(JSON.parse(text)).repos;
    } catch {
      this.deps.log.warn("repos.json ist beschädigt und wird ignoriert; es gilt: keine weiteren Repos");
      return [];
    }
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Ersetzt die Liste (leer: Datei entfällt). Prüft Schema und Regeln und wirft `ReposProblem` mit allen Problemen. */
  replace(project: Pick<Project, "id" | "repoUrl">, inputs: unknown): Promise<ProjectRepo[]> {
    return this.serialize(async () => {
      const parsed = z.array(repoSchema).max(MAX_EXTRA_REPOS, `Höchstens ${MAX_EXTRA_REPOS} weitere Repos`).safeParse(inputs);
      if (!parsed.success) throw new ReposProblem("invalid", "Ungültige Repos", parsed.error.issues.map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`));
      const problems = validateRepos(parsed.data, project);
      if (problems.length > 0) throw new ReposProblem("invalid", "Ungültige Repos", problems);
      const file = this.file(project.id);
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, `${JSON.stringify({ version: 1, repos: parsed.data }, null, 2)}\n`, "utf8");
      await rename(tmp, file);
      return parsed.data;
    });
  }

  /** Für Export/Import: wie `replace`, aber ungültige Listen werden nur gemeldet (`problems`), nicht geworfen */
  async importRepos(project: Pick<Project, "id" | "repoUrl">, inputs: unknown): Promise<{ saved: ProjectRepo[]; problems: string[] }> {
    try {
      return { saved: await this.replace(project, inputs), problems: [] };
    } catch (error) {
      if (error instanceof ReposProblem) return { saved: [], problems: error.problems };
      throw error;
    }
  }

  /** Repos für den Claim: leer bei Projekten mit einem Repo (dann fehlt das Feld) */
  async claimRepos(project: Pick<Project, "id" | "repoUrl" | "scmPlugin">, mainBase = ""): Promise<ClaimRepo[]> {
    const extra = await this.list(project.id);
    if (extra.length === 0) return [];
    let mainId = mainRepoId(project.repoUrl);
    // Das Projekt wurde nach dem Speichern umbenannt: kollidierende ID des Haupt-Repos eindeutig machen, nie ein weiteres Repo verdecken
    while (extra.some((r) => r.id === mainId)) mainId = `${mainId.slice(0, 15)}-main`.slice(0, 20);
    return [
      { id: mainId, main: true, repoUrl: project.repoUrl, scmPlugin: project.scmPlugin, base: mainBase, description: "", setupCommand: "", checks: { command: "" }, mergeOrder: 0 },
      ...extra.map((r) => ({ ...r, main: false })),
    ];
  }

  /** Bekannte Präfixe eines Projekts (leer = Ein-Repo-Projekt) */
  async prefixes(project: Pick<Project, "id" | "repoUrl">): Promise<string[]> {
    const repos = await this.claimRepos({ ...project, scmPlugin: "" });
    return repos.map((r) => r.id);
  }
}

/** Prüft, dass jeder Dateieintrag mit `<repo-id>:` eines bekannten Repos beginnt; leere Liste der Präfixe = keine Prüfung. Gibt die Probleme zurück. */
export function checkFilePrefixes(files: readonly string[], prefixes: readonly string[]): string[] {
  if (prefixes.length === 0) return [];
  const known = new Set(prefixes);
  const problems: string[] = [];
  files.forEach((f, i) => {
    const m = /^([a-z0-9-]{1,20}):(.+)$/.exec(f);
    if (m === null) problems.push(`files.${i}: Präfix <repo-id>: fehlt (bekannt: ${prefixes.join(", ")})`);
    else if (!known.has(m[1] as string)) problems.push(`files.${i}: unbekanntes Repo „${m[1]}“ (bekannt: ${prefixes.join(", ")})`);
  });
  return problems;
}
