import type { CheckRun, Id, Logger, Project, ScmProvider, StorageProvider, Task } from "@quine/plugin-sdk";
import type { AutoMerge, BlockerCode } from "./auto-merge.js";
import type { PatchStore } from "./patch-store.js";
import type { ScmRegistry } from "./pull-requests.js";
import { latestPullRequest } from "./pull-requests.js";
import type { Finding, ReviewAgent, StoredReview } from "./review-agent.js";

/**
 * Ansicht „Änderungen“ der Aufgabenseite (Review in Quine): Diff des PR, Befunde des Review-Agenten je Datei und Zeile, CI-Läufe.
 *
 * Quelle des Diffs, in dieser Reihenfolge:
 *  1. `getPullRequestDiff` des SCM-Plugins. Das SDK hat die Methode nicht (siehe inbox/2026-12-12-review-diff-sdk.md); sie wird wie
 *     `commitsBehindBase` per Duck-Typing erkannt.
 *  2. Der Patch des jüngsten Laufs der Aufgabe (`PatchStore`, heute nur bei gescheiterten Läufen vorhanden).
 *  3. Sonst `unavailable`; die Ansicht nennt den Pull Request und die UI verweist darauf.
 *
 * Der Inhalt ist fremder Text (Code, Befunde): Er wird nur gekürzt und durchgereicht, die Web-UI zeigt ihn nie als HTML. Grenzen: höchstens
 * `MAX_FILES` Dateien, `MAX_FILE_BYTES` je Datei, `MAX_TOTAL_BYTES` insgesamt; was darüber liegt, fehlt mit Hinweis (`truncated`).
 * Fehler des Hosters sind kein Fehler der Ansicht, sondern ein Hinweis (`note`).
 */

export const MAX_FILES = 300;
export const MAX_FILE_BYTES = 200 * 1024;
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
/** So viel vom Patch eines Laufs wird höchstens gelesen. */
export const MAX_PATCH_READ = 8 * 1024 * 1024;

export type FileStatus = "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "other";

export interface DiffFile {
  path: string;
  previousPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  /** Unified-Diff-Hunks (ab `@@`) */
  patch?: string;
  /** Der Patch fehlt oder ist gekürzt */
  truncated?: boolean;
  binary?: boolean;
}

export interface ScmDiff {
  headSha: string;
  files: DiffFile[];
  truncated: boolean;
  omittedFiles: number;
}

/** Zusatz des GitHub-Plugins außerhalb des SDK */
type Diffing = { getPullRequestDiff(repoUrl: string, number: number, opts?: { maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number }): Promise<ScmDiff> };
const canDiff = (scm: ScmProvider): scm is ScmProvider & Diffing => typeof (scm as Partial<Diffing>).getPullRequestDiff === "function";

