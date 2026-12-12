import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { ApiError } from "./errors.js";
import type { SkillStore, StandInfo } from "./skill-collection.js";
import { MAX_SKILL_BYTES, MAX_SKILL_FILES, pathProblem, standOf, validateSkillTree, type SkillCheck, type SkillFile } from "./skill-validate.js";

/**
 * Git-Quelle der Skill-Sammlung (Entscheidung 0036, Baustein D). Der Server ruft `git` mit fremder URL auf; deshalb: nur `https://`,
 * keine Zugangsdaten in der URL, keine Adressen des eigenen Rechners oder privater Netze, feste Argumente über `execFile` (ohne
 * Shell), nur ein Fetch mit Tiefe 1 in einen leeren Ordner unter `<dataDir>/tmp`, kein Checkout (also keine Hooks, kein LFS, keine
 * Submodule), Zeitgrenze. Gelesen werden nur Git-Objekte. Anmeldedaten werden nicht unterstützt (nur öffentlich lesbare URLs). Der Host wird vor dem Fetch aufgelöst (alle Adressen müssen öffentlich sein) und mit `http.curloptResolve` festgenagelt; nur Port 443, Weiterleitungen aus.
 */

export const GIT_TIMEOUT_MS = 60_000;
const MAX_URL = 300;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

export function validateGitUrl(raw: string, opts: { allowLocal?: boolean } = {}): string {
  const bad = (why: string): never => {
    throw new ApiError(400, "invalid_git_url", `Ungültige Git-URL: ${why}`);
  };
  if (raw.length > MAX_URL || raw !== raw.trim() || raw === "") bad("leer oder zu lang");
  if (opts.allowLocal === true && raw.startsWith("/")) return raw;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return bad("keine URL");
  }
  if (u.protocol !== "https:") bad("nur https:// ist erlaubt");
  if (u.username !== "" || u.password !== "") bad("Zugangsdaten in der URL sind nicht erlaubt");
  if (u.search !== "" || u.hash !== "") bad("Query und Fragment sind nicht erlaubt");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".") && isIP(host) === 0) bad("interne Adresse");
  if (isIP(host) !== 0 && isPrivateIp(host)) bad("interne Adresse");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f"'`\\]/.test(raw)) bad("unzulässige Zeichen");
  return u.toString().replace(/\/$/, "");
}

