import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LEARNINGS_BRANCH_RE, LEARNINGS_PATH, MAX_LEARNINGS_BYTES, applyChanges, parseLearnings, serializeLearnings, type LearningChanges } from "./learnings.js";
import { PushError, PushRejectedError, SAFE_GIT_ARGS, assertCloneConfig, baseGitEnv, runGit, scrubSecrets, secretsOf, type GitRunner } from "./push.js";
import { scanForSecrets, type NamedSecret, type SecretPatternMode } from "./secrets.js";

/**
 * Vorschlag des Lernlaufs als Commit (Entscheidung 0033, Baustein A), ohne Agent: Der Worker setzt auf den vorhandenen Learnings-Branch
 * auf (sonst auf den Standard-Branch), wendet die vom Server geprüften Änderungen auf `.quine/learnings.md` an und pusht genau diesen
 * Branch (`quine/learnings…`), ohne Force. Der Pull Request entsteht danach beim Server. `commitAndPush` bleibt unberührt: Es nimmt
 * `.quine/` absichtlich aus. Dieselben Prüfungen: Konfiguration des Klons, Secrets im neuen Dateiinhalt (fail closed).
 */

export interface ProposeInput {
  dir: string;
  branch: string;
  /** URL ohne Zugangsdaten */
  remoteUrl: string;
  /** Umgebung mit den Zugangsdaten (`ScmProvider.gitAuth`), nur für Holen und Push */
  auth: Readonly<Record<string, string>>;
  secrets: readonly NamedSecret[];
  patternMode?: SecretPatternMode;
  changes: LearningChanges;
  author: { name: string; email: string };
  /** Alle Git-Befehle nacheinander (die Warteschlange des Jobs) */
  queue?: <T>(fn: () => Promise<T>) => Promise<T>;
  git?: GitRunner;
}

export type ProposeResult = { kind: "pushed"; commit: string } | { kind: "unchanged" };

const SHA_RE = /^[0-9a-f]{40,64}$/;
const firstLine = (text: string): string => (text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "").slice(0, 300);

export async function proposeLearnings(input: ProposeInput): Promise<ProposeResult> {
  if (!LEARNINGS_BRANCH_RE.test(input.branch)) throw new PushError("Der Branch des Learnings-Vorschlags hat keinen gültigen Namen");
  const git = input.git ?? runGit;
  const queue = input.queue ?? (<T>(fn: () => Promise<T>) => fn());
  const secrets = secretsOf(input.auth);
  const fail = (what: string, r: { code: number; stdout: string; stderr: string }): PushError => new PushError(`${what}: ${scrubSecrets(firstLine(r.stderr) || firstLine(r.stdout) || `Code ${r.code}`, secrets)}`);
  const run = (args: string[], env: Record<string, string> = {}, timeoutMs = 60_000) => queue(() => git([...SAFE_GIT_ARGS, ...args], { cwd: input.dir, env: { ...baseGitEnv(), ...env }, timeoutMs }));
  const text = async (spec: string, what: string): Promise<string | undefined> => {
    const size = await run(["cat-file", "-s", spec]);
    if (size.code !== 0) return undefined; // fehlt
    if (!(Number(size.stdout.trim()) <= MAX_LEARNINGS_BYTES)) throw new PushError(`${what} ist größer als ${MAX_LEARNINGS_BYTES / 1024} kB`);
    const blob = await run(["cat-file", "blob", spec]);
    if (blob.code !== 0) throw fail(`${what} ist nicht lesbar`, blob);
    return blob.stdout;
  };

  await assertCloneConfig((args) => run(args), "es wird nichts gepusht");

  // Gibt es den Branch schon (offener Learnings-PR)? Dann daraufsetzen, sonst vom Standard-Branch.
  const listed = await run(["ls-remote", "--heads", "origin", `refs/heads/${input.branch}`], { ...input.auth }, 120_000);
  if (listed.code !== 0) throw fail("Der Branch des Vorschlags ist beim Hoster nicht abfragbar", listed);
  const exists = listed.stdout.trim() !== "";
  if (exists) {
    const fetched = await run(["fetch", "--no-tags", "--no-recurse-submodules", "origin", `+refs/heads/${input.branch}:refs/remotes/origin/${input.branch}`], { ...input.auth }, 180_000);
    if (fetched.code !== 0) throw fail("Der Branch des Vorschlags konnte nicht geholt werden", fetched);
  }
  const base = exists ? `refs/remotes/origin/${input.branch}` : "refs/remotes/origin/HEAD";
  const checkout = await run(["checkout", "--quiet", "-B", input.branch, base]);
  if (checkout.code !== 0) throw fail("Der Branch des Vorschlags konnte nicht ausgecheckt werden", checkout);

  const before = await text(`${base}:${LEARNINGS_PATH}`, LEARNINGS_PATH);
  const next = serializeLearnings(applyChanges(before === undefined ? [] : parseLearnings(before), input.changes));
  // Ohne Datei zählt „leer“: eine Datei ohne Regeln wird nicht neu angelegt.
  if (next === before || (before === undefined && parseLearnings(next).length === 0)) return { kind: "unchanged" };

  const hit = scanForSecrets(next, input.secrets, input.patternMode ?? "block");
  if (hit.known !== undefined) throw new PushError(`Der Vorschlag enthält ein Secret (${hit.known}); es wird nichts gepusht`);
  if (hit.patterns.length > 0 && (input.patternMode ?? "block") === "block") throw new PushError(`Der Vorschlag enthält ein Secret-Muster (${hit.patterns.join(", ")}); es wird nichts gepusht`);

  await mkdir(join(input.dir, ".quine"), { recursive: true });
  await writeFile(join(input.dir, LEARNINGS_PATH), next, "utf8");
  const add = await run(["add", "-f", "--", LEARNINGS_PATH]);
  if (add.code !== 0) throw fail("git add ist fehlgeschlagen", add);
  const identity = { GIT_AUTHOR_NAME: input.author.name, GIT_AUTHOR_EMAIL: input.author.email, GIT_COMMITTER_NAME: input.author.name, GIT_COMMITTER_EMAIL: input.author.email };
  const commit = await run(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "learnings: Vorschlag des Lernlaufs", "--", LEARNINGS_PATH], identity);
  if (commit.code !== 0) throw fail("git commit ist fehlgeschlagen", commit);
  const head = await run(["rev-parse", "HEAD"]);
  const sha = head.stdout.trim();
  if (head.code !== 0 || !SHA_RE.test(sha)) throw fail("Die Commit-ID ist nicht lesbar", head);
  const push = await run(["-c", "push.followTags=false", "push", "--porcelain", "--no-verify", "--no-recurse-submodules", input.remoteUrl, `HEAD:refs/heads/${input.branch}`], { ...input.auth }, 180_000);
  if (push.code !== 0) {
    const error = fail("Der Push ist fehlgeschlagen", push);
    if (/\[rejected\]\s*\((fetch first|non-fast-forward|stale info)\)/.test(`${push.stdout}\n${push.stderr}`)) throw new PushRejectedError(error.message);
    throw error;
  }
  return { kind: "pushed", commit: sha };
}