// ---- Patch lesen (unified diff / format-patch) -----------------------------------

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Zerlegt einen Patch (`git diff` oder `git format-patch`) nach Dateien. Mehrere Commits einer Datei werden hintereinander gehängt. */
export function parsePatch(text: string): DiffFile[] {
  const lines = text.split("\n");
  const files = new Map<string, DiffFile>();
  let i = 0;
  while (i < lines.length) {
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(lines[i] ?? "");
    if (!head) {
      i += 1;
      continue;
    }
    let oldPath = head[1] ?? "";
    let path = head[2] ?? "";
    let status: FileStatus = "modified";
    let binary = false;
    i += 1;
    const hunks: string[] = [];
    let additions = 0;
    let deletions = 0;
    // Kopfzeilen bis zum ersten Hunk oder zur nächsten Datei
    for (; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.startsWith("diff --git ") || HUNK.test(line)) break;
      if (line.startsWith("new file mode")) status = "added";
      else if (line.startsWith("deleted file mode")) status = "removed";
      else if (line.startsWith("rename from ")) {
        status = "renamed";
        oldPath = line.slice("rename from ".length);
      } else if (line.startsWith("rename to ")) path = line.slice("rename to ".length);
      else if (line.startsWith("copy from ")) {
        status = "copied";
        oldPath = line.slice("copy from ".length);
      } else if (line.startsWith("copy to ")) path = line.slice("copy to ".length);
      else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) binary = true;
    }
    // Hunks: genau so viele Zeilen lesen, wie der Kopf `@@ -a,b +c,d @@` nennt (Anhänge von `format-patch` zählen so nicht mit).
    while (i < lines.length) {
      const m = HUNK.exec(lines[i] ?? "");
      if (!m) break;
      let oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      let newLeft = m[4] === undefined ? 1 : Number(m[4]);
      hunks.push(lines[i] ?? "");
      i += 1;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0 || (lines[i] ?? "").startsWith("\\"))) {
        const line = lines[i] ?? "";
        const c = line[0];
        if (c === "+") {
          newLeft -= 1;
          additions += 1;
        } else if (c === "-") {
          oldLeft -= 1;
          deletions += 1;
        } else if (c === " " || line === "") {
          oldLeft -= 1;
          newLeft -= 1;
        } else if (c !== "\\") break;
        hunks.push(line);
        i += 1;
      }
    }
    const patch = hunks.join("\n");
    const known = files.get(path);
    if (known) {
      if (patch !== "") known.patch = known.patch === undefined ? patch : `${known.patch}\n${patch}`;
      known.additions += additions;
      known.deletions += deletions;
      if (status === "removed") known.status = "removed";
      continue;
    }
    const file: DiffFile = { path, status, additions, deletions };
    if (status === "renamed" || status === "copied") file.previousPath = oldPath;
    if (patch !== "") file.patch = patch;
    if (binary && patch === "") file.binary = true;
    files.set(path, file);
  }
  return [...files.values()];
}

function cutBytes(text: string, max: number): string {
  const cut = Buffer.from(text).subarray(0, Math.max(0, max)).toString("utf8").replace(/�+$/, "");
  const nl = cut.lastIndexOf("\n");
  return nl > cut.length / 2 ? cut.slice(0, nl) : cut;
}

export interface Limited {
  files: DiffFile[];
  truncated: boolean;
  omittedFiles: number;
}

/** Wendet die Grenzen an (auch auf die Antwort des Plugins: Ein anderes Plugin hält sich evtl. nicht daran). */
export function limitFiles(input: readonly DiffFile[], limits = { files: MAX_FILES, fileBytes: MAX_FILE_BYTES, totalBytes: MAX_TOTAL_BYTES }): Limited {
  const files: DiffFile[] = [];
  let total = 0;
  for (const f of input.slice(0, limits.files)) {
    const copy: DiffFile = { ...f };
    if (copy.patch !== undefined) {
      const room = Math.min(limits.fileBytes, limits.totalBytes - total);
      if (Buffer.byteLength(copy.patch) > room) {
        copy.patch = cutBytes(copy.patch, room);
        copy.truncated = true;
      }
      if (copy.patch === "") delete copy.patch;
      total += Buffer.byteLength(copy.patch ?? "");
    }
    files.push(copy);
  }
  const omittedFiles = Math.max(0, input.length - files.length);
  return { files, omittedFiles, truncated: omittedFiles > 0 || files.some((f) => f.truncated === true) };
}

// ---- Ansicht ---------------------------------------------------------------------

export interface ChangesFinding {
  severity: Finding["severity"];
  file: string;
  line?: number;
  reason: string;
  scope?: Finding["scope"];
  /** Das Review gehört zu einem anderen Commit als dem Kopf des PR: Die Zeile passt evtl. nicht mehr */
  stale: boolean;
}

export type CiState = "failed" | "passed" | "running";

export interface ChangesFile extends DiffFile {
  findings: ChangesFinding[];
  /** Nur wo bekannt: ein CI-Lauf nennt den Pfad im Namen */
  ci?: CiState;
}

export interface ChangesCheck {
  id: string;
  name: string;
  status: CheckRun["status"];
  conclusion?: NonNullable<CheckRun["conclusion"]>;
  url?: string;
}

/** Was fehlt oder schiefging, ohne dass die Ansicht scheitert */
export type ChangesNote = "no-method" | "scm-failed" | "no-diff" | "no-pr";

