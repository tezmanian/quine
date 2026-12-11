import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Logger, Project, ScmProvider } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import { scrubText } from "./mcp/limits.js";

/**
 * Lesender Zugriff auf `inbox/` im Standard-Branch eines Projekts (MCP-Werkzeug `list_inbox`, Entscheidung 0032). Der Server ruft
 * dafür Git selbst auf, nur lesend: `git ls-remote --symref`, ein flacher Fetch ohne Blobs, `ls-tree`, `cat-file`. Kein Push, keine
 * Schreiboperation auf das Repo. Zugangsdaten kommen allein aus `ScmProvider.gitAuth` als Umgebung des Prozesses, nie als URL oder
 * Argument; Fehlertexte von Git sind vor der Ausgabe maskiert. Das temporäre Verzeichnis liegt unter dem Datenordner und wird
 * immer gelöscht (auch bei Fehler oder Zeitüberschreitung).
 */

export interface InboxFile {
  name: string;
  size: number;
  /** Inhalt; `null`, wenn die Datei größer als das Limit ist */
  content: string | null;
}

export interface InboxScm {
  scm: Pick<ScmProvider, "cloneUrl" | "gitAuth">;
  defaultBase: string;
}

export interface InboxReaderOptions {
  dataDir: string;
  log: Logger;
  /** SCM-Plugin eines Projekts (`ScmRegistry.get`) */
  scmFor: (pluginName: string) => InboxScm | undefined;
  /** Git-Programm und vorangestellte Argumente; nur für Tests änderbar */
  gitPrefix?: string[];
  gitBin?: string;
  timeoutMs?: number;
  maxFileBytes?: number;
  maxFiles?: number;
  cacheMs?: number;
  now?: () => number;
}

export const INBOX_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.md$/;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

const unavailable = (message: string): ApiError => new ApiError(503, "inbox_unavailable", message);

export const isInboxFileName = (name: string): boolean => INBOX_FILE_PATTERN.test(name) && !name.includes("..");

const validBranch = (name: string): boolean => BRANCH_PATTERN.test(name) && !name.includes("..") && !name.endsWith("/") && !name.endsWith(".lock");

