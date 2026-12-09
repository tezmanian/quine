import { PushError, SAFE_GIT_ARGS, assertCloneConfig, baseGitEnv, excludeWorkDir, runGit, type GitResult, type GitRunner } from "./push.js";
import type { GitQueue } from "./snapshot.js";

/**
 * Merge-Konflikte im eigenen Pull Request lösen (Entscheidung 0027, Baustein A): der Teil des Workers, der Git bedient.
 *
 * Der Worker (nicht der Agent) holt den Ziel-Branch, hält dessen Kopf-Commit (`targetSha`) vor dem Agent fest und startet den Merge
 * (`git merge --no-ff --no-commit`). Der Agent löst höchstens die Konfliktmarker in den Konfliktdateien. Den Merge-Commit baut danach
 * wieder der Worker, ausschließlich aus den festgehaltenen Commits (`startSha`, `targetSha`) mit `commit-tree`: Er liest nicht `MERGE_HEAD`
 * und verlässt sich auf nichts, was der Agent im Klon verbiegen kann (HEAD, Refs, Konfiguration).
 * Alles läuft auf dem Host im Klon; die Zugangsdaten (`gitAuth`) gelten nur als Umgebung des Fetch-Prozesses.
 */

const SHA_RE = /^[0-9a-f]{40,64}$/;

/** Der Name geht in eine Refspec und in Meldungen: nur gewöhnliche Branch-Namen. */
export function isValidBranchName(base: string): boolean {
  return /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/.test(base) && !base.includes("..") && !base.endsWith("/") && !base.endsWith(".lock");
}

export interface MergeEnv {
  /** Klon auf dem Host */
  dir: string;
  /** Umgebung mit den Zugangsdaten (`ScmProvider.gitAuth`), nur für den Fetch */
  auth: Readonly<Record<string, string>>;
  git?: GitRunner | undefined;
  /** Alle Git-Befehle des Jobs laufen nacheinander */
  queue: GitQueue;
  author: { name: string; email: string };
  /** Entfernt Secrets aus Meldungen */
  scrub: (text: string) => string;
}

/** Ein Merge, den der Worker nicht ausführen kann (Fetch, Konfiguration, Git-Fehler): der Job scheitert und wird wiederholt. */
export class MergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeError";
  }
}