/** IPv6-Adresse in acht 16-Bit-Gruppen (auch mit `::` und eingebettetem IPv4-Teil); `undefined`, wenn nicht lesbar */
function expandIp6(ip: string): number[] | undefined {
  let s = (ip.toLowerCase().split("%")[0] ?? "");
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const t = tail[1] as string;
    const o = t.split(".").map(Number);
    if (o.length !== 4 || o.some((n) => !(n >= 0 && n <= 255))) return undefined;
    s = `${s.slice(0, -t.length)}${(((o[0] as number) << 8) | (o[1] as number)).toString(16)}:${(((o[2] as number) << 8) | (o[3] as number)).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const head = (halves[0] ?? "") === "" ? [] : (halves[0] as string).split(":");
  const rest = halves.length === 2 ? ((halves[1] ?? "") === "" ? [] : (halves[1] as string).split(":")) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...new Array<string>(fill).fill("0"), ...rest].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : undefined;
}

function isPrivateIp4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !(n >= 0 && n <= 255))) return true;
  const [a = 0, b = 0, c = 0] = p;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 || // "dieses Netz", privat, Loopback, Multicast und reserviert (inkl. Broadcast)
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // Link-Local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) || // IETF-Protokollzuweisungen
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) // Benchmarks
  );
}

/** Privat, Loopback, Link-Local, CGNAT, Multicast, reserviert oder eine IPv6-Form, die eine solche IPv4-Adresse einbettet; unlesbar gilt als intern */
export function isPrivateIp(ip: string): boolean {
  if (!ip.includes(":")) return isPrivateIp4(ip);
  const g = expandIp6(ip);
  if (!g) return true;
  const v4 = (hi: number, lo: number): string => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) return isPrivateIp4(v4(g6, g7)) || (g5 === 0 && g6 === 0 && g7 <= 1); // ::, ::1, ::ffff:a.b.c.d, ::a.b.c.d
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isPrivateIp4(v4(g6, g7)); // NAT64
  if (g0 === 0x2002) return isPrivateIp4(v4(g1, g2)); // 6to4
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00 || (g0 === 0x2001 && g1 === 0xdb8);
}

export function validateRef(ref: string): string {
  if (!REF.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) throw new ApiError(400, "invalid_git_ref", "Ungültiger Ref (Branch, Tag oder Commit)");
  return ref;
}

export function validateSubdir(subdir: string): string {
  const s = subdir.replace(/\/+$/, "");
  if (s === "") return "";
  if (pathProblem(s) !== null) throw new ApiError(400, "invalid_git_subdir", "Ungültiger Unterordner");
  return s;
}

/** URL ohne alles, was nach Zugangsdaten aussehen könnte (für Index und Log) */
export const safeUrl = (url: string): string => url;

export interface FetchedSkill {
  commit: string;
  files: SkillFile[];
}

export interface GitDeps {
  dataDir: string;
  /** Nur für Tests: lokale Pfade als URL erlauben */
  allowLocal?: boolean;
  timeoutMs?: number;
  /** Namensauflösung (alle Adressen); Standard `dns.lookup(all)`. Injizierbar für Tests */
  resolve?: (host: string) => Promise<string[]>;
  /** Git-Aufruf; Standard `execFile("git", …)`. Injizierbar für Tests */
  runGit?: (args: string[], cwd: string, timeoutMs: number) => Promise<Buffer>;
}

const defaultResolve = async (host: string): Promise<string[]> => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** `http.curloptResolve` gibt es ab git 2.37 */
export function supportsPinning(versionOutput: string): boolean {
  const m = /(\d+)\.(\d+)/.exec(versionOutput);
  return m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 37));
}

function git(args: string[], cwd: string, timeoutMs: number, input?: Buffer, maxBuffer = MAX_SKILL_BYTES + 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const run = execFile as unknown as (file: string, args: string[], options: object, cb: (error: Error | null, stdout: Buffer | string, stderr: Buffer | string) => void) => { stdin?: { end(data: Buffer): void } | null };
    const child = run(
      "git",
      ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.file.allow=never", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      {
        cwd, timeout: timeoutMs, maxBuffer, encoding: "buffer", killSignal: "SIGKILL",
        env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ASKPASS: "/bin/true", LC_ALL: "C" },
      },
      (error: Error | null, stdout: Buffer | string, stderr: Buffer | string) => {
        if (error) reject(new Error(`git ${args[0]} fehlgeschlagen: ${stderr.toString("utf8").split("\n")[0]?.slice(0, 200) ?? ""}`));
        else resolve(Buffer.from(stdout));
      },
    );
    if (input) child.stdin?.end(input);
  });
}

export class GitFetcher {
  constructor(private readonly deps: GitDeps) {}

  /** `-c`-Argumente für den Fetch: Weiterleitungen aus und die geprüften Adressen festgenagelt (fail closed ohne Pinning) */
  private async networkArgs(url: string, run: (args: string[], cwd: string, ms: number) => Promise<Buffer>, timeout: number): Promise<string[]> {
    const u = new URL(url);
    if (u.port !== "" && u.port !== "443") throw new ApiError(400, "invalid_git_url", "Ungültige Git-URL: nur der Standard-Port 443 ist erlaubt");
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const redirects = ["-c", "http.followRedirects=false"];
    if (isIP(host) !== 0) {
      if (isPrivateIp(host)) throw new ApiError(400, "invalid_git_url", "Ungültige Git-URL: interne Adresse");
      return redirects;
    }
    let addrs: string[];
    try {
      addrs = await (this.deps.resolve ?? defaultResolve)(host);
    } catch {
      throw new ApiError(422, "git_failed", "Die Git-Quelle ließ sich nicht lesen: Der Host lässt sich nicht auflösen");
    }
    if (addrs.length === 0) throw new ApiError(422, "git_failed", "Die Git-Quelle ließ sich nicht lesen: Der Host hat keine Adresse");
    if (addrs.some((a) => isPrivateIp(a))) throw new ApiError(400, "invalid_git_url", "Ungültige Git-URL: der Host zeigt auf eine interne Adresse");
    let version = "";
    try {
      version = (await run(["--version"], this.deps.dataDir, timeout)).toString("utf8");
    } catch {
      // unbekannte Version gilt als nicht unterstützt
    }
    if (!supportsPinning(version)) throw new ApiError(422, "git_unsupported", "Git-Quellen werden nicht unterstützt: die installierte git-Version kann die geprüfte Adresse nicht festnageln (ab 2.37 nötig). Zip-Upload bleibt möglich.");
    return [...redirects, "-c", `http.curloptResolve=${host}:443:${addrs.map((a) => (a.includes(":") ? `[${a}]` : a)).join(",")}`];
  }

  /** Holt `ref` (Tiefe 1) und liest den Baum unter `subdir`; Ergebnis ist auf den aufgelösten Commit festgelegt */
  async fetch(rawUrl: string, ref: string, subdir: string): Promise<FetchedSkill & { url: string }> {
    const url = validateGitUrl(rawUrl, this.deps.allowLocal === undefined ? {} : { allowLocal: this.deps.allowLocal });
    validateRef(ref);
    const dir = validateSubdir(subdir);
    const timeout = this.deps.timeoutMs ?? GIT_TIMEOUT_MS;
    const run = this.deps.runGit ?? git;
    // Vor jedem Netzzugriff: Host auflösen, interne Adressen ablehnen, Adressen festnageln, Weiterleitungen abschalten
    const net = this.deps.allowLocal === true && url.startsWith("/") ? [] : await this.networkArgs(url, run, timeout);
    const work = join(this.deps.dataDir, "tmp", `skill-git-${randomBytes(6).toString("hex")}`);
    await mkdir(work, { recursive: true });
    try {
      await run(["init", "--quiet", "--bare"], work, timeout);
      const fetchArgs = ["fetch", "--quiet", "--depth", "1", "--no-tags", "--no-recurse-submodules", "--", url, ref];
      await run(this.deps.allowLocal === true ? ["-c", "protocol.file.allow=always", ...net, ...fetchArgs] : [...net, ...fetchArgs], work, timeout);
      const commit = (await run(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], work, timeout)).toString("utf8").trim();
      if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error("Commit nicht aufgelöst");
      const treeish = dir === "" ? `${commit}^{tree}` : `${commit}:${dir}`;
      const listing = (await run(["ls-tree", "-r", "-z", "-l", treeish], work, timeout)).toString("utf8");
      const entries = listing.split("\0").filter((e) => e !== "");
      if (entries.length > MAX_SKILL_FILES * 2) throw new ApiError(422, "invalid_skill", `Der Ordner hat mehr als ${MAX_SKILL_FILES} Dateien`);
      const parsed = entries.map((e) => {
        const m = /^(\d{6}) (\w+) ([0-9a-f]+)\s+(-|\d+)\t([\s\S]*)$/.exec(e);
        if (!m) throw new Error("Unlesbare Ausgabe von git ls-tree");
        return { mode: m[1] as string, type: m[2] as string, sha: m[3] as string, size: m[4] === "-" ? 0 : Number(m[4]), path: m[5] as string };
      });
      if (parsed.reduce((n, p) => n + p.size, 0) > MAX_SKILL_BYTES) throw new ApiError(422, "invalid_skill", `Der Ordner ist größer als ${MAX_SKILL_BYTES} Bytes`);
      const files: SkillFile[] = [];
      for (const p of parsed) {
        const kind = p.mode === "120000" ? "symlink" : p.type === "blob" ? "file" : "other";
        const data = kind === "file" ? await run(["cat-file", "blob", p.sha], work, timeout) : Buffer.alloc(0);
        files.push({ path: p.path, data, mode: p.mode === "100755" ? 0o755 : 0o644, kind });
      }
      return { url, commit, files };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(422, "git_failed", `Die Git-Quelle ließ sich nicht lesen: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

export const MAX_DIFF_CHARS = 20_000;
const MAX_DIFF_LINES = 1500;

export interface SkillDiff {
  added: string[];
  changed: string[];
  removed: string[];
  /** Neue oder geänderte Dateien mit Ausführungsbit, Skriptendung oder Shebang, die im alten Stand keine Skripte waren */
  newScripts: string[];
  /** Zeilen im Format `+`/`-`/` ` je Datei, begrenzt */
  text: { path: string; lines: string[] }[];
  truncated: boolean;
}

const isScriptFile = (f: SkillFile): boolean => ((f.mode ?? 0) & 0o111) !== 0 || /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|ps1)$/i.test(f.path) || f.data.subarray(0, 2).toString() === "#!";
const isBinary = (d: Buffer): boolean => d.subarray(0, 8000).includes(0);

