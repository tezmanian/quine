import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@quine/plugin-sdk";
import { runGitBuffer, type BufferResult, type GitBufferRunner } from "./patch.js";
import { SAFE_GIT_ARGS, assertCloneConfig, baseGitEnv, excludeWorkDir, runGit, scrubSecrets, secretsOf, type GitResult, type GitRunner } from "./push.js";
import { authSecrets, mergeSecrets, scanForSecrets, type NamedSecret, type ScanResult, type SecretPatternMode } from "./secrets.js";

/**
 * Zwischenstände eines laufenden Builds sichern und beim nächsten Lauf weitermachen (Entscheidung 0019, Baustein C).
 *
 * - **Sichern:** Der Worker legt auf dem Host einen Commit des ganzen Arbeitsstands an (Index in einer temporären Datei, `.quine/`
 *   ausgenommen; der echte Index, der Arbeitsordner und die Referenzen des Klons bleiben unberührt, bis auf die Referenz
 *   `refs/remotes/origin/quine-wip/<taskId>`, die Git beim Push nebenbei anlegt) und pusht ihn mit
 *   `--force-with-lease` auf `refs/heads/quine-wip/<taskId>`. Eltern des Commits ist der Startstand des Klons.
 * - **Weitermachen:** `restoreSnapshot` wendet den Diff „Eltern → Sicherung“ als nicht committete Änderungen auf den neuen Klon an.
 * - **Aufräumen:** `deleteSnapshotBranch`.
 *
 * **Ausnahme zu Entscheidung 0011 („kein Force“):** Force-Push und Löschen gibt es nur in diesem Modul und nur auf `quine-wip/*`.
 * Der Wächter `assertWipRef` steht vor jedem Befehl mit `--force-with-lease` oder `--delete`. `commitAndPush` bleibt ohne Force.
 *
 * Der Klon wurde vom Agenten beschrieben und ist nicht vertrauenswürdig: dieselben Schutzmaßnahmen wie bei Push und Patch
 * (`SAFE_GIT_ARGS`, geprüfte Konfiguration, leere Attributdatei, `--no-ext-diff --no-textconv`, keine Hooks).
 * Alle Git-Befehle eines Jobs laufen nacheinander über `GitQueue`; nie zwei gleichzeitig.
 */

const NULL_FILE = process.platform === "win32" ? "NUL" : "/dev/null";
const BUFFER_SLACK = 1024 * 1024;
const SHA = /^[0-9a-f]{40,64}$/;
/** Task-IDs sind UUIDs; erlaubt ist bewusst nur ein enger Zeichensatz (nie `/`, `..`, Leerzeichen, `-` am Anfang). */
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const WIP_REF = /^refs\/heads\/quine-wip\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotError";
  }
}

/** Der Push wurde vom Lease abgelehnt: Auf dem Branch liegt ein anderer Stand als der, den dieser Lauf kennt. */
export class LeaseRejectedError extends SnapshotError {
  constructor() {
    super("Der Sicherungs-Branch enthält einen anderen Stand als erwartet (Lease abgelehnt); es wird nichts überschrieben");
    this.name = "LeaseRejectedError";
  }
}

/** Ref des Sicherungs-Branches einer Aufgabe. Wirft bei ungültiger Task-ID. */
export function wipRef(taskId: string): string {
  if (!TASK_ID.test(taskId)) throw new SnapshotError("Ungültige Task-ID für den Sicherungs-Branch");
  return assertWipRef(`refs/heads/quine-wip/${taskId}`);
}

/**
 * Wächter für alles mit Force oder `--delete`: nur `refs/heads/quine-wip/<gültige-id>`. Alles andere (`quine/<id>`, `main`, Tags,
 * verschachtelte Namen, Zusätze wie `+` oder Leerzeichen) wirft.
 */
