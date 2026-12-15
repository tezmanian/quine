import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@quine/plugin-sdk";
import { buildCiHold, isCiPath, type CiHold } from "./ci-files.js";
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
  /** Zurückgehaltene CI-Dateien (Entscheidung 0045), wenn der Lauf nur daran scheiterte (nichts anderes zu committen) */
  ciHeld?: CiHold;
  constructor(message: string) {
    super(message);
    this.name = "PushError";
  }
}

/**
 * Der Hoster hat den Push abgelehnt, weil der Branch inzwischen neuere Commits hat, die der Klon nicht kennt (`fetch first`,
 * `non-fast-forward`, `stale info`). Der Lauf ist dann überholt: kein Force, kein Rebase. Jede andere Ablehnung bleibt ein `PushError`.
 */
export class PushRejectedError extends PushError {
  constructor(message: string) {
    super(message);
    this.name = "PushRejectedError";
  }
}

/** Marker der Ablehnung wegen eines bewegten Branches (Ausgabe von `git push`, `LC_ALL=C`); `[remote rejected]` (Hook, Berechtigung) zählt nicht. */
const MOVED_RE = /\[rejected\]\s*\((fetch first|non-fast-forward|stale info)\)/;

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
  /**
   * Commit, auf dem der Klon vor dem Start des Agents stand (HEAD; `origin/<Branch>` bzw. bei neuem Branch `origin/HEAD`). Der Worker
   * hält ihn vor dem Agent fest: Aus dem Klon darf er nicht gelesen werden, der Agent kann dessen Referenzen verbiegen.
   */
  startSha: string;
  /** Commit des Standard-Branches (`refs/remotes/origin/HEAD`), ebenfalls vor dem Agent festgehalten: Basis der Secret-Prüfung */
  defaultSha: string;
  /**
   * Ausnahme zu 0026 (Entscheidung 0027, Baustein A): genau ein Merge-Commit ist erlaubt, wenn sein erster Elternteil `startSha` und sein
   * zweiter `targetSha` ist (vom Worker geholter Kopf des Ziel-Branches, vor dem Agent festgehalten). Jeder andere Merge wird abgelehnt.
   * Die Commits des Ziel-Branches (`targetSha` und davor) gelten als schon veröffentlicht und werden einzeln nicht geprüft; der Merge selbst
   * wird über alle Änderungen gegenüber dem ersten Elternteil auf Secrets geprüft.
   */
  allowedMerge?: { targetSha: string };
  /**
   * `ci.allowChanges` des Projekts (Entscheidung 0045). Nur `true` lässt Änderungen an CI-Dateien (`.github/workflows/**`, `.gitlab-ci.yml`,
   * `.gitlab/ci/**`) durch; alles andere (auch fehlend) hält sie zurück: Der Worker stellt sie auf den Stand der Basis zurück (`startSha`,
   * bei erlaubtem Merge `targetSha`), der Diff geht als Vorschlag ins Ergebnis (`ciHeld`).
   */
  allowCiChanges?: boolean;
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

/**
 * `.quine/` gehört dem Worker (Plan, Notizen) und wird nie committet. `node_modules/` (jede Tiefe) legt `sandbox.setupCommand` an und
 * gehört ebenfalls nie in Zwischensicherung, Merge-Commit oder Push, auch wenn die `.gitignore` des Projekts es nicht nennt (bereits
 * versionierte Dateien bleiben unberührt). Schreibt nur in echte Ordner, nie über Verknüpfungen. */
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
  const lines = current.split(/\r?\n/);
  const missing = [".quine/", "node_modules/"].filter((entry) => !lines.includes(entry));
  if (missing.length > 0) writeFileSync(file, `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`);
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
  /** Hinweise ohne Abbruch (z. B. abweichende Identität von Commits): ins Live-Log */
  notices?: string[];
  /** Es gab keine übrigen Änderungen, aber Commits des Agents: Sie wurden geprüft und gepusht */
  agentCommits?: boolean;
  /** Zurückgehaltene CI-Dateien (`ci.allowChanges` = off): Vorschlag und vollständiger Diff */
  ciHeld?: CiHold;
}