const firstLine = (text: string, max = 300): string => {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function runner(env: MergeEnv) {
  const git = env.git ?? runGit;
  return (args: string[], extra: Record<string, string> = {}, timeoutMs = 120_000): Promise<GitResult> =>
    env.queue.run(() => git([...SAFE_GIT_ARGS, ...args], { cwd: env.dir, env: { ...baseGitEnv(), ...extra }, timeoutMs }));
}

const identityOf = (author: { name: string; email: string }): Record<string, string> => ({
  GIT_AUTHOR_NAME: author.name,
  GIT_AUTHOR_EMAIL: author.email,
  GIT_COMMITTER_NAME: author.name,
  GIT_COMMITTER_EMAIL: author.email,
});

/** Einträge von `ls-files -s -z` bzw. `-u -z`: `<mode> <sha> <stage>\t<pfad>\0` */
function parseIndex(stdout: string): { mode: string; sha: string; stage: number; path: string }[] {
  const entries: { mode: string; sha: string; stage: number; path: string }[] = [];
  for (const raw of stdout.split("\0")) {
    if (raw === "") continue;
    const tab = raw.indexOf("\t");
    if (tab < 0) continue;
    const [mode, sha, stage] = raw.slice(0, tab).split(" ");
    if (mode === undefined || sha === undefined || stage === undefined) continue;
    entries.push({ mode, sha, stage: Number(stage), path: raw.slice(tab + 1) });
  }
  return entries;
}

/** Zustand von `ls-files -s`: Pfad → `<mode> <sha>` der Einträge der Stufe 0 */
async function stageZero(run: ReturnType<typeof runner>): Promise<Map<string, string>> {
  const listed = await run(["ls-files", "-s", "-z"]);
  if (listed.code !== 0) throw new MergeError("Der Index des Klons ist nicht lesbar");
  const map = new Map<string, string>();
  for (const e of parseIndex(listed.stdout)) if (e.stage === 0) map.set(e.path, `${e.mode} ${e.sha}`);
  return map;
}

async function unmergedPaths(run: ReturnType<typeof runner>): Promise<string[]> {
  const listed = await run(["ls-files", "-u", "-z"]);
  if (listed.code !== 0) throw new MergeError("Die Konfliktdateien sind nicht lesbar");
  return [...new Set(parseIndex(listed.stdout).map((e) => e.path))];
}

export type MergeStart =
  /** Der Kopf des Ziel-Branches ist schon im Branch („Already up to date“): nichts zu tun */
  | { kind: "up-to-date"; targetSha: string }
  /** Der Merge steht im Index (ohne Commit); `conflicts` sind die Dateien mit Konfliktmarkern (leer = sauberer Merge) */
  | { kind: "merge"; targetSha: string; conflicts: string[]; before: Map<string, string> };

/**
 * Vor dem Agent: Konfiguration prüfen, `origin/<base>` holen, den Kopf als `targetSha` festhalten und den Merge ohne Commit starten.
 * Wirft `MergeError`, wenn das nicht geht (der Job scheitert dann wie bei anderen Git-Fehlern und kann wiederholt werden).
 */
export async function startMerge(env: MergeEnv, input: { base: string; startSha: string }): Promise<MergeStart> {
  const { base, startSha } = input;
  if (!isValidBranchName(base)) throw new MergeError("Der Ziel-Branch des Pull Requests hat keinen gültigen Namen");
  if (!SHA_RE.test(startSha)) throw new MergeError("Der Startstand des Klons ist nicht bekannt");
  const run = runner(env);
  try {
    await assertCloneConfig((args) => run(args), "der Merge wird nicht gestartet");
  } catch (error) {
    if (error instanceof PushError) throw new MergeError(error.message);
    throw error;
  }
  const fetched = await run(["fetch", "--no-tags", "--no-recurse-submodules", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], { ...env.auth }, 180_000);
  if (fetched.code !== 0) throw new MergeError(`origin/${base} konnte nicht geholt werden: ${env.scrub(firstLine(fetched.stderr) || firstLine(fetched.stdout) || `Code ${fetched.code}`)}`);
  const head = await run(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}^{commit}`]);
  const targetSha = head.stdout.trim();
  if (head.code !== 0 || !SHA_RE.test(targetSha)) throw new MergeError(`origin/${base} ist im Klon nicht lesbar`);

  const ancestor = await run(["merge-base", "--is-ancestor", targetSha, startSha]);
  if (ancestor.code === 0) return { kind: "up-to-date", targetSha };
  if (ancestor.code !== 1) throw new MergeError("Die Abstammung des Ziel-Branches ist nicht prüfbar");

  const merged = await run(["-c", "commit.gpgsign=false", "merge", "--no-ff", "--no-commit", "--no-edit", "--quiet", targetSha], identityOf(env.author));
  let conflicts: string[] = [];
  if (merged.code !== 0) {
    conflicts = merged.code === 1 ? await unmergedPaths(run) : [];
    if (conflicts.length === 0) throw new MergeError(`git merge ist fehlgeschlagen: ${env.scrub(firstLine(merged.stderr) || firstLine(merged.stdout) || `Code ${merged.code}`)}`);
  }
  return { kind: "merge", targetSha, conflicts, before: await stageZero(run) };
}

export type MergeFinish = { ok: true; commit: string } | { ok: false; reason: string };

/**
 * Nach dem Agent: baut den Merge-Commit selbst (`write-tree`, `commit-tree -p startSha -p targetSha`, `update-ref`). Voraussetzungen:
 * `HEAD` ist noch `startSha`, keine nicht aufgelösten Pfade, keine Konfliktmarker in den Konfliktdateien, und außerhalb der Konfliktdateien
 * ist der Index genau der des reinen Merges (`before`). Sonst `ok: false` mit einer Begründung ohne Inhalte. Wirft nie.
 */
export async function finishMerge(env: MergeEnv, input: { startSha: string; targetSha: string; base: string; taskId: string; conflicts: readonly string[]; before: ReadonlyMap<string, string> }): Promise<MergeFinish> {
  const { startSha, targetSha, base, taskId, conflicts, before } = input;
  const run = runner(env);
  const no = (reason: string): MergeFinish => ({ ok: false, reason });
  try {
    try {
      await assertCloneConfig((args) => run(args), "es wird nichts gepusht");
    } catch (error) {
      return no(error instanceof PushError ? error.message : "Die Git-Konfiguration des Klons ist nicht prüfbar");
    }
    const head = await run(["rev-parse", "HEAD"]);
    if (head.code !== 0 || head.stdout.trim() !== startSha) return no("Der Kopf des Branches wurde im Lauf verändert (commit, reset oder checkout); es wird nichts gepusht");

    excludeWorkDir(env.dir);
    const add = await run(["add", "-A"]);
    if (add.code !== 0) return no("git add ist fehlgeschlagen");
    if ((await unmergedPaths(run)).length > 0) return no("Es sind Konflikte offen");

    if (conflicts.length > 0) {
      // Übrig gebliebene Konfliktmarker (Textdateien; Pfade wörtlich, nicht als Muster)
      const grep = await run(["--literal-pathspecs", "grep", "--cached", "-I", "-l", "-E", "^(<<<<<<<|>>>>>>>)( |$)", "--", ...conflicts]);
      if (grep.code === 0) return no("In den Konfliktdateien stehen noch Konfliktmarker");
      if (grep.code !== 1) return no("Die Konfliktdateien sind nicht auf Konfliktmarker prüfbar");
    }

    // Außerhalb der Konfliktdateien muss der Index dem reinen Merge entsprechen: Der Agent soll nur die Konfliktstellen anfassen.
    const after = await stageZero(run);
    const skip = new Set(conflicts);
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      if (skip.has(path)) continue;
      if (before.get(path) !== after.get(path)) return no("Außerhalb der Konfliktdateien wurde etwas geändert");
    }

    const tree = await run(["write-tree"]);
    const treeId = tree.stdout.trim();
    if (tree.code !== 0 || !SHA_RE.test(treeId)) return no("Der Stand des Merges ist nicht schreibbar");
    const message = `Merge ${base} in quine/${taskId}`;
    const commit = await run(["commit-tree", treeId, "-p", startSha, "-p", targetSha, "-m", message, "-m", `Quine-Task: ${taskId}`], identityOf(env.author));
    const sha = commit.stdout.trim();
    if (commit.code !== 0 || !SHA_RE.test(sha)) return no("Der Merge-Commit konnte nicht erstellt werden");
    const moved = await run(["update-ref", "-m", "quine: Merge", "HEAD", sha, startSha]);
    if (moved.code !== 0) return no("Der Branch konnte nicht auf den Merge-Commit gesetzt werden");
    await run(["merge", "--quit"]); // MERGE_HEAD & Co. aufräumen; ohne Folgen, wenn es scheitert
    return { ok: true, commit: sha };
  } catch (error) {
    return no(error instanceof MergeError ? error.message : `Der Merge konnte nicht abgeschlossen werden: ${env.scrub(firstLine(error instanceof Error ? error.message : String(error), 200))}`);
  }
}