export function assertWipRef(ref: string): string {
  if (typeof ref !== "string" || !WIP_REF.test(ref)) throw new SnapshotError("Force-Push und Löschen sind nur auf refs/heads/quine-wip/<Task-ID> erlaubt");
  return ref;
}

/** `--force-with-lease` immer mit explizitem Erwartungswert (leer = der Branch darf nicht existieren), nie blankes `--force`. */
function leaseArg(ref: string, expected: string): string {
  assertWipRef(ref);
  if (expected !== "" && !SHA.test(expected)) throw new SnapshotError("Ungültiger Erwartungswert für das Lease");
  return `--force-with-lease=${ref}:${expected}`;
}

/** Führt Aufträge nacheinander aus (ein Git-Befehl je Job zur Zeit). Ein Fehler eines Auftrags hält die Warteschlange nicht an. */
export class GitQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

interface Runners {
  git?: GitRunner | undefined;
  gitBuffer?: GitBufferRunner | undefined;
}

/** Alle bekannten Secrets des Workers (`buildKnownSecrets` plus Zugangsdaten): Treffer verhindern die Sicherung. */
interface KnownSecrets {
  secrets?: readonly NamedSecret[] | undefined;
}

/** Zum Prüfen: Zugangsdaten und alle bekannten Secrets, je mit allen Formen (`secrets.ts`). */
function namedSecrets(auth: Readonly<Record<string, string>>, known: readonly NamedSecret[] | undefined): NamedSecret[] {
  return mergeSecrets(authSecrets(auth), known ?? []);
}

/** Werte zum Schwärzen von Meldungen: Zugangsdaten (`secretsOf`, auch kurze) plus alle Formen aller bekannten Secrets. */
function secretValues(auth: Readonly<Record<string, string>>, known: readonly NamedSecret[] | undefined): string[] {
  return [...new Set([...secretsOf(auth), ...namedSecrets(auth, known).flatMap((s) => s.values)])];
}

interface Ctx {
  text(args: string[], extra?: Record<string, string>, timeoutMs?: number): Promise<GitResult>;
  binary(args: string[], extra?: Record<string, string>, maxBuffer?: number): Promise<BufferResult>;
  secrets: string[];
  fail(what: string, result?: GitResult): SnapshotError;
}

function context(dir: string, auth: Readonly<Record<string, string>>, runners: Runners & KnownSecrets, maxBuffer = 16 * 1024 * 1024): Ctx {
  const git = runners.git ?? runGit;
  const gitBuffer = runners.gitBuffer ?? runGitBuffer;
  const safe = [...SAFE_GIT_ARGS, "-c", `core.attributesFile=${NULL_FILE}`];
  const secrets = secretValues(auth, runners.secrets);
  const firstLine = (text: string): string => (text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "").slice(0, 300);
  return {
    secrets,
    text: (args, extra = {}, timeoutMs = 60_000) => git([...safe, ...args], { cwd: dir, env: { ...baseGitEnv(), ...extra }, timeoutMs }),
    binary: (args, extra = {}, max = maxBuffer) => gitBuffer([...safe, ...args], { cwd: dir, env: { ...baseGitEnv(), ...extra }, timeoutMs: 120_000, maxBuffer: max }),
    fail: (what, result) => new SnapshotError(`${what}${result ? `: ${scrubSecrets(firstLine(result.stderr) || firstLine(result.stdout) || `Code ${result.code}`, secrets)}` : ""}`),
  };
}

// ---- Sicherung anlegen ------------------------------------------------------

export type SnapshotResult =
  /** Keine Änderung seit der letzten Sicherung (oder gegenüber dem Startstand): nichts zu tun */
  | { kind: "none" }
  | { kind: "ok"; commit: string; tree: string; /** Hinweise (Muster bei `warn`): nur Namen */ warnings?: string[] }
  /** Diff zum Startstand größer als `maxBytes`; `tree` merkt sich der Aufrufer, um nicht jedes Mal neu zu prüfen */
  | { kind: "too-large"; bytes: number; tree: string }
  | { kind: "secret"; tree: string }
  /** Der Startstand ist im Klon nicht (mehr) vorhanden */
  | { kind: "no-base" };