/** Pfade in Meldungen: gekürzt, ohne Steuerzeichen (Pfade sind keine Secrets, können aber Zeilen vortäuschen). */
const pathLabel = (path: string): string => {
  const clean = path.replace(/[\u0000-\u001f\u007f\u2028\u2029`]/g, "?");
  return clean.length > 100 ? `${clean.slice(0, 99)}…` : clean;
};
const pathList = (paths: readonly string[]): string => `${paths.slice(0, 5).map(pathLabel).join(", ")}${paths.length > 5 ? `, … (${paths.length} Dateien)` : ""}`;

const SHA_RE = /^[0-9a-f]{40,64}$/;
const isQuinePath = (path: string): boolean => {
  const p = path.replace(/^\n+/, "").toLowerCase();
  return p === ".quine" || p.startsWith(".quine/");
};

export async function commitAndPush(input: CommitAndPushInput): Promise<CommitAndPushResult> {
  const git = input.git ?? runGit;
  const gitBuffer = input.gitBuffer ?? runGitBuffer;
  const secrets = secretsOf(input.auth);
  const mode = input.patternMode ?? "block";
  const warnings = new Set<string>();
  const notices: string[] = [];
  // Basis aller Prüfungen: die Commits, die der Worker vor dem Start des Agents festgehalten hat; nie Refs aus dem Klon (der Agent kann sie verbiegen).
  const { startSha, defaultSha } = input;
  if (!SHA_RE.test(startSha) || !SHA_RE.test(defaultSha)) throw new PushError("Die Basis des Branches ist nicht bekannt; es wird nichts gepusht");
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
  let ciHeld: CiHold | undefined;
  const withWarnings = <T extends object>(result: T): T & { warnings?: string[]; notices?: string[]; ciHeld?: CiHold } => {
    for (const n of notices) input.log.warn(n);
    const extra: { warnings?: string[]; notices?: string[]; ciHeld?: CiHold } = {};
    if (ciHeld !== undefined) extra.ciHeld = ciHeld;
    if (warnings.size > 0) {
      for (const w of warnings) input.log.warn(w);
      extra.warnings = [...warnings];
    }
    if (notices.length > 0) extra.notices = [...notices];
    return { ...result, ...extra };
  };
  // Neu aufgenommene Dateien (Status A gegenüber der Basis), die `.gitignore` erfasst: mit `git add -f` aufgenommen oder durch eine
  // geänderte `.gitignore` freigegeben. Geprüft werden die Regeln der Arbeitskopie (`--exclude-standard`) und die `.gitignore` aus HEAD.
  // Bereits versionierte Dateien zählen nicht. Fail closed bei Git-Fehlern.
  const checkIgnored = async (diffArgs: string[]): Promise<void> => {
    const added = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "--diff-filter=A", ...diffArgs]);
    if (added.code !== 0) throw new PushError("Die neuen Dateien sind nicht lesbar; es wird nichts gepusht");
    const addedFiles = new Set(added.stdout.split("\0").filter((f) => f !== "" && !isQuinePath(f)));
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
  const targetSha = input.allowedMerge?.targetSha;
  if (targetSha !== undefined && !SHA_RE.test(targetSha)) throw new PushError("Der Kopf des Ziel-Branches ist nicht bekannt; es wird nichts gepusht");
  /** Revisionen, die aus dem Bereich fallen: bei erlaubtem Merge der Ziel-Branch (schon veröffentlicht) */
  const notTarget = targetSha === undefined ? [] : [`^${targetSha}`];
  const scanCommits = async (): Promise<void> => {
    for (const m of ["--binary", "--text"]) await scan(["format-patch", "--stdout", m, "--no-ext-diff", "--no-textconv", `${defaultSha}..HEAD`, ...notTarget], "Der Verlauf des Branches");
  };
  // format-patch lässt Merge-Commits aus: Ein Secret in der Auflösung einer Konfliktstelle stünde nur im Merge. Deshalb zusätzlich alle
  // Änderungen gegenüber dem ersten Elternteil (Diff, `.quine/`, ignorierte Dateien). Fail closed wie jede andere Prüfung.
  const verifyMerge = async (): Promise<void> => {
    const diffNames = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", startSha, "HEAD"]);
    if (diffNames.code !== 0) throw fail("Die Änderungen des Merges sind nicht lesbar; es wird nichts gepusht", diffNames);
    // `.quine/` darf nur unverändert aus dem Ziel-Branch kommen: Dateien mit gleichem Inhalt wie in targetSha erscheinen im Diff nicht.
    if (targetSha !== undefined) {
      const againstTarget = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", targetSha, "HEAD"]);
      if (againstTarget.code !== 0) throw fail("Die Änderungen des Merges gegenüber dem Ziel-Branch sind nicht lesbar; es wird nichts gepusht", againstTarget);
      const changed = againstTarget.stdout.split("\0").filter(isQuinePath);
      if (changed.length > 0) throw new PushError(`Der Merge enthält Änderungen unter .quine/ gegenüber dem Ziel-Branch (${pathList(changed)}); es wird nichts gepusht`);
    } else if (diffNames.stdout.split("\0").some(isQuinePath)) throw new PushError("Der Merge enthält Dateien unter .quine/; es wird nichts gepusht");
    for (const m of ["--binary", "--text"]) await scan(["diff", m, "--no-ext-diff", "--no-textconv", startSha, "HEAD"], "Der Diff des Merges");
    await checkIgnored([startSha, "HEAD"]);
  };
  const countCommits = async (range: string): Promise<number> => {
    const counted = await run(["rev-list", "--count", range]);
    if (counted.code !== 0) throw fail("Die Commits des Branches sind nicht lesbar", counted);
    return Number(counted.stdout.trim());
  };
  const headCommit = async (): Promise<string> => {
    const head = await run(["rev-parse", "HEAD"]);
    const sha = head.stdout.trim();
    if (head.code !== 0 || !SHA_RE.test(sha)) throw fail("Die Commit-ID ist nicht lesbar", head);
    return sha;
  };
  const filesSince = async (base: string, dots = ""): Promise<string[]> => {
    const diff = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", `${base}${dots}`, ...(dots === "" ? ["HEAD"] : [])]);
    if (diff.code !== 0) throw fail("Die Dateiliste der Commits ist nicht lesbar", diff);
    return diff.stdout.split("\0").filter((f) => f !== "" && !isQuinePath(f));
  };

  // CI-Dateien (Entscheidung 0045): Die Basis ist der Stand, den der Agent nicht verändern darf. Eine Änderung gilt nur dann als eigene, wenn der Pfad
  // von allen erlaubten Ständen abweicht: Startstand und (beim Merge) Kopf des Ziel-Branches; so bleibt unverändert aus main (oder schon auf
  // dem Branch) Stehendes unberührt. Zurückgestellt wird auf den Stand von main (Merge) bzw. den Startstand.
  // Beim Merge zählt zusätzlich der von git selbst zusammengeführte Stand (`merge-tree`): Eine Änderung auf dem Branch plus eine andere auf main
  // ergibt automatisch einen dritten Stand, den nicht der Agent gemacht hat. Bei Konflikt enthält er Markierungen; die Auflösung weicht ab und gilt als eigen.
  const ciBases = targetSha === undefined ? [startSha] : [startSha, targetSha];
  if (targetSha !== undefined) {
    const tree = await run(["merge-tree", "--write-tree", "--no-messages", startSha, targetSha]);
    const oid = tree.stdout.split("\n")[0]?.trim() ?? "";
    if (/^[0-9a-f]{40,64}$/.test(oid)) ciBases.push(oid); // sonst (ältere git-Version): strenger Vergleich nur mit Start und Ziel
  }
  const ciRestoreBase = targetSha ?? startSha;
  const ciChanged = async (against: string, cached: boolean): Promise<Set<string>> => {
    const diff = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", ...(cached ? ["--cached"] : []), against, ...(cached ? [] : ["HEAD"])]);
    if (diff.code !== 0) throw fail("Die CI-Dateien sind nicht prüfbar; es wird nichts gepusht", diff);
    return new Set(diff.stdout.split("\0").filter((f) => f !== "" && isCiPath(f)));
  };
  const ciForeign = async (cached: boolean): Promise<string[]> => {
    let result: Set<string> | undefined;
    for (const base of ciBases) {
      const changed = await ciChanged(base, cached);
      result = result === undefined ? changed : new Set([...result].filter((f) => changed.has(f)));
    }
    return [...(result ?? [])].sort();
  };
  // Nach `git add -A`: eigene Änderungen an CI-Dateien (Arbeitsbaum und Commits des Agents) aus dem Index nehmen. Die Commits des Agents bleiben
  // in der Geschichte (kein Umschreiben); ein weiterer Commit stellt den Stand der Basis wieder her.
  const holdCiFiles = async (): Promise<void> => {
    const paths = await ciForeign(true);
    if (paths.length === 0) return;
    const diff = await run(["--literal-pathspecs", "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", ciRestoreBase, "--", ...paths], {}, 120_000);
    ciHeld = buildCiHold({ files: paths, diff: diff.stdout, secrets: input.secrets, mode, diffUnreadable: diff.code !== 0 });
    for (const path of paths) {
      const inBase = await run(["--literal-pathspecs", "cat-file", "-e", `${ciRestoreBase}:${path}`]);
      const restored = inBase.code === 0 ? await run(["--literal-pathspecs", "checkout", ciRestoreBase, "--", path]) : await run(["--literal-pathspecs", "rm", "-f", "-q", "--ignore-unmatch", "--", path]);
      if (restored.code !== 0) throw fail("Eine CI-Datei konnte nicht zurückgestellt werden; es wird nichts gepusht", restored);
    }
  };
  // Fail closed: Nach dem Zurückstellen darf kein Commit mehr eigene Änderungen an CI-Dateien enthalten (auch nicht bei Umbenennungen oder Sonderfällen).
  const verifyNoCiChanges = async (): Promise<void> => {
    const left = await ciForeign(false);
    if (left.length > 0) throw new PushError(`Die Commits enthalten Änderungen an CI-Dateien (${pathList(left)}), ci.allowChanges ist aus; es wird nichts gepusht`);
  };

  // Prüft alle neuen Commits seit dem Start des Agents (und auf Secrets alle seit dem Standard-Branch), bevor gepusht wird.
  const verifyNewCommits = async (): Promise<void> => {
    const ancestor = await run(["merge-base", "--is-ancestor", startSha, "HEAD"]);
    if (ancestor.code === 1) throw new PushError("Die Basis des Branches wurde verändert (umgeschriebene Geschichte); es wird nichts gepusht");
    if (ancestor.code !== 0) throw fail("Die Basis des Branches ist nicht prüfbar; es wird nichts gepusht", ancestor);
    const merges = await run(["rev-list", "--merges", `${startSha}..HEAD`, ...notTarget]);
    if (merges.code !== 0) throw fail("Die Commits des Branches sind nicht lesbar; es wird nichts gepusht", merges);
    const mergeIds = merges.stdout.split(/\s+/).filter((l) => l !== "");
    let allowed: string | undefined;
    if (mergeIds.length > 0) {
      // Höchstens ein Merge, direkt auf dem Startstand, mit dem Kopf des Ziel-Branches als zweitem Elternteil und sonst keinem.
      const only = mergeIds.length === 1 ? mergeIds[0] : undefined;
      const parents = only === undefined || targetSha === undefined ? undefined : await run(["rev-list", "--parents", "-n", "1", only]);
      const ids = parents?.code === 0 ? parents.stdout.trim().split(/\s+/) : [];
      if (only === undefined || ids.length !== 3 || ids[0] !== only || ids[1] !== startSha || ids[2] !== targetSha) throw new PushError("Der Branch enthält Merge-Commits; es wird nichts gepusht");
      allowed = only;
    }
    const names = await run(["log", "--no-renames", "--name-only", "-z", "--format=", `${startSha}..HEAD`, ...notTarget]);
    if (names.code !== 0) throw fail("Die Dateien der Commits sind nicht lesbar; es wird nichts gepusht", names);
    if (names.stdout.split("\0").some(isQuinePath)) throw new PushError("Ein Commit enthält Dateien unter .quine/; es wird nichts gepusht");
    await scanCommits();
    if (allowed !== undefined) await verifyMerge();
    if (input.allowCiChanges !== true) await verifyNoCiChanges();
    const who = await run(["log", "--format=%an%x1f%ae%x1f%cn%x1f%ce%x1e", `${startSha}..HEAD`, ...notTarget]);
    if (who.code !== 0) throw fail("Die Autoren der Commits sind nicht lesbar; es wird nichts gepusht", who);
    let other = 0;
    for (const entry of who.stdout.split("\x1e")) {
      const [an, ae, cn, ce] = entry.replace(/^\n+/, "").split("\x1f");
      if (an === undefined || ae === undefined) continue;
      if (an !== input.author.name || ae !== input.author.email || cn !== input.author.name || ce !== input.author.email) other++;
    }
    if (other > 0) notices.push(`${other} ${other === 1 ? "Commit hat" : "Commits haben"} eine andere Identität als QUINE_GIT_AUTHOR_NAME/EMAIL (gepusht)`);
  };
  const pushHead = async (sha: string): Promise<void> => {
    // Nur dieser Branch, nur zu dieser URL, Zugangsdaten nur in der Umgebung dieses Prozesses
    const push = await run(
      ["-c", "push.followTags=false", "push", "--porcelain", "--no-verify", "--no-recurse-submodules", input.remoteUrl, `HEAD:refs/heads/${input.branch}`],
      { ...input.auth },
      180_000,
    );
    if (push.code !== 0) {
      const error = fail("Der Push ist fehlgeschlagen", push);
      if (MOVED_RE.test(`${push.stdout}\n${push.stderr}`)) throw new PushRejectedError(error.message);
      throw error;
    }
    input.log.info("Branch gepusht", { branch: input.branch, commit: sha.slice(0, 12) });
  };

  // 1. Konfiguration des Klons: nur das, was `git clone` schreibt.
  await assertCloneConfig(run, "es wird nichts gepusht");

  // 2. .quine/ ausnehmen, alles andere vormerken
  excludeWorkDir(input.dir);
  const add = await run(["add", "-A"]);
  if (add.code !== 0) throw fail("git add ist fehlgeschlagen", add);
  if (input.allowCiChanges !== true) await holdCiFiles();
  const staged = await run(["diff", "--no-ext-diff", "--cached", "--quiet"]);
  if (staged.code === 1) {
    await checkIgnored(["--cached", "HEAD"]);
    // Vor dem Commit: Diff des Index (binärgenau wie in patch.ts), damit nichts mit Secret committet wird.
    for (const m of ["--binary", "--text"]) await scan(["diff", "--cached", m, "--no-ext-diff", "--no-textconv"], "Der Diff der Änderungen");

    // 3. Letzter Commit: Titel der Aufgabe, Leerzeile, Quine-Task
    const title = input.title.replace(/\s+/g, " ").trim().slice(0, 200) || "Änderungen von Quine";
    const identity = {
      GIT_AUTHOR_NAME: input.author.name,
      GIT_AUTHOR_EMAIL: input.author.email,
      GIT_COMMITTER_NAME: input.author.name,
      GIT_COMMITTER_EMAIL: input.author.email,
    };
    const commit = await run(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", title, "-m", `Quine-Task: ${input.taskId}`], identity);
    if (commit.code !== 0) throw fail("git commit ist fehlgeschlagen", commit);
    const sha = await headCommit();
    await verifyNewCommits();
    const files = await filesSince(startSha);
    await pushHead(sha);
    return withWarnings({ commit: sha, files });
  }
  if (staged.code !== 0) throw fail("git diff ist fehlgeschlagen", staged);

  // Keine übrigen Änderungen. Hat der Agent committet, sind seine Commits das Ergebnis.
  if ((await countCommits(`${startSha}..HEAD`)) > 0) {
    const sha = await headCommit();
    await verifyNewCommits();
    const files = await filesSince(startSha);
    if (files.length > 0) {
      if (targetSha === undefined) await checkIgnored([`${defaultSha}...HEAD`]); // mit Merge hat `verifyMerge` schon geprüft
      await pushHead(sha);
      return withWarnings({ commit: sha, files, agentCommits: true });
    }
  }
  // Nichts Neues. Hat der Branch schon eigene Commits (früherer Lauf derselben Aufgabe), gelten diese als Ergebnis.
  // Nur lesende Befehle, ohne externe Diff-Programme (die Konfiguration ist oben geprüft, aber sicher ist sicher).
  const ahead = await run(["rev-list", "--count", `${defaultSha}..HEAD`]);
  if (ahead.code === 0 && Number(ahead.stdout.trim()) > 0) {
    const sha = await headCommit();
    const files = await filesSince(defaultSha, "...HEAD");
    if (files.length > 0) {
      await verifyNewCommits(); // der Server öffnet daraus den PR: auch ohne Push prüfen
      await checkIgnored([`${defaultSha}...HEAD`]);
      input.log.info("Keine neuen Änderungen; der Branch enthält schon Commits eines früheren Laufs", { branch: input.branch, commit: sha.slice(0, 12), files: files.length });
      return withWarnings({ commit: sha, reused: true, files });
    }
  }
  const nothing = new PushError("Der Build hat keine Dateien geändert");
  if (ciHeld !== undefined) nothing.ciHeld = ciHeld;
  throw nothing;
}
