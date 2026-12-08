import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@quine/plugin-sdk";
import { runGitBuffer, type GitBufferRunner } from "./git-buffer.js";
import { scanForSecrets, type NamedSecret, type SecretPatternMode } from "./secrets.js";

/**
 * Commit und Push des Workers auf dem Host (Entscheidung 0011, Punkt 2).
 *
 * Der Klon liegt auf dem Host, der Agent hat ihn im Container beschrieben: Alles darin (Konfiguration, Hooks, Branches, Tags)
 * ist nicht vertrauenswürdig. Deshalb:
 * - Jeder Git-Befehl läuft mit `-c core.hooksPath=/dev/null -c core.fsmonitor=false` (Entscheidung 0007, Punkt 6) und mit einer
 *   eigenen, knappen Umgebung (keine Konfiguration des Systems oder Benutzers, keine Secrets des Workers).
 * - Die Konfiguration des Klons wird vorher geprüft: Nur das, was `git clone` selbst schreibt, ist erlaubt. Sonst könnte der
 *   Agent z. B. `url.<x>.insteadOf` oder einen Credential-Helper setzen und so die Zugangsdaten umleiten.
 * - Gepusht wird an die URL des SCM-Plugins (nicht an `origin`), und nur `HEAD:refs/heads/<branch>`: nie `--all`, nie Tags, nie `--force`.
 *   Einzige Ausnahme im Worker: die Sicherung von Zwischenständen auf `quine-wip/*` (`snapshot.ts`, Entscheidung 0019, Baustein C;
 *   dort `--force-with-lease` und `--delete`, geschützt durch `assertWipRef`). `commitAndPush` bleibt ohne Force.
 * - Zugangsdaten (`ScmProvider.gitAuth`) gelten nur als Umgebung dieses einen Push-Prozesses, nie als Argument, nie in `.git/config`.
 */

/** Git-Befehle des Workers: Hooks aus, kein fsmonitor. */
export const SAFE_GIT_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"] as const;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Führt `git <args>` aus. Austauschbar, damit Tests die Aufrufe (Argumente, Umgebung) aufzeichnen können. */
export type GitRunner = (args: readonly string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<GitResult>;

export const runGit: GitRunner = (args, { cwd, env, timeoutMs }) =>
  new Promise((resolve) => {
    execFile("git", [...args], { cwd, env: env as NodeJS.ProcessEnv, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error === null) return resolve({ code: 0, stdout, stderr });
      const code = typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : (error as { killed?: boolean }).killed === true ? 124 : 127;
      resolve({ code, stdout, stderr: stderr !== "" ? stderr : error.message });
    });
  });

/** Aus der Umgebung des Workers kommt nur, was Git zum Laufen braucht (Pfad, temporärer Ordner, Proxy); nie Secrets. */
const PASS_THROUGH = [
  "PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_EXEC_PATH",
] as const;

export function baseGitEnv(source: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PASS_THROUGH) {
    const value = source[key];
    if (value !== undefined && value !== "") env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", // Git versteht NUL bzw. /dev/null als leere Datei
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GCM_INTERACTIVE: "never",
    LC_ALL: "C",
  };
}

/** Schlüssel, die `git clone` (Sandbox-Plugin) in die Konfiguration eines Klons schreibt. Alles andere stammt vom Agenten. */
const ALLOWED_CONFIG = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol)$/,
  /^remote\.origin\.(url|fetch)$/,
  /^branch\.[^.\n]+\.(remote|merge)$/,
];

/**
 * Prüft die Konfiguration des Klons: erlaubt ist nur, was `git clone` schreibt. Wirft `PushError`; `consequence` ist der Schluss der
 * Meldung („es wird nichts gepusht“). Die Ausgabe von Git erscheint nicht in der Meldung: Sie kann Werte des Agenten enthalten.
 */
export async function assertCloneConfig(run: (args: string[]) => Promise<GitResult>, consequence: string): Promise<void> {
  const names = await run(["config", "--local", "--list", "--name-only", "-z"]);
  if (names.code !== 0) throw new PushError(`Die Git-Konfiguration des Klons ist nicht lesbar; ${consequence}`);
  const unexpected = names.stdout.split("\0").map((k) => k.trim().toLowerCase()).filter((k) => k !== "" && !ALLOWED_CONFIG.some((re) => re.test(k)));
  if (unexpected.length > 0) throw new PushError(`Die Git-Konfiguration des Klons wurde verändert (${unexpected.slice(0, 3).join(", ")}); ${consequence}`);
}

export class PushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushError";
  }
}

