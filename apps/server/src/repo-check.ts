import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScmProvider } from "@quine/plugin-sdk";
import { scrubText } from "./mcp/limits.js";
import type { ScmEntry } from "./pull-requests.js";

/**
 * Verbindungstest eines Repos (Entscheidung 0039, Baustein C): Ist das Repo mit den Zugangsdaten des SCM-Plugins erreichbar, und
 * gibt es den Basis-Branch? Rein lesend (`git ls-remote --heads`), mit Zeitlimit. Zugangsdaten kommen allein aus
 * `ScmProvider.gitAuth` als Umgebung des Prozesses, nie als URL oder Argument. Die Antwort enthält nur einen kurzen, maskierten Text:
 * keine Zugangsdaten, keine Roh-Fehlertexte von Git mit Token-Mustern. Der Host muss zu den Netzwerk-Hosts des Plugins gehören
 * (dieselbe Prüfung wie beim Anlegen des Projekts), damit der Test kein Werkzeug für beliebige Anfragen wird.
 * Git läuft isoliert: privater Temp-Ordner als cwd und HOME, ohne System- und Benutzer-Konfiguration (`GIT_CONFIG_NOSYSTEM`,
 * `GIT_CONFIG_GLOBAL=/dev/null`); die Zugangsdaten über `GIT_CONFIG_COUNT/KEY/VALUE` wirken weiter.
 */

export const REPO_CHECK_CODES = ["ok", "plugin_missing", "invalid_url", "host_not_allowed", "unreachable", "base_missing", "timeout"] as const;
export type RepoCheckCode = (typeof REPO_CHECK_CODES)[number];

export interface RepoCheckResult {
  id: string;
  ok: boolean;
  code: RepoCheckCode;
  text: string;
}

export interface RepoCheckInput {
  id: string;
  repoUrl: string;
  scmPlugin: string;
  base?: string;
}

/** Führt `git ls-remote` aus (Argumente ohne `git`); Rückgabe: Standardausgabe. Wirft bei Fehler (`killed` = Zeitlimit). */
export type GitRunner = (args: string[], env: Record<string, string>, timeoutMs: number) => Promise<string>;

export interface RepoCheckDeps {
  scmFor: (pluginName: string) => Pick<ScmEntry, "defaultBase"> & { scm: Pick<ScmProvider, "cloneUrl" | "gitAuth"> } | undefined;
  /** Prüfung wie beim Anlegen des Projekts (https, Host aus `permissions.network`); wirft mit Meldung und Code */
  checkRepo: (scmPlugin: string, repoUrl: string) => Promise<void>;
  git?: GitRunner;
  timeoutMs?: number;
}

export const DEFAULT_CHECK_TIMEOUT_MS = 10_000;

export const defaultGit: GitRunner = async (args, env, timeoutMs) => {
  // Privater Ordner (0700) als cwd und HOME: keine Git-Konfiguration aus dem gemeinsamen tmpdir
  const dir = await mkdtemp(join(tmpdir(), "quine-repocheck-"));
  const isolated: Record<string, string> = { ...env, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ASKPASS: "/bin/true" };
  try {
    return await new Promise<string>((resolve, reject) => {
      execFile("git", args, { cwd: dir, env: isolated as NodeJS.ProcessEnv, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1_000_000, encoding: "utf8" }, (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else reject(Object.assign(new Error(error.message), { stderr, killed: (error as { killed?: boolean }).killed === true }));
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const secretsOf = (env: Record<string, string>): string[] => {
  const out = new Set<string>();
  for (const value of Object.values(env)) {
    out.add(value);
    for (const part of value.split(/[\s:]+/)) if (part.length >= 8) out.add(part);
  }
  return [...out];
};

/** Erste Zeile, maskiert und gekürzt */
const safeLine = (text: string, secrets: readonly string[]): string => scrubText((text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim(), secrets).slice(0, 200);

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/** Prüft ein Repo; wirft nie (Fehler werden zum Ergebnis `ok: false`) */
export async function checkRepoConnection(deps: RepoCheckDeps, repo: RepoCheckInput): Promise<RepoCheckResult> {
  const fail = (code: RepoCheckCode, text: string): RepoCheckResult => ({ id: repo.id, ok: false, code, text });
  const entry = deps.scmFor(repo.scmPlugin);
  if (!entry) return fail("plugin_missing", `SCM-Plugin ${repo.scmPlugin} ist nicht geladen`);
  try {
    await deps.checkRepo(repo.scmPlugin, repo.repoUrl);
  } catch (error) {
    const code = (error as { code?: string }).code;
    return fail(code === "repo_host_not_allowed" ? "host_not_allowed" : "invalid_url", safeLine(error instanceof Error ? error.message : String(error), []));
  }
  const base = repo.base !== undefined && repo.base.trim() !== "" ? repo.base.trim() : entry.defaultBase;
  if (!BRANCH.test(base) || base.includes("..")) return fail("base_missing", "Der Basis-Branch hat keinen gültigen Namen");
  let secrets: string[] = [];
  try {
    const cloneUrl = await entry.scm.cloneUrl(repo.repoUrl);
    const auth = (await entry.scm.gitAuth(repo.repoUrl)).env;
    secrets = secretsOf(auth);
    if (/\/\/[^/@]+@/.test(cloneUrl)) secrets.push(cloneUrl);
    const env: Record<string, string> = { ...auth, GIT_TERMINAL_PROMPT: "0", PATH: process.env["PATH"] ?? "/usr/bin:/bin", LC_ALL: "C" };
    const out = await (deps.git ?? defaultGit)(["ls-remote", "--heads", cloneUrl, `refs/heads/${base}`], env, deps.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
    if (!out.split(/\r?\n/).some((l) => l.trim().endsWith(`refs/heads/${base}`))) return fail("base_missing", `Der Branch ${base} existiert nicht`);
    return { id: repo.id, ok: true, code: "ok", text: `Erreichbar, Branch ${base} vorhanden` };
  } catch (error) {
    const e = error as { killed?: boolean; stderr?: string; message?: string };
    if (e.killed === true) return fail("timeout", `Zeitlimit von ${Math.round((deps.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS) / 1000)} s überschritten`);
    return fail("unreachable", safeLine(e.stderr !== undefined && e.stderr.trim() !== "" ? e.stderr : (e.message ?? "Nicht erreichbar"), secrets) || "Nicht erreichbar");
  }
}
