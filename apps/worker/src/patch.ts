import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@quine/plugin-sdk";
import { SAFE_GIT_ARGS, assertCloneConfig, baseGitEnv, excludeWorkDir, runGit, secretsOf, type GitRunner } from "./push.js";

/**
 * Patch eines gescheiterten Builds (Entscheidung 0019, Baustein A, Punkte 1–2).
 *
 * Läuft auf dem Host im Klon der Sandbox, den der Agent beschrieben hat und dem deshalb nichts zu trauen ist: nur Git-Befehle mit
 * `SAFE_GIT_ARGS`, eigener Umgebung, geprüfter Konfiguration (wie beim Push), `--no-ext-diff --no-textconv`, ohne Attributdatei des Benutzers.
 * Der echte Index des Klons bleibt unberührt: `git add -A` läuft auf einem Index in einer temporären Datei.
 * Bekannte Secret-Werte (`ScmProvider.gitAuth`) im Patch führen dazu, dass er verworfen wird.
 */

export type PatchResult =
  /** Keine Änderungen gegenüber dem Standard-Branch */
  | { kind: "none" }
  | { kind: "ok"; data: Buffer }
  /** Größer als `maxBytes` (`bytes` ist dann mindestens die Grenze) */
  | { kind: "too-large"; bytes: number }
  /** Enthält einen bekannten Secret-Wert */
  | { kind: "secret" }
  /** `refs/remotes/origin/HEAD` fehlt: Es gibt keine Basis */
  | { kind: "no-base" };

export interface BufferResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  /** Die Ausgabe hat `maxBuffer` überschritten */
  overflow: boolean;
}

/** Wie `GitRunner`, aber mit Byte-genauer Ausgabe (Binärdaten im Patch dürfen nicht über UTF-8 laufen). */
export type GitBufferRunner = (args: readonly string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number; maxBuffer: number }) => Promise<BufferResult>;

export const runGitBuffer: GitBufferRunner = (args, { cwd, env, timeoutMs, maxBuffer }) =>
  new Promise((resolve) => {
    execFile("git", [...args], { cwd, env: env as NodeJS.ProcessEnv, timeout: timeoutMs, windowsHide: true, maxBuffer, encoding: "buffer" }, (error, stdout, stderr) => {
      if (error === null) return resolve({ code: 0, stdout, stderr: stderr.toString("utf8"), overflow: false });
      const e = error as { code?: unknown; killed?: boolean };
      const overflow = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const code = typeof e.code === "number" ? e.code : e.killed === true ? 124 : 127;
      resolve({ code, stdout: overflow ? Buffer.alloc(0) : stdout, stderr: stderr.length > 0 ? stderr.toString("utf8") : error.message, overflow });
    });
  });

export interface CreatePatchInput {
  /** Klon auf dem Host */
  dir: string;
  /** Zugangsdaten des Jobs: Werte darin dürfen nicht im Patch stehen */
  auth: Readonly<Record<string, string>>;
  git?: GitRunner;
  gitBuffer?: GitBufferRunner;
  maxBytes: number;
  log: Logger;
}

const BASE = "refs/remotes/origin/HEAD";
/** Alles unter `.quine/` gehört dem Worker (Plan, Notizen) und kommt nie in einen Patch. */
const EXCLUDE_QUINE = [":(exclude).quine"];
/** Zusatz zu `maxBytes` für `maxBuffer`: Ein Puffer knapp über der Grenze genügt, um „zu groß“ sicher zu erkennen. */
const BUFFER_SLACK = 1024 * 1024;
const NULL_FILE = process.platform === "win32" ? "NUL" : "/dev/null";