export function diffTrees(oldFiles: readonly SkillFile[], newFiles: readonly SkillFile[]): SkillDiff {
  const o = new Map(oldFiles.map((f) => [f.path, f]));
  const n = new Map(newFiles.map((f) => [f.path, f]));
  const added = [...n.keys()].filter((p) => !o.has(p)).sort();
  const removed = [...o.keys()].filter((p) => !n.has(p)).sort();
  const changed = [...n.keys()].filter((p) => o.has(p) && (!(o.get(p) as SkillFile).data.equals((n.get(p) as SkillFile).data) || (((o.get(p) as SkillFile).mode ?? 0) & 0o111) !== (((n.get(p) as SkillFile).mode ?? 0) & 0o111))).sort();
  const newScripts = [...added, ...changed].filter((p) => {
    const nf = n.get(p) as SkillFile;
    const of = o.get(p);
    return isScriptFile(nf) && (of === undefined || !isScriptFile(of));
  });
  const text: SkillDiff["text"] = [];
  let budget = MAX_DIFF_CHARS;
  let truncated = false;
  for (const p of [...added, ...changed, ...removed]) {
    if (budget <= 0) {
      truncated = true;
      break;
    }
    const before = o.get(p);
    const after = n.get(p);
    if ((before && isBinary(before.data)) || (after && isBinary(after.data))) {
      text.push({ path: p, lines: ["(Binärdatei)"] });
      continue;
    }
    const lines = lineDiff(before ? before.data.toString("utf8").split("\n") : [], after ? after.data.toString("utf8").split("\n") : []);
    const out: string[] = [];
    for (const l of lines) {
      if (budget - l.length < 0) {
        truncated = true;
        break;
      }
      budget -= l.length + 1;
      out.push(l);
    }
    text.push({ path: p, lines: out });
  }
  return { added, changed, removed, newScripts, text, truncated };
}

