import { rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SandboxError, excerpt } from "./errors.js";
import type { CommandRunner } from "./runner.js";

const CLONE_TIMEOUT_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 60_000;

/**
 * Erlaubte Formen von `repoUrl`: `https://`, `http://`, `ssh://`, `git://` und `user@host:pfad`.
 * Lokale Pfade und `file://` nur mit `allowLocal` (Tests): Sonst könnte ein Auftrag beliebige
 * Repos vom Rechner des Workers in die Sandbox holen. Transporthelfer wie `ext::` sind nie erlaubt.
 */
/**
 * Wann lokale Repos erlaubt sind: `true` (alle; nur für Tests), eine Liste von Ordnern (nur Repos unter diesen
 * Ordnern, z. B. das Test-Repo, mit dem der Worker beim Start das Image prüft) oder `false`.
 */
export type LocalRepoPolicy = boolean | readonly string[];

export function localReposEnabled(policy: LocalRepoPolicy): boolean {
  return policy === true || (Array.isArray(policy) && policy.length > 0);
}

/** Pfad hinter einer lokalen `repoUrl` (Pfad oder `file://`), sonst `undefined`. */
function localPath(repoUrl: string): string | undefined {
  if (/^file:\/\//i.test(repoUrl)) {
    try {
      return fileURLToPath(repoUrl);
    } catch {
      return undefined;
    }
  }
  return repoUrl;
}

function isWithin(root: string, path: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const r = norm(root);
  const p = norm(path);
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function validateRepoUrl(repoUrl: string, allowLocal: LocalRepoPolicy): void {
  if (typeof repoUrl !== "string" || repoUrl.trim() === "" || repoUrl.length > 2048 || /[\s\u0000-\u001f]/.test(repoUrl)) {
    throw new SandboxError("invalid_input", "repoUrl fehlt oder enthält Leer- oder Steuerzeichen");
  }
  if (repoUrl.startsWith("-")) throw new SandboxError("invalid_input", "repoUrl darf nicht mit - beginnen");
  if (/^[a-z0-9+.-]+::/i.test(repoUrl)) throw new SandboxError("invalid_input", "Transporthelfer (ext::, fd:: …) sind nicht erlaubt");
  if (/^(https?|ssh|git):\/\/[^/]+\/.+/i.test(repoUrl)) return;
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(repoUrl)) return; // git@github.com:owner/repo.git
  if (allowLocal === true) return; // Pfad oder file://
  if (Array.isArray(allowLocal)) {
    const path = localPath(repoUrl);
    // ".." im Pfad ist nie nötig und würde den Ordner verlassen
    if (path !== undefined && !path.split(/[\\/]/).includes("..") && allowLocal.some((root) => isWithin(root, path))) return;
    throw new SandboxError("invalid_input", "repoUrl: lokale Pfade sind nur unter localRepoRoots erlaubt");
  }
  throw new SandboxError("invalid_input", "repoUrl muss https://, http://, ssh://, git:// oder user@host:pfad sein");
}