const firstLine = (text: string, max = 400): string => {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** Alles, was aus den Zugangsdaten stammt (Werte, Token im Header, Base64-Form), wird aus Meldungen entfernt. */
export function secretsOf(env: Readonly<Record<string, string>>): string[] {
  const secrets = new Set<string>();
  for (const value of Object.values(env)) {
    if (value.length < 4) continue;
    secrets.add(value);
    const tail = value.split(/\s+/).at(-1) ?? "";
    if (tail.length >= 4) {
      secrets.add(tail);
      const decoded = Buffer.from(tail, "base64").toString("utf8");
      if (/^[\x20-\x7e]+$/.test(decoded) && decoded.includes(":")) {
        secrets.add(decoded);
        const token = decoded.slice(decoded.indexOf(":") + 1);
        if (token.length >= 4) secrets.add(token);
      }
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("***");
  return out;
}

export interface CommitAndPushInput {
  /** Klon auf dem Host (`<workDir>/<sandbox-id>`) */
  dir: string;
  /** Ziel-Branch, `quine/<taskId>` */
  branch: string;
  /** URL ohne Zugangsdaten (`ScmProvider.cloneUrl`) */
  remoteUrl: string;
  /** Umgebung mit den Zugangsdaten (`ScmProvider.gitAuth`), nur für den Push */
  auth: Readonly<Record<string, string>>;
  /** Alle bekannten Secrets des Workers (`buildKnownSecrets` plus Zugangsdaten); Treffer in den Änderungen → kein Commit, kein Push */
  secrets: readonly NamedSecret[];
  /** Einstellung `secrets.patterns` des Projekts (Standard `block`): Muster und ignorierte Dateien; bekannte Werte blockieren immer */
  patternMode?: SecretPatternMode;
  title: string;
  taskId: string;
  author: { name: string; email: string };
  git?: GitRunner;
  gitBuffer?: GitBufferRunner;
  /** Obergrenze (Bytes) der Ausgabe, die auf Secrets geprüft wird; größer → Abbruch statt ungeprüft pushen */
  maxScanBytes?: number;
  log: Logger;
}

/** Standard für `maxScanBytes`: 256 MB */
export const DEFAULT_MAX_SCAN_BYTES = 256 * 1024 * 1024;

/** `.quine/` gehört dem Worker (Plan, Notizen) und wird nie committet. Schreibt nur in echte Ordner, nie über Verknüpfungen. */
export function excludeWorkDir(dir: string): void {
  const gitDir = join(dir, ".git");
  const isRealDir = (p: string): boolean => {
    try {
      const s = lstatSync(p);
      return s.isDirectory() && !s.isSymbolicLink();
    } catch {
      return false;
    }
  };
  if (!isRealDir(gitDir)) throw new PushError("Der Klon hat kein .git-Verzeichnis");
  const info = join(gitDir, "info");
  try {
    lstatSync(info);
  } catch {
    mkdirSync(info);
  }
  if (!isRealDir(info)) throw new PushError(".git/info ist keine echtes Verzeichnis");
  const file = join(info, "exclude");
  let current = "";
  try {
    const s = lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink()) throw new PushError(".git/info/exclude ist keine normale Datei");
    current = readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof PushError) throw error;
  }
  if (!current.split(/\r?\n/).includes(".quine/")) writeFileSync(file, `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}.quine/\n`);
}

/**
 * Committet alle Änderungen im Klon und pusht sie nach `refs/heads/<branch>`. Gibt die Commit-ID zurück.
 * Wirft `PushError` mit einer Meldung in einer Zeile, ohne Zugangsdaten.
 */
/**
 * Ergebnis von `commitAndPush`. `reused`: Es gab nichts Neues zu committen, aber der Branch der Aufgabe hat schon eigene
 * Commits gegenüber dem Standard-Branch (z. B. Push hat geklappt, PR öffnen nicht, und der Lauf wird wiederholt). Dann wird
 * nichts committet und nichts gepusht; `files` nennt die Dateien dieser Commits.
 */
export interface CommitAndPushResult {
  commit: string;
  reused?: boolean;
  files?: string[];
  /** Hinweise der Secret-Prüfung (`secrets.patterns` = `warn`, ignorierte Dateien bei `off`): nur Namen und Pfade, nie ein Wert */
  warnings?: string[];
}

/** Pfade in Meldungen: gekürzt, ohne Steuerzeichen (Pfade sind keine Secrets, können aber Zeilen vortäuschen). */
const pathLabel = (path: string): string => {
  const clean = path.replace(/[\u0000-\u001f\u007f\u2028\u2029`]/g, "?");
  return clean.length > 100 ? `${clean.slice(0, 99)}…` : clean;
};
const pathList = (paths: readonly string[]): string => `${paths.slice(0, 5).map(pathLabel).join(", ")}${paths.length > 5 ? `, … (${paths.length} Dateien)` : ""}`;

export async function commitAndPush(input: CommitAndPushInput): Promise<CommitAndPushResult> {
  const git = input.git ?? runGit;
  const gitBuffer = input.gitBuffer ?? runGitBuffer;
  const secrets = secretsOf(input.auth);
  const mode = input.patternMode ?? "block";
  const warnings = new Set<string>();
  const fail = (what: string, result?: GitResult): PushError =>
    new PushError(`${what}${result ? `: ${scrubSecrets(firstLine(result.stderr) || firstLine(result.stdout) || `Code ${result.code}`, secrets)}` : ""}`);
  const run = (args: string[], extra: Record<string, string> = {}, timeoutMs = 60_000): Promise<GitResult> =>
    git([...SAFE_GIT_ARGS, ...args], { cwd: input.dir, env: { ...baseGitEnv(), ...extra }, timeoutMs });

  // Liest die Ausgabe als Bytes und prüft sie auf bekannte Secrets (fail closed: Fehler oder Überlauf = Abbruch). Nur der Name erscheint.
  const scan = async (args: string[], what: string): Promise<void> => {
    const result = await gitBuffer([...SAFE_GIT_ARGS, ...args], { cwd: input.dir, env: baseGitEnv(), timeoutMs: 120_000, maxBuffer: input.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES });
    if (result.overflow) throw new PushError(`${what} ist zu groß für die Prüfung auf Secrets; es wird nichts gepusht`);
    if (result.code !== 0) throw new PushError(`${what} ist nicht lesbar (Code ${result.code}); es wird nichts gepusht`);
    const hit = scanForSecrets(result.stdout, input.secrets, mode);
    if (hit.known !== undefined) throw new PushError(`Die Änderungen enthalten ein Secret (${hit.known}); es wird nichts gepusht`);
    if (hit.patterns.length > 0) {
      if (mode === "block") throw new PushError(`Die Änderungen enthalten ein Secret-Muster (${hit.patterns.join(", ")}); es wird nichts gepusht`);
      for (const name of hit.patterns) warnings.add(`Secret-Muster in den Änderungen: ${name} (gepusht, weil secrets.patterns = warn)`);
    }
  };
  const withWarnings = <T extends object>(result: T): T & { warnings?: string[] } => {
    if (warnings.size === 0) return result;
    for (const w of warnings) input.log.warn(w);
    return { ...result, warnings: [...warnings] };
  };
  // Neu aufgenommene Dateien (Status A gegenüber der Basis), die `.gitignore` erfasst: mit `git add -f` aufgenommen oder durch eine
  // geänderte `.gitignore` freigegeben. Geprüft werden die Regeln der Arbeitskopie (`--exclude-standard`) und die `.gitignore` aus HEAD.
  // Bereits versionierte Dateien zählen nicht. Fail closed bei Git-Fehlern.
  const checkIgnored = async (diffArgs: string[]): Promise<void> => {
    const added = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "--diff-filter=A", ...diffArgs]);
    if (added.code !== 0) throw new PushError("Die neuen Dateien sind nicht lesbar; es wird nichts gepusht");
    const addedFiles = new Set(added.stdout.split("\0").filter((f) => f !== "" && f !== ".quine" && !f.startsWith(".quine/")));
    if (addedFiles.size === 0) return;
    const ignoredBy = async (extra: string[]): Promise<string[]> => {
      const listed = await run(["ls-files", "-c", "-i", "-z", ...extra]);
      if (listed.code !== 0) throw new PushError("Die ignorierten Dateien sind nicht prüfbar; es wird nichts gepusht");
      return listed.stdout.split("\0").filter((f) => addedFiles.has(f));
    };
    const hits = new Set(await ignoredBy(["--exclude-standard"]));
    const headRules = await run(["show", "HEAD:.gitignore"]);
    if (headRules.code === 0 && headRules.stdout !== "") {
      const tmp = await mkdtemp(join(tmpdir(), "quine-ignore-"));
      try {
        const file = join(tmp, "rules");
        await writeFile(file, headRules.stdout);
        for (const f of await ignoredBy(["-X", file])) hits.add(f);
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    if (hits.size === 0) return;
    const names = pathList([...hits].sort());
    if (mode === "block") throw new PushError(`Die Änderungen enthalten Dateien, die .gitignore ausschließt (${names}); es wird nichts gepusht`);
    warnings.add(`Dateien in den Änderungen, die .gitignore ausschließt: ${names} (gepusht, weil secrets.patterns = ${mode})`);
  };
  // `--binary` liefert Binärdateien komprimiert (Base64 eines zlib-Stroms): Ein Secret darin sähe man nicht. Deshalb zusätzlich `--text` (Rohinhalt).
  const scanCommits = async (): Promise<void> => {
    for (const mode of ["--binary", "--text"]) await scan(["format-patch", "--stdout", mode, "--no-ext-diff", "--no-textconv", "refs/remotes/origin/HEAD..HEAD"], "Der Verlauf des Branches");
  };

  // 1. Konfiguration des Klons: nur das, was `git clone` schreibt.
  await assertCloneConfig(run, "es wird nichts gepusht");

  // 2. .quine/ ausnehmen, alles andere vormerken
  excludeWorkDir(input.dir);
  const add = await run(["add", "-A"]);
  if (add.code !== 0) throw fail("git add ist fehlgeschlagen", add);
  const staged = await run(["diff", "--no-ext-diff", "--cached", "--quiet"]);
  if (staged.code === 0) {
    // Nichts Neues. Hat der Branch schon eigene Commits (früherer Lauf derselben Aufgabe), gelten diese als Ergebnis.
    // Nur lesende Befehle, ohne externe Diff-Programme (die Konfiguration ist oben geprüft, aber sicher ist sicher).
    const ahead = await run(["rev-list", "--count", "refs/remotes/origin/HEAD..HEAD"]);
    if (ahead.code === 0 && Number(ahead.stdout.trim()) > 0) {
      const headSha = await run(["rev-parse", "HEAD"]);
      const sha = headSha.stdout.trim();
      if (headSha.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw fail("Die Commit-ID ist nicht lesbar", headSha);
      const diff = await run(["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "refs/remotes/origin/HEAD...HEAD"]);
      const files = diff.code === 0 ? diff.stdout.split("\0").filter((f) => f !== "" && f !== ".quine" && !f.startsWith(".quine/")) : [];
      if (files.length > 0) {
        await scanCommits(); // der Server öffnet daraus den PR: auch ohne Push prüfen
        await checkIgnored(["refs/remotes/origin/HEAD...HEAD"]);
        input.log.info("Keine neuen Änderungen; der Branch enthält schon Commits eines früheren Laufs", { branch: input.branch, commit: sha.slice(0, 12), files: files.length });
        return withWarnings({ commit: sha, reused: true, files });
      }
    }
    throw new PushError("Der Build hat keine Dateien geändert");
  }
  if (staged.code !== 1) throw fail("git diff ist fehlgeschlagen", staged);

  await checkIgnored(["--cached", "HEAD"]);
  // Vor dem Commit: Diff des Index (binärgenau wie in patch.ts) und schon vorhandene Commits des Branches (werden mitgepusht).
  for (const mode of ["--binary", "--text"]) await scan(["diff", "--cached", mode, "--no-ext-diff", "--no-textconv"], "Der Diff der Änderungen");
  const aheadNow = await run(["rev-list", "--count", "refs/remotes/origin/HEAD..HEAD"]);
  if (aheadNow.code === 0 && Number(aheadNow.stdout.trim()) > 0) await scanCommits();

  // 3. Commit: Titel der Aufgabe, Leerzeile, Quine-Task
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, 200) || "Änderungen von Quine";
  const identity = {
    GIT_AUTHOR_NAME: input.author.name,
    GIT_AUTHOR_EMAIL: input.author.email,
    GIT_COMMITTER_NAME: input.author.name,
    GIT_COMMITTER_EMAIL: input.author.email,
  };
  const commit = await run(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", title, "-m", `Quine-Task: ${input.taskId}`], identity);
  if (commit.code !== 0) throw fail("git commit ist fehlgeschlagen", commit);
  const head = await run(["rev-parse", "HEAD"]);
  const sha = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw fail("Die Commit-ID ist nicht lesbar", head);

  // 4. Push: nur dieser Branch, nur zu dieser URL, Zugangsdaten nur in der Umgebung dieses Prozesses
  const push = await run(
    ["-c", "push.followTags=false", "push", "--porcelain", "--no-verify", "--no-recurse-submodules", input.remoteUrl, `HEAD:refs/heads/${input.branch}`],
    { ...input.auth },
    180_000,
  );
  if (push.code !== 0) throw fail("Der Push ist fehlgeschlagen", push);
  input.log.info("Branch gepusht", { branch: input.branch, commit: sha.slice(0, 12) });
  return withWarnings({ commit: sha });
}