export interface ChangesRepo {
  /** Projekt-ID bzw. Repo-ID in einer PR-Gruppe (Entscheidung 0039) */
  repoId: string;
  repoUrl: string;
  pullRequest: { number: number; url: string };
  headSha?: string;
  source: "scm" | "run-patch" | "unavailable";
  note?: ChangesNote;
  truncated: boolean;
  omittedFiles: number;
  files: ChangesFile[];
  /** Befunde ohne Datei oder Zeile im Diff, auch veraltete */
  general: ChangesFinding[];
  checks: ChangesCheck[];
  review: { commit: string; at: string; notice?: string; stale: boolean } | null;
}

export interface ChangesView {
  taskId: Id;
  repos: ChangesRepo[];
}

export interface PrRef {
  repoId: string;
  repoUrl: string;
  number: number;
  url: string;
}

export interface ReviewChangesDeps {
  storage: Pick<StorageProvider, "runs" | "projects">;
  scm: Pick<ScmRegistry, "get">;
  reviewAgent: Pick<ReviewAgent, "reviewFor" | "latestFor">;
  patches: Pick<PatchStore, "info" | "read">;
  /** PR-Gruppe der Aufgabe (Entscheidung 0039, `pr-groups.json`); fehlt oder `undefined`: nur der PR der Aufgabe */
  /** Mergen von Hand (`AutoMerge.mergeByHand`); ohne: `merge` meldet „nicht möglich“ */
  autoMerge?: Pick<AutoMerge, "mergeByHand">;
  group?: (task: Task) => Promise<readonly PrRef[] | undefined>;
  log: Logger;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 300) ?? "";