/** Entfernt Benutzer und Passwort aus http(s)-URLs; alles andere bleibt unverändert. */
export function stripCredentials(repoUrl: string): string {
  if (!/^https?:\/\//i.test(repoUrl)) return repoUrl;
  try {
    const url = new URL(repoUrl);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return repoUrl;
  }
}

/** Branch-Namen dürfen nicht als Option gelesen werden und müssen für Git gültig sein. */
export async function validateBranch(run: CommandRunner, branch: string): Promise<void> {
  if (typeof branch !== "string" || branch === "" || branch.length > 255 || branch.startsWith("-") || branch === "@" || branch.includes("@{") || /[\u0000-\u001f]/.test(branch)) {
    throw new SandboxError("invalid_input", `Ungültiger Branch-Name: ${JSON.stringify(branch).slice(0, 80)}`);
  }
  const result = await run("git", ["check-ref-format", "--branch", branch], { timeoutMs: GIT_TIMEOUT_MS });
  if (result.code !== 0) {
    if (result.code === 127) throw new SandboxError("clone_failed", `git nicht verfügbar: ${excerpt(result.stderr)}`);
    throw new SandboxError("invalid_input", `Ungültiger Branch-Name: ${JSON.stringify(branch).slice(0, 80)}`);
  }
}

export interface CloneOptions {
  repoUrl: string;
  branch: string;
  /** Zielordner; darf noch nicht existieren */
  dir: string;
  /** 0 = vollständiger Klon */
  depth: number;
  allowLocal: LocalRepoPolicy;
  /**
   * Zusätzliche Umgebung nur für die Git-Prozesse des Klons auf dem Host (z. B. `ScmProvider.gitAuth`).
   * Sie kommt nie in den Container, nie in ein Argument, nie in ein Log und wird aus Fehlermeldungen entfernt.
   * Die festen Schutzvariablen (kein Rückfragen, erlaubte Protokolle) lassen sich damit nicht überschreiben.
   */
  gitEnv?: Readonly<Record<string, string>> | undefined;
}

/** Alles, was aus `gitEnv` stammt (Werte, letztes Wort, Base64-Inhalt, Teil nach dem ersten Doppelpunkt), als Liste zum Schwärzen. */
export function secretsOf(env: Readonly<Record<string, string>> | undefined): string[] {
  const secrets = new Set<string>();
  for (const value of Object.values(env ?? {})) {
    if (value.length < 4) continue;
    secrets.add(value);
    const tail = value.trim().split(" ").at(-1) ?? "";
    if (tail.length >= 4) {
      secrets.add(tail);
      const decoded = Buffer.from(tail, "base64").toString("utf8");
      if (/^[ -~]+$/.test(decoded) && decoded.includes(":")) {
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

export interface CloneResult {
  /** Gab es den Branch schon im Remote? Sonst wurde er neu vom Standard-Branch aus angelegt. */
  branchExisted: boolean;
}

/**
 * Klont das Repo auf dem Rechner des Workers in einen eigenen Ordner und stellt den Branch ein.
 *
 * Jeder Lauf bekommt einen eigenständigen Klon statt eines `git worktree`: Ein Worktree teilt sich
 * Objektspeicher und Refs mit einem gemeinsamen Repo, das dann (für Commits) in den Container
 * eingehängt werden müsste, und ein Lauf könnte die Läufe der anderen beschädigen. Der Klon ist in
 * sich geschlossen, funktioniert im Container ohne Pfadumschreiben und lässt sich einfach löschen.
 *
 * Zugangsdaten in `repoUrl` (z. B. aus `ScmProvider.cloneUrl`) werden nur für den Klon benutzt und
 * danach aus der Remote-URL entfernt, damit sie nicht im Container liegen. Git läuft ohne Rückfragen,
 * ohne Vorlagen-Hooks, ohne `ext::`-Transport.
 */
export async function cloneRepo(run: CommandRunner, options: CloneOptions): Promise<CloneResult> {
  validateRepoUrl(options.repoUrl, options.allowLocal);
  await validateBranch(run, options.branch);

  const secrets = secretsOf(options.gitEnv);
  const env = {
    ...(options.gitEnv ?? {}),
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_ALLOW_PROTOCOL: localReposEnabled(options.allowLocal) ? "https:http:ssh:git:file" : "https:http:ssh:git",
  };
  const git = async (args: string[], timeoutMs = GIT_TIMEOUT_MS, cwd?: string) =>
    run("git", args, { env, timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  const fail = (what: string, stderr: string): SandboxError =>
    new SandboxError("clone_failed", `${what}: ${scrubSecrets(excerpt(scrubSecrets(stderr, secrets)), secrets)}`);

  try {
    const depthArgs = options.depth > 0 ? ["--depth", String(options.depth), "--no-single-branch"] : [];
    const clone = await git(
      [
        "-c", "protocol.ext.allow=never",
        "clone", "--quiet", "--template=",
        // Zeilenenden wie im Repo: Der Klon wird im Linux-Container benutzt. Mit core.autocrlf=true
        // (Standard von Git für Windows) sähe Git im Container sonst jede Textdatei als geändert.
        // --config gilt schon für den Checkout beim Klonen und bleibt im Klon gespeichert.
        "--config", "core.autocrlf=false", "--config", "core.eol=lf",
        ...depthArgs, "--", options.repoUrl, options.dir,
      ],
      CLONE_TIMEOUT_MS,
    );
    if (clone.code !== 0) throw fail("Klonen fehlgeschlagen", clone.stderr || clone.stdout);

    const inRepo = (args: string[]) => git(["-C", options.dir, ...args]);
    const remoteRef = `refs/remotes/origin/${options.branch}`;
    const exists = (await inRepo(["rev-parse", "--verify", "--quiet", `${remoteRef}^{commit}`])).code === 0;
    const checkout = exists
      ? await inRepo(["checkout", "--quiet", "-B", options.branch, `origin/${options.branch}`])
      : await inRepo(["checkout", "--quiet", "-b", options.branch]);
    if (checkout.code !== 0) throw fail(`Branch ${options.branch} konnte nicht ausgecheckt werden`, checkout.stderr);

    const clean = stripCredentials(options.repoUrl);
    if (clean !== options.repoUrl) {
      const setUrl = await inRepo(["remote", "set-url", "origin", clean]);
      if (setUrl.code !== 0) throw fail("Remote-URL konnte nicht bereinigt werden", setUrl.stderr);
    }
    return { branchExisted: exists };
  } catch (error) {
    await rm(options.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    throw error;
  }
}
