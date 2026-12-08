import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@quine/plugin-sdk";
import { runGitBuffer, type BufferResult, type GitBufferRunner } from "./git-buffer.js";
import { SAFE_GIT_ARGS, assertCloneConfig, baseGitEnv, excludeWorkDir, runGit, type GitRunner } from "./push.js";
import { scanForSecrets, type NamedSecret, type ScanResult, type SecretPatternMode } from "./secrets.js";

export { runGitBuffer, type BufferResult, type GitBufferRunner };

/**
 * Patch eines gescheiterten Builds (Entscheidung 0019, Baustein A, Punkte 1–2).
 *
 * Läuft auf dem Host im Klon der Sandbox, den der Agent beschrieben hat und dem deshalb nichts zu trauen ist: nur Git-Befehle mit
 * `SAFE_GIT_ARGS`, eigener Umgebung, geprüfter Konfiguration (wie beim Push), `--no-ext-diff --no-textconv`, ohne Attributdatei des Benutzers.
 * Der echte Index des Klons bleibt unberührt: `git add -A` läuft auf einem Index in einer temporären Datei.
 * Bekannte Secret-Werte (Git-Zugangsdaten, Secrets der Plugins, Worker-Token; `secrets.ts`) im Patch führen dazu, dass er verworfen wird.
 */

export type PatchResult =
  /** Keine Änderungen gegenüber dem Startstand */
  | { kind: "none" }
  | { kind: "ok"; data: Buffer; /** Hinweise (Muster bei `warn`): nur Namen */ warnings?: string[] }
  /** Größer als `maxBytes` (`bytes` ist dann mindestens die Grenze) */
  | { kind: "too-large"; bytes: number }
  /** Enthält einen bekannten Secret-Wert (alle Formen) oder, bei `block`, ein Secret-Muster */
  | { kind: "secret" }
  /** Der Startstand des Klons (`baseSha`) fehlt oder ist ungültig: Es gibt keine Basis */
  | { kind: "no-base" };

export interface CreatePatchInput {
  /** Klon auf dem Host */
  dir: string;
  /** Startstand des Klons, den der Worker vor dem Agent festgehalten hat; Basis des Patches (nie eine Referenz aus dem Klon) */
  baseSha: string;
  /** Alle bekannten Secrets des Workers (`buildKnownSecrets`): Werte darin dürfen nicht im Patch stehen */
  secrets: readonly NamedSecret[];
  /** Einstellung `secrets.patterns` des Projekts (Standard `block`) */
  patternMode?: SecretPatternMode;
  git?: GitRunner;
  gitBuffer?: GitBufferRunner;
  maxBytes: number;
  log: Logger;
}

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

  if (!/^[0-9a-f]{40,64}$/.test(input.baseSha)) return { kind: "no-base" };
  const BASE = input.baseSha;
  const base = await text(["rev-parse", "--verify", "--quiet", `${BASE}^{commit}`]);
  if (base.code !== 0) return { kind: "no-base" };
  const ahead = await text(["rev-list", "--count", `${BASE}..HEAD`]);
  if (ahead.code !== 0) throw failed("git rev-list ist fehlgeschlagen", ahead.code);
  const commits = Number(ahead.stdout.trim()) > 0;

  const parts: Buffer[] = [];
  const rawParts: Buffer[] = []; // dieselben Änderungen als Rohinhalt, nur für die Secret-Prüfung
  let total = 0;
  const tooLarge = (): PatchResult => ({ kind: "too-large", bytes: Math.max(total, input.maxBytes + 1) });

  if (commits) {
    const mail = await binary(["format-patch", "--stdout", "--binary", "--no-ext-diff", "--no-textconv", `${BASE}..HEAD`, "--", ".", ...EXCLUDE_QUINE]);
    if (mail.overflow) return tooLarge();
    if (mail.code !== 0) throw failed("git format-patch ist fehlgeschlagen", mail.code);
    parts.push(mail.stdout);
    total += mail.stdout.length;
    const rawMail = await binary(["format-patch", "--stdout", "--text", "--no-ext-diff", "--no-textconv", `${BASE}..HEAD`, "--", ".", ...EXCLUDE_QUINE]);
    if (rawMail.overflow) return tooLarge();
    if (rawMail.code !== 0) throw failed("git format-patch ist fehlgeschlagen", rawMail.code);
    rawParts.push(rawMail.stdout);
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
    // `--binary` komprimiert Binärdateien: Rohinhalt zusätzlich mit `--text` prüfen (nur zum Prüfen, nicht Teil des Patches).
    const raw = await binary(["diff", "--cached", "--text", "--no-ext-diff", "--no-textconv", "HEAD", "--", ".", ...EXCLUDE_QUINE], index);
    if (raw.overflow) return tooLarge();
    if (raw.code !== 0) throw failed("git diff ist fehlgeschlagen", raw.code);
    rawParts.push(raw.stdout);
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
  const mode = input.patternMode ?? "block";
  const first = scanForSecrets(data, input.secrets, mode);
  const second: ScanResult = scanForSecrets(Buffer.concat(rawParts), input.secrets, mode);
  const known = first.known ?? second.known;
  if (known !== undefined) {
    input.log.warn("Der Patch enthält ein bekanntes Secret und wird verworfen", { secret: known, bytes: data.length });
    return { kind: "secret" };
  }
  const patterns = [...new Set([...first.patterns, ...second.patterns])];
  if (patterns.length > 0) {
    if (mode === "block") {
      input.log.warn("Der Patch enthält ein Secret-Muster und wird verworfen", { patterns, bytes: data.length });
      return { kind: "secret" };
    }
    const warnings = patterns.map((name) => `Secret-Muster im Patch: ${name} (hochgeladen, weil secrets.patterns = warn)`);
    input.log.warn("Der Patch enthält ein Secret-Muster; er wird trotzdem gesichert", { patterns, bytes: data.length });
    return { kind: "ok", data, warnings };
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