/** Zeilendiff über die längste gemeinsame Teilfolge, ohne unveränderte Zeilen (nur Änderungen mit `+`/`-`) */
function lineDiff(a: string[], b: string[]): string[] {
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return [`(zu groß für den Textvergleich: ${a.length} → ${b.length} Zeilen)`];
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) (dp[i] as number[])[j] = a[i] === b[j] ? ((dp[i + 1] as number[])[j + 1] as number) + 1 : Math.max((dp[i + 1] as number[])[j] as number, (dp[i] as number[])[j + 1] as number);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (j < b.length && (i === a.length || ((dp[i] as number[])[j + 1] as number) > ((dp[i + 1] as number[])[j] as number))) out.push(`+ ${b[j++]}`);
    else out.push(`- ${a[i++]}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Update in zwei Schritten
// ---------------------------------------------------------------------------

export interface PreviewResult {
  upToDate: boolean;
  name: string;
  currentCommit: string | undefined;
  commit: string;
  stand: string;
  check: Pick<SkillCheck, "ok" | "errors"> & { info?: SkillCheck["info"] };
  diff: SkillDiff;
  /** Nur wenn die Prüfung besteht und es etwas zu ändern gibt */
  token?: string;
}

const PREVIEW_TTL_MS = 15 * 60_000;
const MAX_PREVIEWS = 20;

export class SkillUpdates {
  private readonly previews = new Map<string, { name: string; commit: string; files: SkillFile[]; git: NonNullable<StandInfo["git"]>; expires: number }>();

  constructor(private readonly deps: { store: SkillStore; fetcher: Pick<GitFetcher, "fetch">; now: () => Date }) {}

  async addFromGit(input: { url: string; ref?: string; subdir?: string }, by: string): Promise<{ name: string; stand: string; commit: string; created: boolean; scripts: boolean }> {
    const ref = input.ref ?? "HEAD";
    const subdir = input.subdir ?? "";
    const fetched = await this.deps.fetcher.fetch(input.url, ref, subdir);
    const result = await this.deps.store.add(fetched.files, { source: "git", git: { url: fetched.url, commit: fetched.commit, ...(ref === "HEAD" ? {} : { ref }), ...(subdir === "" ? {} : { subdir }) }, by });
    return { ...result, commit: fetched.commit, scripts: validateSkillTree(fetched.files).info?.scripts ?? false };
  }

  async preview(name: string): Promise<PreviewResult> {
    const skill = await this.deps.store.get(name);
    if (!skill) throw new ApiError(404, "not_found", "Skill nicht gefunden");
    const cur = (skill.stands as StandInfo[]).find((s) => s.stand === skill.current);
    if (cur?.source !== "git" || !cur.git) throw new ApiError(409, "not_git", "Nur Skills aus einer Git-Quelle lassen sich so aktualisieren");
    const fetched = await this.deps.fetcher.fetch(cur.git.url, cur.git.ref ?? "HEAD", cur.git.subdir ?? "");
    const oldFiles = await this.deps.store.readTree(name, skill.current);
    const check = validateSkillTree(fetched.files, { expectedName: name });
    const stand = standOf(fetched.files);
    const diff = diffTrees(oldFiles, fetched.files);
    const upToDate = stand === skill.current;
    const base = { upToDate, name, currentCommit: cur.git.commit, commit: fetched.commit, stand, check: { ok: check.ok, errors: check.errors, ...(check.info ? { info: check.info } : {}) }, diff };
    if (!check.ok || upToDate) return base;
    this.gc();
    const token = randomBytes(18).toString("base64url");
    this.previews.set(token, { name, commit: fetched.commit, files: fetched.files, git: { ...cur.git, url: fetched.url, commit: fetched.commit }, expires: this.deps.now().getTime() + PREVIEW_TTL_MS });
    return { ...base, token };
  }

  async apply(name: string, input: { token: string; commit: string }, by: string): Promise<{ name: string; stand: string; commit: string }> {
    const p = this.previews.get(input.token);
    this.previews.delete(input.token); // einmalig
    if (!p || p.expires < this.deps.now().getTime() || p.name !== name) throw new ApiError(409, "preview_expired", "Die Vorschau ist abgelaufen oder gehört nicht zu diesem Skill; bitte neu laden");
    if (p.commit !== input.commit) throw new ApiError(409, "commit_mismatch", "Der bestätigte Commit passt nicht zur Vorschau");
    const result = await this.deps.store.add(p.files, { source: "git", git: p.git, by, expectedName: name });
    await this.deps.store.prune().catch(() => undefined);
    return { name, stand: result.stand, commit: p.commit };
  }

  private gc(): void {
    const now = this.deps.now().getTime();
    for (const [t, p] of this.previews) if (p.expires < now) this.previews.delete(t);
    while (this.previews.size >= MAX_PREVIEWS) this.previews.delete(this.previews.keys().next().value as string);
  }
}