export class InboxReader {
  private readonly gitBin: string;
  private readonly gitPrefix: string[];
  private readonly timeoutMs: number;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; repoUrl: string; files: InboxFile[] }>();
  private readonly inflight = new Map<string, Promise<InboxFile[]>>();

  constructor(private readonly options: InboxReaderOptions) {
    this.gitBin = options.gitBin ?? "git";
    this.gitPrefix = options.gitPrefix ?? [];
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxFileBytes = options.maxFileBytes ?? 100_000;
    this.maxFiles = options.maxFiles ?? 200;
    this.cacheMs = options.cacheMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  /** Dateien (Name, Größe, Inhalt) aus `inbox/`, nach Name sortiert. Je Projekt höchstens ein Abruf gleichzeitig, 60 s zwischengespeichert. */
  async files(project: Pick<Project, "id" | "repoUrl" | "scmPlugin">): Promise<InboxFile[]> {
    const cached = this.cache.get(project.id);
    if (cached && cached.repoUrl === project.repoUrl && this.now() - cached.at < this.cacheMs) return cached.files;
    const running = this.inflight.get(project.id);
    if (running) return running;
    const job = this.load(project)
      .then((files) => {
        this.cache.set(project.id, { at: this.now(), repoUrl: project.repoUrl, files });
        return files;
      })
      .finally(() => this.inflight.delete(project.id));
    this.inflight.set(project.id, job);
    return job;
  }

  private async load(project: Pick<Project, "id" | "repoUrl" | "scmPlugin">): Promise<InboxFile[]> {
    const entry = this.options.scmFor(project.scmPlugin);
    if (!entry) throw unavailable(`SCM-Plugin ${project.scmPlugin} ist nicht geladen`);
    let secrets: string[] = [];
    let tmp: string | undefined;
    try {
      const cloneUrl = await entry.scm.cloneUrl(project.repoUrl);
      const auth = (await entry.scm.gitAuth(project.repoUrl)).env;
      secrets = secretsOf(auth);
      await mkdir(this.options.dataDir, { recursive: true });
      tmp = await mkdtemp(join(this.options.dataDir, "inbox-tmp-"));
      const env: Record<string, string> = { ...auth, GIT_TERMINAL_PROMPT: "0", PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: tmp, LC_ALL: "C" };
      const git = (args: string[], max = 1_000_000): Promise<string> => this.git(args, tmp as string, env, max);

      let branch = entry.defaultBase;
      try {
        const head = await git(["ls-remote", "--symref", cloneUrl, "HEAD"]);
        const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head);
        if (m?.[1] !== undefined && validBranch(m[1])) branch = m[1];
      } catch {
        // Rückfall: defaultBase; der Fetch meldet, wenn auch das nicht geht
      }
      if (!validBranch(branch)) throw unavailable("Der Standard-Branch hat keinen gültigen Namen");

      await git(["init", "--quiet"]);
      await git(["fetch", "--quiet", "--depth=1", "--filter=blob:none", "--no-tags", "--no-write-fetch-head", cloneUrl, `+refs/heads/${branch}:refs/remotes/inbox/head`]);
      const listing = await git(["ls-tree", "-l", "-z", "refs/remotes/inbox/head", "inbox/"]);
      const files: InboxFile[] = [];
      for (const row of listing.split("\0")) {
        const m = /^(\d{6}) blob ([0-9a-f]{40,64}) +(\d+)\t(.+)$/s.exec(row);
        if (!m) continue; // Verzeichnisse, Untermodule und Ungültiges
        const [, mode, sha, sizeText, path] = m;
        if (mode !== "100644" && mode !== "100755") continue; // keine Symlinks
        if (path === undefined || !path.startsWith("inbox/")) continue;
        const name = path.slice("inbox/".length);
        if (!isInboxFileName(name) || sha === undefined) continue;
        if (files.length >= this.maxFiles) break;
        const size = Number(sizeText);
        const content = size > this.maxFileBytes ? null : await git(["cat-file", "blob", sha], this.maxFileBytes + 1024);
        files.push({ name, size, content });
      }
      return files.sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (error instanceof ApiError) throw error;
      this.options.log.warn("inbox/ konnte nicht gelesen werden", { project: project.id, error: this.mask(error, secrets) });
      throw unavailable(`inbox/ konnte nicht gelesen werden (${this.mask(error, secrets)})`);
    } finally {
      if (tmp !== undefined) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private mask(error: unknown, secrets: readonly string[]): string {
    const text = error instanceof Error ? ((error as { stderr?: string }).stderr || error.message) : String(error);
    const line = text.split("\n").find((l) => l.trim() !== "") ?? "unbekannter Fehler";
    return scrubText(line, secrets).slice(0, 300);
  }

  private git(args: string[], cwd: string, env: Record<string, string>, maxBuffer: number): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.gitBin, [...this.gitPrefix, ...args], { cwd, env: env as NodeJS.ProcessEnv, timeout: this.timeoutMs, killSignal: "SIGKILL", maxBuffer, encoding: "utf8" }, (error, stdout, stderr) => {
        if (error) {
          const killed = (error as { killed?: boolean }).killed === true;
          reject(Object.assign(new Error(killed ? "Zeitlimit überschritten" : error.message), { stderr: killed ? "" : stderr }));
        } else resolve(stdout);
      });
    });
  }
}

/** Werte, die nie in Fehlertexten stehen dürfen: ganze Werte und ihre Teile (z. B. der Teil nach `Authorization: basic`). */
function secretsOf(env: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const value of Object.values(env)) {
    out.add(value);
    for (const part of value.split(/[\s:]+/)) if (part.length >= 8) out.add(part);
  }
  return [...out];
}