export interface CreateSnapshotInput extends Runners, KnownSecrets {
  /** Klon auf dem Host */
  dir: string;
  auth: Readonly<Record<string, string>>;
  taskId: string;
  /** Startstand des Klons (Commit, auf dem die Sandbox angelegt wurde): Eltern der Sicherung */
  base: string;
  /** Tree-Hashes, für die es nichts mehr zu tun gibt (zuletzt gesichert, oder abgelehnt als zu groß bzw. mit Secret) */
  skipTrees: readonly string[];
  maxBytes: number;
  /** Einstellung `secrets.patterns` des Projekts (Standard `block`) */
  patternMode?: SecretPatternMode;
  author: { name: string; email: string };
  log: Logger;
}

/**
 * Legt den Commit des Arbeitsstands an (noch ohne Push). Der Tree ist der ganze Arbeitsstand (auch eigene Commits des Agents),
 * der Elternteil der Startstand: So lässt sich der Stand später unabhängig vom aktuellen HEAD anwenden.
 */
export async function createSnapshot(input: CreateSnapshotInput): Promise<SnapshotResult> {
  if (!SHA.test(input.base)) return { kind: "no-base" };
  const c = context(input.dir, input.auth, input, input.maxBytes + BUFFER_SLACK);
  await assertCloneConfig(async (args) => c.text(args), "es wird nichts gesichert");
  excludeWorkDir(input.dir);

  const base = await c.text(["rev-parse", "--verify", "--quiet", `${input.base}^{commit}`]);
  if (base.code !== 0) return { kind: "no-base" };

  const tmp = await mkdtemp(join(tmpdir(), "quine-snapshot-"));
  try {
    const index = { GIT_INDEX_FILE: join(tmp, "index") };
    const seed = await c.text(["read-tree", "HEAD"], index);
    if (seed.code !== 0) throw c.fail("git read-tree ist fehlgeschlagen", seed);
    // `.quine/` steht in `.git/info/exclude` (excludeWorkDir); ein Pathspec-Ausschluss zusätzlich ließe `git add` scheitern.
    const add = await c.text(["add", "-A"], index);
    if (add.code !== 0) throw c.fail("git add ist fehlgeschlagen", add);
    const written = await c.text(["write-tree"], index);
    const tree = written.stdout.trim();
    if (written.code !== 0 || !SHA.test(tree)) throw c.fail("git write-tree ist fehlgeschlagen", written);

    if (input.skipTrees.includes(tree)) return { kind: "none" };
    const baseTree = await c.text(["rev-parse", "--verify", `${input.base}^{tree}`]);
    if (baseTree.code === 0 && baseTree.stdout.trim() === tree) return { kind: "none" }; // gleich dem Startstand

    // Größe und Secrets: am Diff zum Startstand, das ist, was später im Remote dazukommt.
    const diff = await c.binary(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", input.base, tree]);
    if (diff.overflow || diff.stdout.length > input.maxBytes) return { kind: "too-large", bytes: Math.max(diff.stdout.length, input.maxBytes + 1), tree };
    if (diff.code !== 0) throw c.fail("git diff ist fehlgeschlagen", { code: diff.code, stdout: "", stderr: diff.stderr });
    const mode = input.patternMode ?? "block";
    const known = namedSecrets(input.auth, input.secrets);
    const first: ScanResult = scanForSecrets(diff.stdout, known, mode);
    if (first.known !== undefined) {
      input.log.warn("Der Zwischenstand enthält einen bekannten Secret-Wert und wird nicht gesichert", { secret: first.known, bytes: diff.stdout.length });
      return { kind: "secret", tree };
    }
    // `--binary` komprimiert Binärdateien: Rohinhalt zusätzlich mit `--text` prüfen (fail closed wie beim Push).
    const raw = await c.binary(["diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", input.base, tree]);
    if (raw.overflow) return { kind: "too-large", bytes: Math.max(raw.stdout.length, input.maxBytes + 1), tree };
    if (raw.code !== 0) throw c.fail("git diff ist fehlgeschlagen", { code: raw.code, stdout: "", stderr: raw.stderr });
    const second = scanForSecrets(raw.stdout, known, mode);
    if (second.known !== undefined) {
      input.log.warn("Der Zwischenstand enthält einen bekannten Secret-Wert und wird nicht gesichert", { secret: second.known, bytes: raw.stdout.length });
      return { kind: "secret", tree };
    }
    const patterns = [...new Set([...first.patterns, ...second.patterns])];
    if (patterns.length > 0 && mode === "block") {
      input.log.warn("Der Zwischenstand enthält ein Secret-Muster und wird nicht gesichert", { patterns, bytes: raw.stdout.length });
      return { kind: "secret", tree };
    }
    const warnings = patterns.map((name) => `Secret-Muster im Zwischenstand: ${name} (gesichert, weil secrets.patterns = warn)`);

    const identity = {
      GIT_AUTHOR_NAME: input.author.name,
      GIT_AUTHOR_EMAIL: input.author.email,
      GIT_COMMITTER_NAME: input.author.name,
      GIT_COMMITTER_EMAIL: input.author.email,
    };
    const commit = await c.text(["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", input.base, "-m", "Zwischenstand", "-m", `Quine-Task: ${input.taskId}`], identity);
    const sha = commit.stdout.trim();
    if (commit.code !== 0 || !SHA.test(sha)) throw c.fail("git commit-tree ist fehlgeschlagen", commit);
    return warnings.length > 0 ? { kind: "ok", commit: sha, tree, warnings } : { kind: "ok", commit: sha, tree };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---- Push und Löschen (die einzigen Stellen mit Force und --delete) --------------

export interface PushSnapshotInput extends Runners {
  dir: string;
  /** URL ohne Zugangsdaten (`ScmProvider.cloneUrl`) */
  remoteUrl: string;
  auth: Readonly<Record<string, string>>;
  taskId: string;
  commit: string;
  /** Stand, den dieser Lauf zuletzt kannte: leer vor dem ersten Push, sonst der übernommene oder zuletzt selbst gepushte Commit */
  expected: string;
}

/** Pusht `commit` auf `quine-wip/<taskId>` mit `--force-with-lease=<ref>:<expected>`. Wirft `LeaseRejectedError`, wenn der Stand abweicht. */
export async function pushSnapshot(input: PushSnapshotInput): Promise<void> {
  const ref = wipRef(input.taskId);
  if (!SHA.test(input.commit)) throw new SnapshotError("Ungültige Commit-ID");
  const lease = leaseArg(ref, input.expected);
  const c = context(input.dir, input.auth, input);
  await assertCloneConfig(async (args) => c.text(args), "es wird nichts gesichert");
  const push = await c.text(
    ["-c", "push.followTags=false", "push", "--porcelain", "--no-verify", "--no-recurse-submodules", lease, input.remoteUrl, `${input.commit}:${ref}`],
    { ...input.auth },
    180_000,
  );
  if (push.code === 0) return;
  const output = `${push.stdout}\n${push.stderr}`;
  if (/\(stale info\)|\(fetch first\)|\(already exists\)/i.test(output)) throw new LeaseRejectedError();
  throw c.fail("Der Push des Zwischenstands ist fehlgeschlagen", push);
}

export interface DeleteSnapshotInput extends Runners {
  dir: string;
  remoteUrl: string;
  auth: Readonly<Record<string, string>>;
  taskId: string;
}

/** Löscht `quine-wip/<taskId>` im Remote. Ein nicht vorhandener Branch gilt als Erfolg (Ergebnis `false`). */
export async function deleteSnapshotBranch(input: DeleteSnapshotInput): Promise<boolean> {
  const ref = wipRef(input.taskId);
  const c = context(input.dir, input.auth, input);
  await assertCloneConfig(async (args) => c.text(args), "der Sicherungs-Branch wird nicht gelöscht");
  const existing = await remoteSha(c, input.remoteUrl, ref, input.auth);
  if (existing === undefined) return false;
  assertWipRef(ref);
  const del = await c.text(["push", "--porcelain", "--no-verify", "--no-recurse-submodules", "--delete", input.remoteUrl, ref], { ...input.auth }, 120_000);
  if (del.code === 0) return true;
  if (/remote ref does not exist|unable to delete[^\n]*does not exist/i.test(`${del.stderr}\n${del.stdout}`)) return false;
  throw c.fail("Der Sicherungs-Branch konnte nicht gelöscht werden", del);
}

async function remoteSha(c: Ctx, url: string, ref: string, auth: Readonly<Record<string, string>>): Promise<string | undefined> {
  const ls = await c.text(["ls-remote", url, ref], { ...auth }, 120_000);
  if (ls.code !== 0) throw c.fail("git ls-remote ist fehlgeschlagen", ls);
  for (const line of ls.stdout.split(/\r?\n/)) {
    const [sha, name] = line.split(/\s+/);
    if (name === ref && sha !== undefined && SHA.test(sha)) return sha;
  }
  return undefined;
}

// ---- Weitermachen ---------------------------------------------------------------

export type RestoreResult =
  /** Es gibt keinen Sicherungs-Branch */
  | { kind: "none" }
  /** `commit`/`tree`: Stand des Branches (Erwartungswert für das erste Lease); `files`: Anzahl der angewendeten Dateien */
  | { kind: "ok"; files: number; commit: string; tree: string };

export interface RestoreInput extends Runners {
  dir: string;
  remoteUrl: string;
  auth: Readonly<Record<string, string>>;
  taskId: string;
  maxBytes: number;
  log: Logger;
}

/**
 * Übernimmt den gesicherten Stand als nicht committete Änderungen: Es wird nur der Diff „Eltern der Sicherung → Sicherung“
 * angewendet (nicht „HEAD → Sicherung“); was inzwischen auf main kam, bleibt. Kein 3-way, ohne Index, keine Hooks.
 * Schlägt etwas fehl, ist der Arbeitsordner unverändert (`git apply --check` vorher) und die Funktion wirft `SnapshotError`.
 */
export async function restoreSnapshot(input: RestoreInput): Promise<RestoreResult> {
  const ref = wipRef(input.taskId);
  const c = context(input.dir, input.auth, input, input.maxBytes + BUFFER_SLACK);
  await assertCloneConfig(async (args) => c.text(args), "der Stand wird nicht übernommen");

  if ((await remoteSha(c, input.remoteUrl, ref, input.auth)) === undefined) return { kind: "none" };
  const fetch = await c.text(["fetch", "--no-tags", "--no-recurse-submodules", input.remoteUrl, ref], { ...input.auth }, 180_000);
  if (fetch.code !== 0) throw c.fail("Der Sicherungs-Branch konnte nicht geholt werden", fetch);
  const wip = await c.text(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
  const commit = wip.stdout.trim();
  if (wip.code !== 0 || !SHA.test(commit)) throw c.fail("Die Commit-ID der Sicherung ist nicht lesbar", wip);
  const parent = await c.text(["rev-parse", "--verify", `${commit}^1`]);
  const parentSha = parent.stdout.trim();
  if (parent.code !== 0 || !SHA.test(parentSha)) throw c.fail("Der Startstand der Sicherung ist im Klon nicht vorhanden", parent);
  const treeRes = await c.text(["rev-parse", "--verify", `${commit}^{tree}`]);
  const tree = treeRes.stdout.trim();
  if (treeRes.code !== 0 || !SHA.test(tree)) throw c.fail("Der Tree der Sicherung ist nicht lesbar", treeRes);

  const names = await c.text(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", parentSha, commit]);
  if (names.code !== 0) throw c.fail("git diff ist fehlgeschlagen", names);
  const files = names.stdout.split("\0").filter((f) => f !== "" && f !== ".quine" && !f.startsWith(".quine/")).length;
  if (files === 0) return { kind: "ok", files: 0, commit, tree };

  const diff = await c.binary(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", parentSha, commit]);
  if (diff.overflow || diff.stdout.length > input.maxBytes) throw new SnapshotError("Der gesicherte Stand ist größer als QUINE_PATCH_MAX_BYTES und wird nicht übernommen");
  if (diff.code !== 0) throw c.fail("git diff ist fehlgeschlagen", { code: diff.code, stdout: "", stderr: diff.stderr });

  const tmp = await mkdtemp(join(tmpdir(), "quine-restore-"));
  try {
    const file = join(tmp, "stand.patch");
    await writeFile(file, diff.stdout);
    const applyArgs = ["apply", "--binary", "--whitespace=nowarn", "--exclude=.quine/*"];
    const check = await c.text([...applyArgs, "--check", file]);
    if (check.code !== 0) throw c.fail("Der gesicherte Stand passt nicht auf den Klon", check);
    const apply = await c.text([...applyArgs, file]);
    if (apply.code !== 0) throw c.fail("Der gesicherte Stand ließ sich nicht anwenden", apply);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
  input.log.info("Stand eines früheren Laufs übernommen", { dateien: files, commit: commit.slice(0, 12) });
  return { kind: "ok", files, commit, tree };
}

// ---- Zeitgesteuerte Sicherung ---------------------------------------------------------

export interface SnapshotterOptions extends Runners, KnownSecrets {
  dir: string;
  remoteUrl: string;
  auth: Readonly<Record<string, string>>;
  taskId: string;
  maxBytes: number;
  author: { name: string; email: string };
  /** Startstand des Klons, den der Worker vor dem Agent festgehalten hat (Eltern der Sicherung); ohne Angabe liest `init` HEAD */
  startSha?: string;
  /** Aktueller Abstand in ms (0 = aus); wird bei jedem Durchlauf neu gelesen */
  intervalMs: () => number;
  /** `secrets.patterns` des Projekts; wird bei jedem Durchlauf neu gelesen (ohne: `block`) */
  patternMode?: () => SecretPatternMode;
  queue: GitQueue;
  log: Logger;
  /** Meldung in den Lauf (Ereignis `message`) */
  notify: (text: string) => void;
  /** Wie oft bei Abstand 0 bzw. zwischen den Zeitpunkten neu geprüft wird */
  checkMs?: number;
}

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
const firstLine = (text: string, max = 300): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, max);

/**
 * Sicherung eines Jobs: Zustand (Startstand, Lease, letzter Tree), Timer als Kette von `setTimeout` und alle Git-Befehle über
 * die gemeinsame `GitQueue`. Jeder Fehler wird abgefangen, geloggt und höchstens einmal je Art gemeldet; der Agent läuft weiter.
 */
export class Snapshotter {
  private base: string | undefined;
  /** Stand des Branches, den dieser Lauf kennt (Erwartungswert des Leases); leer = der Branch existiert noch nicht */
  private expected = "";
  private lastTree: string | undefined;
  private rejectedTrees: string[] = [];
  private disabled = false;
  private stopped = true;
  private timer: NodeJS.Timeout | undefined;
  private lastAt = 0;
  private inflight: Promise<void> = Promise.resolve();
  private readonly reported = new Set<string>();
  /** Hinweise zu Secret-Mustern (`warn`), die schon im Live-Log standen: einmal je Lauf */
  private readonly warnedPatterns = new Set<string>();
  /** Bei jedem Zugriff neu: später dazukommende Werte (erneuerte Zugangsdaten) gelten sofort */
  private get secrets(): string[] {
    return secretValues(this.opts.auth, this.opts.secrets);
  }
  private readonly checkMs: number;

  constructor(private readonly opts: SnapshotterOptions) {
    this.checkMs = opts.checkMs ?? 5_000;
  }

  get isDisabled(): boolean {
    return this.disabled;
  }

  private runners(): Runners {
    return { git: this.opts.git, gitBuffer: this.opts.gitBuffer };
  }

  private report(kind: string, text: string): void {
    if (this.reported.has(kind)) return;
    this.reported.add(kind);
    this.opts.notify(text);
  }

  private failed(kind: string, text: string, error: unknown): void {
    const detail = scrubSecrets(firstLine(error instanceof Error ? error.message : String(error)), this.secrets);
    this.opts.log.warn("Zwischenstand konnte nicht gesichert werden", { art: kind, message: detail });
    this.report(kind, `${text}${detail === "" ? "" : `: ${detail}`}`);
  }

  /** Merkt sich den Startstand des Klons (Commit, auf dem die Sandbox angelegt wurde). Vor `restore` und `start` aufrufen. */
  async init(): Promise<void> {
    if (this.opts.startSha !== undefined) {
      if (SHA.test(this.opts.startSha)) this.base = this.opts.startSha;
      else {
        this.disabled = true;
        this.failed("init", "Zwischenstand wird in diesem Lauf nicht gesichert", new Error("Der Startstand des Klons ist ungültig"));
      }
      return;
    }
    try {
      const head = await this.opts.queue.run(async () => {
        const c = context(this.opts.dir, this.opts.auth, this.runners());
        await assertCloneConfig(async (args) => c.text(args), "es wird nichts gesichert");
        const r = await c.text(["rev-parse", "--verify", "HEAD^{commit}"]);
        const sha = r.stdout.trim();
        if (r.code !== 0 || !SHA.test(sha)) throw c.fail("Der Startstand des Klons ist nicht lesbar", r);
        return sha;
      });
      this.base = head;
    } catch (error) {
      this.disabled = true;
      this.failed("init", "Zwischenstand wird in diesem Lauf nicht gesichert", error);
    }
  }

  /** Übernimmt einen vorhandenen Stand. Liefert die Anzahl der Dateien (0 = nichts übernommen). Schlägt es fehl, ist die Sicherung für diesen Lauf aus. */
  async restore(): Promise<number> {
    if (this.disabled) return 0;
    try {
      const result = await this.opts.queue.run(() => restoreSnapshot({ ...this.opts, ...this.runners() }));
      if (result.kind === "none") return 0;
      this.expected = result.commit;
      this.lastTree = result.tree;
      return result.files;
    } catch (error) {
      // Der alte Stand bleibt im Branch; eine Sicherung würde ihn überschreiben.
      this.disabled = true;
      this.failed("restore", "Stand eines früheren Laufs konnte nicht übernommen werden; der Branch bleibt unverändert und der Zwischenstand wird in diesem Lauf nicht gesichert", error);
      return 0;
    }
  }

  /** Startet die Kette der Timer (nur einmal). */
  start(): void {
    if (!this.stopped || this.disabled) return;
    this.stopped = false;
    this.lastAt = Date.now();
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    const interval = this.opts.intervalMs();
    const wait = Number.isFinite(interval) && interval > 0 ? Math.max(1, Math.min(this.checkMs, this.lastAt + interval - Date.now())) : this.checkMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.inflight = this.tick();
    }, wait);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    try {
      const interval = this.opts.intervalMs();
      if (!this.stopped && Number.isFinite(interval) && interval > 0 && Date.now() - this.lastAt >= interval) {
        this.lastAt = Date.now();
        await this.snapshot();
      } else if (!Number.isFinite(interval) || interval <= 0) {
        this.lastAt = Date.now(); // aus: der Abstand zählt ab dem Einschalten
      }
    } catch (error) {
      this.opts.log.warn("Sicherung ist unerwartet fehlgeschlagen", { message: scrubSecrets(firstLine(error instanceof Error ? error.message : String(error)), this.secrets) });
    } finally {
      this.schedule();
    }
  }

  /** Hält den Timer an und wartet auf eine laufende Sicherung. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.inflight;
  }

  /** Eine Sicherung jetzt (z. B. die letzte vor dem Entfernen der Sandbox); fängt jeden Fehler ab. Bei Abstand 0 („aus“) geschieht nichts. */
  async snapshot(): Promise<void> {
    const interval = this.opts.intervalMs();
    if (this.disabled || !Number.isFinite(interval) || interval <= 0) return;
    try {
      await this.opts.queue.run(() => this.snapshotOnce());
    } catch (error) {
      if (error instanceof LeaseRejectedError) {
        this.disabled = true;
        this.failed("lease", "Zwischenstand nicht gesichert; die Sicherung ist für diesen Lauf aus", error);
      } else {
        this.failed("error", "Zwischenstand konnte nicht gesichert werden", error);
      }
    }
  }

  private async snapshotOnce(): Promise<void> {
    if (this.disabled) return;
    if (this.base === undefined) return;
    const created = await createSnapshot({
      ...this.opts,
      ...this.runners(),
      patternMode: this.opts.patternMode?.() ?? "block",
      base: this.base,
      skipTrees: [...(this.lastTree === undefined ? [] : [this.lastTree]), ...this.rejectedTrees],
    });
    switch (created.kind) {
      case "none":
        return;
      case "no-base":
        this.failed("no-base", "Zwischenstand nicht gesichert", new Error("Der Startstand des Klons fehlt"));
        return;
      case "too-large":
        this.rejectedTrees.push(created.tree);
        this.report("too-large", `Zwischenstand zu groß (${megabytes(created.bytes)}, Grenze QUINE_PATCH_MAX_BYTES) und nicht gesichert`);
        return;
      case "secret":
        this.rejectedTrees.push(created.tree);
        this.report("secret", "Zwischenstand enthält ein Secret und wurde nicht gesichert");
        return;
      case "ok":
        break;
    }
    await pushSnapshot({ ...this.opts, ...this.runners(), commit: created.commit, expected: this.expected });
    for (const warning of created.warnings ?? []) {
      this.opts.log.warn(warning);
      if (!this.warnedPatterns.has(warning)) {
        this.warnedPatterns.add(warning);
        this.opts.notify(warning);
      }
    }
    this.expected = created.commit;
    this.lastTree = created.tree;
    this.reported.clear();
    this.opts.log.info("Zwischenstand gesichert", { branch: `quine-wip/${this.opts.taskId}`, commit: created.commit.slice(0, 12) });
    this.opts.notify(`Zwischenstand gesichert (quine-wip/${this.opts.taskId}, ${created.commit.slice(0, 7)})`);
  }

  /**
   * Löscht den Sicherungs-Branch (nach erfolgreichem PR, beim Abbruch). Ein Fehler wird nur geloggt (ohne Zugangsdaten): Der Server
   * nimmt nach `complete` und nach einem Abbruch keine Ereignisse mehr an, ein `message` käme nicht mehr im Lauf an.
   */
  async deleteBranch(): Promise<void> {
    try {
      await this.opts.queue.run(() => deleteSnapshotBranch({ ...this.opts, ...this.runners() }));
    } catch (error) {
      const detail = scrubSecrets(firstLine(error instanceof Error ? error.message : String(error)), this.secrets);
      this.opts.log.warn("Der Sicherungs-Branch konnte nicht gelöscht werden", { branch: `quine-wip/${this.opts.taskId}`, message: detail });
    }
  }
}