const normalizePath = (p: string): string => p.replace(/^\.\//, "");

export interface MergedPr {
  repoId: string;
  number: number;
  sha: string;
}

export type MergeResult =
  | { kind: "merged"; merged: MergedPr[] }
  | { kind: "blocked"; code: BlockerCode | "no-pr"; text: string; /** Der PR, an dem es scheiterte */ pullRequest?: { repoId: string; number: number; url: string }; /** Schon gemergte PRs einer Gruppe (leer außer bei einem Fehler mitten in der Gruppe) */ merged: MergedPr[] };

export class ReviewChanges {
  constructor(private readonly deps: ReviewChangesDeps) {}

  /** Die PRs der Aufgabe: die Gruppe, sonst der PR des jüngsten Laufs mit dem Repo des Projekts. */
  async prRefs(task: Task, project: Project): Promise<PrRef[]> {
    const group = await this.deps.group?.(task);
    if (group !== undefined && group.length > 0) return [...group];
    const pr = latestPullRequest(await this.deps.storage.runs.list({ taskId: task.id }));
    return pr === undefined ? [] : [{ repoId: project.id, repoUrl: project.repoUrl, number: pr.number, url: pr.url }];
  }

  /**
   * Mergt den PR der Aufgabe (bei einer PR-Gruppe alle, in der Reihenfolge der Gruppe). Zuerst werden alle PRs geprüft und erst dann
   * gemergt: Scheitert eine Prüfung, wird nichts gemergt (kein Teil-Merge). Nur ein Fehler mitten beim Mergen lässt die schon gemergten
   * PRs zurück; sie stehen im Ergebnis. `heads`: die Köpfe (je Repo), die die Person im Diff gesehen hat.
   */
  async merge(task: Task, by: string, heads: Readonly<Record<string, string>> = {}): Promise<MergeResult> {
    const project = await this.deps.storage.projects.get(task.projectId);
    const entry = project ? this.deps.scm.get(project.scmPlugin) : undefined;
    const autoMerge = this.deps.autoMerge;
    if (!project || !entry || !autoMerge) return { kind: "blocked", code: "unsupported", text: "Das SCM-Plugin kann hier nicht mergen.", merged: [] };
    const refs = await this.prRefs(task, project);
    if (refs.length === 0) return { kind: "blocked", code: "no-pr", text: "Die Aufgabe hat keinen Pull Request.", merged: [] };
    const where = (ref: PrRef) => ({ repoId: ref.repoId, number: ref.number, url: ref.url });
    for (const ref of refs) {
      const out = await autoMerge.mergeByHand(task, { ...project, repoUrl: ref.repoUrl }, entry, { number: ref.number, url: ref.url }, by, { dryRun: true, merges: refs.length, ...(heads[ref.repoId] === undefined ? {} : { expectedHead: heads[ref.repoId] }) });
      if (out.kind === "blocked") return { kind: "blocked", code: out.code, text: refs.length > 1 ? `${ref.repoId} #${ref.number}: ${out.text}` : out.text, pullRequest: where(ref), merged: [] };
    }
    const merged: MergedPr[] = [];
    for (const [n, ref] of refs.entries()) {
      const out = await autoMerge.mergeByHand(task, { ...project, repoUrl: ref.repoUrl }, entry, { number: ref.number, url: ref.url }, by, { finalize: n === refs.length - 1, ...(heads[ref.repoId] === undefined ? {} : { expectedHead: heads[ref.repoId] }) });
      if (out.kind === "merged") merged.push({ repoId: ref.repoId, number: ref.number, sha: out.sha });
      else if (out.kind === "blocked") return { kind: "blocked", code: out.code, text: merged.length > 0 ? `${ref.repoId} #${ref.number}: ${out.text} (bereits gemergt: ${merged.map((m) => `${m.repoId} #${m.number}`).join(", ")})` : out.text, pullRequest: where(ref), merged };
      else return { kind: "blocked", code: "head-changed", text: "Der Pull Request ist nicht mehr offen.", pullRequest: where(ref), merged };
    }
    return { kind: "merged", merged };
  }

  async view(task: Task): Promise<ChangesView> {
    const project = await this.deps.storage.projects.get(task.projectId);
    if (!project) return { taskId: task.id, repos: [] };
    const refs = await this.prRefs(task, project);
    const entry = this.deps.scm.get(project.scmPlugin);
    const repos = await Promise.all(refs.map((ref) => this.repo(task, ref, entry?.scm)));
    // Befunde nach Repo verteilen (Präfix `<repo-id>:`), das Review gehört zur Aufgabe
    const stored = await this.reviewOf(task, repos.map((r) => r.headSha).find((h) => h !== undefined));
    const known = new Set(refs.map((r) => r.repoId));
    for (const repo of repos) {
      markCi(repo);
      repo.review = stored === undefined ? null : { commit: stored.commit, at: stored.at, ...(stored.notice === undefined ? {} : { notice: stored.notice }), stale: repo.headSha === undefined || repo.headSha !== stored.commit };
      if (stored === undefined) continue;
      for (const f of stored.findings) {
        const { repoId, file } = splitRepo(f.file, known, refs[0]?.repoId ?? "");
        if (repoId !== repo.repoId) continue;
        place(repo, { severity: f.severity, file, ...(f.line === undefined ? {} : { line: f.line }), reason: f.reason, ...(f.scope === undefined ? {} : { scope: f.scope }), stale: repo.review?.stale ?? true });
      }
    }
    return { taskId: task.id, repos };
  }

  private async repo(task: Task, ref: PrRef, scm: ScmProvider | undefined): Promise<ChangesRepo> {
    const repo: ChangesRepo = { repoId: ref.repoId, repoUrl: ref.repoUrl, pullRequest: { number: ref.number, url: ref.url }, source: "unavailable", truncated: false, omittedFiles: 0, files: [], general: [], checks: [], review: null };
    if (!scm) return { ...repo, note: "no-method" };
    const [diff, checks] = await Promise.all([this.diff(task, ref, scm), this.checks(ref, scm)]);
    repo.source = diff.source;
    if (diff.note !== undefined) repo.note = diff.note;
    if (diff.headSha !== undefined) repo.headSha = diff.headSha;
    else if (checks?.headSha !== undefined) repo.headSha = checks.headSha;
    repo.truncated = diff.truncated;
    repo.omittedFiles = diff.omittedFiles;
    repo.files = diff.files.map((f) => ({ ...f, findings: [] }));
    repo.checks = (checks?.runs ?? []).map((r) => ({ id: r.id, name: r.name, status: r.status, ...(r.conclusion === undefined ? {} : { conclusion: r.conclusion }), ...(r.url === undefined ? {} : { url: r.url }) }));
    return repo;
  }

  private async diff(task: Task, ref: PrRef, scm: ScmProvider): Promise<{ source: ChangesRepo["source"]; note?: ChangesNote; headSha?: string } & Limited> {
    let note: ChangesNote = "no-method";
    if (canDiff(scm)) {
      try {
        const diff = await scm.getPullRequestDiff(ref.repoUrl, ref.number, { maxFiles: MAX_FILES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES });
        const limited = limitFiles(diff.files);
        return { source: "scm", headSha: diff.headSha, files: limited.files, truncated: limited.truncated || diff.truncated, omittedFiles: limited.omittedFiles + (diff.omittedFiles ?? 0) };
      } catch (error) {
        this.deps.log.warn("Diff des Pull Requests konnte nicht gelesen werden", { taskId: task.id, message: message(error) });
        note = "scm-failed";
      }
    }
    const patch = await this.runPatch(task.id);
    if (patch !== undefined) {
      const limited = limitFiles(patch);
      return { source: "run-patch", ...limited, ...(note === "scm-failed" ? { note } : {}) };
    }
    return { source: "unavailable", note: note === "scm-failed" ? note : "no-diff", files: [], truncated: false, omittedFiles: 0 };
  }

  /** Patch des jüngsten Laufs der Aufgabe, der einen hat (Lauf-IDs sind zeitlich sortiert) */
  private async runPatch(taskId: Id): Promise<DiffFile[] | undefined> {
    const runs = (await this.deps.storage.runs.list({ taskId })).sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    for (const run of runs) {
      const info = await this.deps.patches.info(run.id);
      if (!info) continue;
      const chunks: Buffer[] = [];
      let size = 0;
      const stream = this.deps.patches.read(run.id, MAX_PATCH_READ);
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= MAX_PATCH_READ) break;
      }
      const files = parsePatch(Buffer.concat(chunks).toString("utf8"));
      if (info.bytes > MAX_PATCH_READ && files.length > 0) {
        const last = files[files.length - 1];
        if (last) last.truncated = true;
      }
      return files;
    }
    return undefined;
  }

  private async checks(ref: PrRef, scm: ScmProvider): Promise<{ headSha: string; runs: CheckRun[] } | undefined> {
    if (typeof scm.getChecks !== "function") return undefined;
    try {
      return await scm.getChecks(ref.repoUrl, ref.number);
    } catch (error) {
      this.deps.log.warn("CI-Läufe für die Ansicht Änderungen nicht lesbar", { message: message(error) });
      return undefined;
    }
  }

  /** Das Review zum Kopf, sonst das jüngste Review der Aufgabe (dann veraltet) */
  private async reviewOf(task: Task, headSha: string | undefined): Promise<StoredReview | undefined> {
    if (headSha !== undefined) {
      const exact = await this.deps.reviewAgent.reviewFor(task.id, headSha);
      if (exact) return exact;
    }
    return this.deps.reviewAgent.latestFor(task.id);
  }
}