export async function createPatch(input: CreatePatchInput): Promise<PatchResult> {
  const git = input.git ?? runGit;
  const gitBuffer = input.gitBuffer ?? runGitBuffer;
  const safe = [...SAFE_GIT_ARGS, "-c", `core.attributesFile=${NULL_FILE}`];
  const text = (args: string[], extra: Record<string, string> = {}): ReturnType<GitRunner> =>
    git([...safe, ...args], { cwd: input.dir, env: { ...baseGitEnv(), ...extra }, timeoutMs: 60_000 });
  const binary = (args: string[], extra: Record<string, string> = {}): Promise<BufferResult> =>
    gitBuffer([...safe, ...args], { cwd: input.dir, env: { ...baseGitEnv(), ...extra }, timeoutMs: 120_000, maxBuffer: input.maxBytes + BUFFER_SLACK });
  const failed = (what: string, code: number): Error => new Error(`${what} (Code ${code})`);

  await assertCloneConfig(async (args) => text(args), "es wird kein Patch erzeugt");
  excludeWorkDir(input.dir);

  const base = await text(["rev-parse", "--verify", "--quiet", `${BASE}^{commit}`]);
  if (base.code !== 0) return { kind: "no-base" };
  const ahead = await text(["rev-list", "--count", `${BASE}..HEAD`]);
  if (ahead.code !== 0) throw failed("git rev-list ist fehlgeschlagen", ahead.code);
  const commits = Number(ahead.stdout.trim()) > 0;

  const parts: Buffer[] = [];
  let total = 0;
  const tooLarge = (): PatchResult => ({ kind: "too-large", bytes: Math.max(total, input.maxBytes + 1) });

  if (commits) {
    const mail = await binary(["format-patch", "--stdout", "--binary", "--no-ext-diff", "--no-textconv", `${BASE}..HEAD`, "--", ".", ...EXCLUDE_QUINE]);
    if (mail.overflow) return tooLarge();
    if (mail.code !== 0) throw failed("git format-patch ist fehlgeschlagen", mail.code);
    parts.push(mail.stdout);
    total += mail.stdout.length;
  }

  // Offene Änderungen: Index in einer temporären Datei, der echte Index des Klons bleibt unverändert.
  const tmp = await mkdtemp(join(tmpdir(), "quine-patch-"));
  try {
    const index = { GIT_INDEX_FILE: join(tmp, "index") };
    const seed = await text(["read-tree", "HEAD"], index);
    if (seed.code !== 0) throw failed("git read-tree ist fehlgeschlagen", seed.code);
    // Ohne Pathspec-Ausschluss: `.quine/` steht in `.git/info/exclude` (excludeWorkDir); ein Ausschluss zusätzlich ließe `git add` scheitern.
    const add = await text(["add", "-A"], index);
    if (add.code !== 0) throw failed("git add ist fehlgeschlagen", add.code);
    const diff = await binary(["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--", ".", ...EXCLUDE_QUINE], index);
    if (diff.overflow) return tooLarge();
    if (diff.code !== 0) throw failed("git diff ist fehlgeschlagen", diff.code);
    if (diff.stdout.length > 0) {
      // Nach Commits als eigene Nachricht, damit `git am` die ganze Datei anwenden kann; sonst reiner Diff für `git apply`.
      const piece = commits ? Buffer.concat([Buffer.from(MAIL_HEADER), diff.stdout]) : diff.stdout;
      parts.push(piece);
      total += piece.length;
    }
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }

  if (total === 0) return { kind: "none" };
  if (total > input.maxBytes) return tooLarge();
  const data = Buffer.concat(parts);
  for (const secret of secretsOf(input.auth)) {
    if (data.includes(secret)) {
      input.log.warn("Der Patch enthält einen bekannten Secret-Wert und wird verworfen", { bytes: data.length });
      return { kind: "secret" };
    }
  }
  return { kind: "ok", data };
}

/** Kopf einer Nachricht (mbox) für die offenen Änderungen nach den Commits. */
const MAIL_HEADER = [
  "From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001",
  "From: Quine <quine@localhost>",
  "Date: Mon, 1 Jan 2001 00:00:00 +0000",
  "Subject: [PATCH] Nicht committete Änderungen",
  "",
  "Änderungen im Klon, die der Lauf nicht mehr committet hat.",
  "",
  "---",
  "",
].join("\n");