/** `<repo-id>:pfad` → Repo und Pfad; ohne bekannten Präfix gehört der Befund zum ersten Repo. */
export function splitRepo(file: string, known: ReadonlySet<string>, first: string): { repoId: string; file: string } {
  const colon = file.indexOf(":");
  if (colon > 0) {
    const id = file.slice(0, colon);
    if (known.has(id)) return { repoId: id, file: file.slice(colon + 1) };
  }
  return { repoId: first, file };
}

/** Befund an die Datei hängen, sonst unter „allgemein“; ein veralteter Befund steht nie an der Zeile. */
function place(repo: ChangesRepo, finding: ChangesFinding): void {
  const path = normalizePath(finding.file);
  const file = path === "" ? undefined : repo.files.find((f) => f.path === path || f.previousPath === path);
  if (file === undefined || finding.stale) repo.general.push(finding);
  else file.findings.push(finding);
}

/** CI je Datei nur, wo der Pfad im Namen des Laufs steht; sonst bleibt nur die Gesamtliste. */
function markCi(repo: ChangesRepo): void {
  for (const file of repo.files) {
    const hits = repo.checks.filter((c) => c.name.includes(file.path));
    if (hits.length === 0) continue;
    file.ci = hits.some((c) => c.status !== "completed") ? "running" : hits.every((c) => c.conclusion === "success" || c.conclusion === "skipped" || c.conclusion === "neutral") ? "passed" : "failed";
  }
}
