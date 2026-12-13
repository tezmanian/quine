import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { Workspace } from "@quine/plugin-sdk";

/**
 * Vorschau je PR: Nach Bau und Prüfungen startet der Worker den App-Server des Projekts in der Sandbox (`preview.command`, nur auf
 * 127.0.0.1 im Container, kein veröffentlichter Port, keine Secrets in der Umgebung), macht mit Playwright Screenshots der betroffenen
 * Routen (Desktop und schmal) und gibt die Bilder samt Manifest zurück; sie gehen mit den Artefakten zum Server (`collectArtifacts`).
 * Jeder Fehler ergibt nur einen Hinweis, nie einen Abbruch des Laufs. Dieses Modul ist bewusst eigenständig (nur Node und SDK-Typen),
 * damit der e2e-Test es echt ausführen kann.
 */

export const MAX_PREVIEW_ROUTE_LINES = 30;
export const MAX_PREVIEW_ROUTES_LENGTH = 3000;
export const MAX_PREVIEW_PATHS_PER_LINE = 10;
/** Höchstzahl der fotografierten Routen je Lauf */
export const MAX_PREVIEW_ROUTES = 12;
/** Höchstgröße eines Bildes (Bytes) */
export const MAX_PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PATH_LENGTH = 200;
/** Ordner der Bilder im Satz der Artefakte */
export const PREVIEW_PREFIX = "preview/";
export const PREVIEW_MANIFEST = `${PREVIEW_PREFIX}manifest.json`;
const OUT_DIR = ".quine/preview-out";
const BASE_DIR = ".quine/preview-base";
/** Zeit, die ein Server nach SIGTERM bekommt, bevor der Worker nachhilft */
const STOP_GRACE_MS = 7_000;
const POLL_MS = 500;

export const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "narrow", width: 390, height: 844 },
] as const;
export type ViewportName = (typeof VIEWPORTS)[number]["name"];

// ---- Einstellungen ------------------------------------------------------------------------------------------------

export interface RouteRule {
  /** Datei-Muster; ohne: der Pfad gilt für jede Änderung */
  pattern?: string;
  paths: string[];
}

export interface PreviewSettings {
  enabled: boolean;
  command: string;
  port: number;
  rules: RouteRule[];
  timeoutMs: number;
  baseline: boolean;
  loginSecret: string;
  /** Hinweise zu ungültigen Teilen der Einstellungen (Zeilen werden übergangen) */
  notices: string[];
}

export const DEFAULT_PREVIEW: PreviewSettings = { enabled: false, command: "", port: 3000, rules: [], timeoutMs: 10 * 60_000, baseline: false, loginSecret: "", notices: [] };

/** Ein Pfad der Vorschau (gespiegelt aus `validatePreviewPath` des Servers); liefert die Meldung oder `null`. */
export function validatePath(path: string): string | null {
  if (path.length > MAX_PATH_LENGTH) return "zu lang";
  if (!path.startsWith("/")) return "beginnt nicht mit /";
  if (path.startsWith("//")) return "beginnt mit //";
  if (path.includes("..")) return "enthält ..";
  if (!/^\/[A-Za-z0-9._~\-/%=&?+]*$/.test(path)) return "unzulässige Zeichen";
  return null;
}

/** Ein Datei-Muster der Zuordnung: relativ zum Repo, A-Za-z0-9._- / * ?, `**` nur als Segment, kein .git/.quine */
function validatePattern(pattern: string): string | null {
  if (pattern === "" || pattern.length > 200) return "Länge";
  if (pattern.startsWith("/") || pattern.endsWith("/") || pattern.includes("\\")) return "nicht relativ";
  for (const segment of pattern.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return "Segment";
    if (!/^[A-Za-z0-9._\-*?]+$/.test(segment)) return "unzulässige Zeichen";
    if (segment.includes("**") && segment !== "**") return "**";
    if (segment === ".git" || segment === ".quine") return "reserviert";
  }
  return null;
}

/**
 * `preview.routes` lesen: eine Zeile `/pfad` oder `Muster => /pfad, /pfad2`. Ungültige Zeilen werden übergangen und als Hinweis
 * gemeldet (der Server prüft schon; das ist die zweite Prüfung). Zu viele Zeilen: der Rest wird übergangen.
 */
export function parseRoutes(raw: unknown): { rules: RouteRule[]; notices: string[] } {
  const out: { rules: RouteRule[]; notices: string[] } = { rules: [], notices: [] };
  if (raw === undefined || raw === null || raw === "") return out;
  if (typeof raw !== "string" || raw.length > MAX_PREVIEW_ROUTES_LENGTH) {
    out.notices.push("preview.routes ist ungültig und wird übergangen");
    return out;
  }
  let lines = 0;
  for (const [index, text] of raw.split(/\r?\n/).entries()) {
    const line = text.trim();
    if (line === "") continue;
    if (++lines > MAX_PREVIEW_ROUTE_LINES) {
      out.notices.push(`preview.routes: mehr als ${MAX_PREVIEW_ROUTE_LINES} Zeilen, der Rest wird übergangen`);
      break;
    }
    const arrow = line.indexOf("=>");
    const pattern = arrow >= 0 ? line.slice(0, arrow).trim() : undefined;
    const paths = (arrow >= 0 ? line.slice(arrow + 2) : line).split(",").map((p) => p.trim());
    const bad =
      (pattern !== undefined && validatePattern(pattern) !== null) ||
      paths.length > MAX_PREVIEW_PATHS_PER_LINE ||
      (pattern === undefined && paths.length > 1) ||
      paths.some((p) => validatePath(p) !== null);
    if (bad) {
      out.notices.push(`preview.routes: Zeile ${index + 1} ist ungültig und wird übergangen`);
      continue;
    }
    out.rules.push({ ...(pattern === undefined ? {} : { pattern }), paths });
  }
  return out;
}

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** `preview.*` aus den Projektwerten (ungültige Werte zählen als nicht gesetzt; Standard: aus) */
export function parsePreviewSettings(values: Readonly<Record<string, unknown>>): PreviewSettings {
  const routes = parseRoutes(values["preview.routes"]);
  const command = values["preview.command"];
  const secret = values["preview.loginSecret"];
  return {
    enabled: values["preview.enabled"] === true,
    command: typeof command === "string" && command.length <= 1000 ? command.trim() : "",
    port: isInt(values["preview.port"], 1024, 65535) ? values["preview.port"] : DEFAULT_PREVIEW.port,
    rules: routes.rules,
    timeoutMs: (isInt(values["preview.timeoutMinutes"], 1, 30) ? values["preview.timeoutMinutes"] : 10) * 60_000,
    baseline: values["preview.baseline"] === true,
    loginSecret: typeof secret === "string" && /^PREVIEW_[A-Za-z0-9_.-]{1,52}$/.test(secret) ? secret : "",
    notices: routes.notices,
  };
}

// ---- Routen -----------------------------------------------------------------------------------------------------

/** Segmentmuster mit `*` und `?` (iterativ, ohne Backtracking-Explosion) */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    const c = pattern[p];
    if (p < pattern.length && (c === "?" || c === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && c === "*") {
      star = p++;
      mark = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Pfad gegen Muster; `**` steht für null oder mehr Segmente */
export function matchPath(pattern: string, path: string): boolean {
  const pat = pattern.split("/");
  const segs = path.split("/");
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = i * (segs.length + 1) + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let result: boolean;
    if (i === pat.length) result = j === segs.length;
    else if (pat[i] === "**") result = go(i + 1, j) || (j < segs.length && go(i, j + 1));
    else result = j < segs.length && matchSegment(pat[i] as string, segs[j] as string) && go(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

export interface ResolvedRoutes {
  routes: string[];
  /** Mehr Routen als erlaubt: so viele wurden weggelassen */
  dropped: number;
}

/**
 * Routen für die geänderten Dateien. Zuordnungen (`Muster => Pfade`) gelten, wenn mindestens eine geänderte Datei passt. Reine
 * Pfad-Zeilen gelten bei jeder Änderung, wenn es keine Zuordnung gibt, sonst nur zusammen mit einem Treffer einer Zuordnung.
 * Ohne Änderung oder ohne Treffer: keine Routen (keine Vorschau). Duplikate fallen weg, die Reihenfolge der Einstellung bleibt.
 */
export function resolveRoutes(rules: readonly RouteRule[], changed: readonly string[]): ResolvedRoutes {
  if (changed.length === 0 || rules.length === 0) return { routes: [], dropped: 0 };
  const mapped = rules.filter((r) => r.pattern !== undefined);
  const hits = mapped.filter((r) => changed.some((f) => matchPath(r.pattern as string, f)));
  if (mapped.length > 0 && hits.length === 0) return { routes: [], dropped: 0 };
  const picked = rules.filter((r) => r.pattern === undefined || hits.includes(r));
  const all = [...new Set(picked.flatMap((r) => r.paths))];
  return { routes: all.slice(0, MAX_PREVIEW_ROUTES), dropped: Math.max(0, all.length - MAX_PREVIEW_ROUTES) };
}

/** Dateiname im Satz der Artefakte: `preview/<seite>/<nn>-<slug>-<breite>.png` */
export function imagePath(side: "after" | "before", index: number, route: string, viewport: ViewportName): string {
  const slug = route.replace(/[?#].*$/, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "start";
  return `${PREVIEW_PREFIX}${side}/${String(index + 1).padStart(2, "0")}-${slug}-${viewport}.png`;
}

// ---- Ablauf -----------------------------------------------------------------------------------------------------------

export interface PreviewShot {
  viewport: ViewportName;
  width: number;
  /** Zustand des Bildes nachher */
  state: "ok" | "failed";
  after?: string;
  before?: string;
  note?: string;
}

export interface PreviewManifest {
  version: 1;
  /** `ok`: alle Bilder; `partial`: einige; `failed`: keine */
  status: "ok" | "partial" | "failed";
  baseline: "off" | "ok" | "unavailable";
  routes: { route: string; shots: PreviewShot[] }[];
  notices: string[];
}

export interface PreviewResult {
  files: { path: string; data: Buffer }[];
  manifest: PreviewManifest;
}

export type PreviewWorkspace = Pick<Workspace, "path" | "hostPath" | "exec" | "spawn">;

export interface RunPreviewInput {
  ws: PreviewWorkspace;
  settings: Pick<PreviewSettings, "command" | "port" | "timeoutMs" | "baseline">;
  routes: readonly string[];
  /** Test-Konto aus dem Tresor: der Browser meldet sich per HTTP Basic an */
  login?: { user: string; password: string };
  /** Befehl, der im Worktree von main vor dem Start läuft (z. B. `sandbox.setupCommand`) */
  prepareBaseline?: string;
  /** Hinweis fürs Live-Log (bereits ohne Secrets nicht garantiert: der Aufrufer entschärft) */
  notice: (text: string) => void;
  /** Entfernt bekannte Secrets aus Ausgabe des Servers, bevor sie in einen Hinweis geht */
  scrub?: (text: string) => string;
  signal?: AbortSignal;
  /** Modul von Playwright für `require` im Container (Standard `playwright`) */
  playwrightModule?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Wird der Browser nach dem Lauf nicht gebraucht: Ordner im Klon lässt der Aufrufer unangetastet */
}

/** Umgebung des Vorschau-Servers: ausdrücklich zusammengestellt, keine Variablen des Workers, des Agents oder der Zugangsdaten */
export function previewEnv(port: number): Record<string, string> {
  return { PORT: String(port), HOST: "127.0.0.1", HOSTNAME: "127.0.0.1", NODE_ENV: "production", CI: "1", NEXT_TELEMETRY_DISABLED: "1" };
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const PORT_PROBE = 'require("net").connect(+process.argv[1],"127.0.0.1").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))';

/** Browser-Skript (läuft mit `node -` im Container); Aufgabe und Ergebnis über Umgebung und stdout */
export const SCREENSHOT_SCRIPT = `
const fs = require("fs");
const load = () => { const name = process.env.QUINE_PW_MODULE || "playwright"; try { return require(name); } catch (e) { const root = require("child_process").execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(); return require(require.resolve(name, { paths: [root] })); } };
(async () => {
  const pw = load();
  const job = JSON.parse(process.env.QUINE_PREVIEW_JOB);
  fs.mkdirSync(job.outDir, { recursive: true });
  const browser = await pw.chromium.launch();
  const results = [];
  for (const vp of job.viewports) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: "block", acceptDownloads: false, ...(job.login ? { httpCredentials: { username: job.login.user, password: job.login.password, send: "always" } } : {}) });
    await ctx.route("**/*", (route) => {
      let u; try { u = new URL(route.request().url()); } catch { return route.abort(); }
      if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "about:") return route.continue();
      if ((u.protocol === "http:" || u.protocol === "ws:") && u.hostname === "127.0.0.1" && u.port === String(job.port)) return route.continue();
      return route.abort();
    });
    for (const r of job.routes) {
      const page = await ctx.newPage();
      const file = r.files[vp.name];
      try {
        const resp = await page.goto("http://127.0.0.1:" + job.port + r.route, { waitUntil: "load", timeout: job.navTimeoutMs });
        try { await page.waitForLoadState("networkidle", { timeout: 3000 }); } catch {}
        await page.screenshot({ path: job.outDir + "/" + file, fullPage: true });
        results.push({ route: r.route, viewport: vp.name, ok: true, status: resp ? resp.status() : null });
      } catch (e) {
        results.push({ route: r.route, viewport: vp.name, ok: false, error: String((e && e.message) || e).split("\\n")[0].slice(0, 200) });
      }
      await page.close();
    }
    await ctx.close();
  }
  await browser.close();
  console.log("QUINE_PREVIEW_RESULT " + JSON.stringify(results));
})().catch((e) => { console.error(String((e && e.message) || e).split("\\n")[0]); process.exit(2); });
`;

interface ShotResult {
  route: string;
  viewport: ViewportName;
  ok: boolean;
  status?: number | null;
  error?: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Ist `data` ein PNG (Signatur)? */
export const isPng = (data: Buffer): boolean => data.length > PNG_SIGNATURE.length && data.subarray(0, 8).equals(PNG_SIGNATURE);

/**
 * Liest eine Datei unter `root` (Host-Pfad des Klons) sicher: Der Klon stammt vom Agent. Kein Symlink wird verfolgt
 * (`realpath` des Elternordners, `lstat`, `O_NOFOLLOW`), nur reguläre Dateien bis `maxBytes`. Fehler ⇒ `undefined`.
 */
export async function readCloneFile(root: string, rel: string, maxBytes: number = MAX_PREVIEW_IMAGE_BYTES): Promise<Buffer | undefined> {
  try {
    const realRoot = await realpath(root);
    const abs = resolve(realRoot, ...rel.split("/"));
    if (!abs.startsWith(realRoot + sep)) return undefined;
    const parent = await realpath(resolve(abs, ".."));
    if (parent !== realRoot && !parent.startsWith(realRoot + sep)) return undefined;
    const info = await lstat(abs);
    if (!info.isFile() || info.size > maxBytes) return undefined;
    const handle = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.ino !== info.ino || opened.size !== info.size) return undefined;
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

class Deadline {
  constructor(
    private readonly until: number,
    private readonly now: () => number,
  ) {}
  remaining(): number {
    return Math.max(0, this.until - this.now());
  }
  get over(): boolean {
    return this.remaining() <= 0;
  }
}

/** Beendet den Server: SIGTERM (über `kill`), nach Frist `fuser -k` auf den Port als Nachhilfe für Kindprozesse. Wirft nie. */
async function stopServer(proc: { kill(): Promise<void> }, ws: PreviewWorkspace, port: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  await Promise.race([proc.kill().catch(() => undefined), sleep(STOP_GRACE_MS)]);
  await ws.exec(["bash", "-c", 'command -v fuser >/dev/null 2>&1 && fuser -k -KILL "$0"/tcp >/dev/null 2>&1; exit 0', String(port)], { timeoutMs: 10_000 }).catch(() => undefined);
}

interface CaptureOutcome {
  shots: ShotResult[];
  /** Bilder (Pfad im Satz → Daten) */
  images: Map<string, Buffer>;
  error?: string;
}

/** Startet den Server in `cwd`, wartet auf den Port, macht die Bilder und beendet den Server (immer). */
async function capture(input: RunPreviewInput, side: "after" | "before", cwd: string, hostRoot: string | undefined, deadline: Deadline, now: () => number, sleep: (ms: number) => Promise<void>): Promise<CaptureOutcome> {
  const { ws, settings } = input;
  const scrub = input.scrub ?? ((t: string) => t);
  const outcome: CaptureOutcome = { shots: [], images: new Map() };
  const outRel = `${OUT_DIR}/${side}`;
  const outAbs = `${ws.path}/${outRel}`;
  const proc = ws.spawn(["bash", "-c", 'cd "$0" && exec bash -c "$1"', cwd, settings.command], { env: previewEnv(settings.port), timeoutMs: Math.max(1_000, deadline.remaining()) });
  const tail: string[] = [];
  let exited: number | undefined;
  const drain = (async () => {
    try {
      for await (const line of proc.lines) {
        tail.push(line);
        if (tail.length > 20) tail.shift();
      }
    } catch {
      /* Strom zu Ende */
    }
  })();
  const waited = proc.wait().then(
    ({ code }) => (exited = code),
    () => (exited = -1),
  );
  try {
    // 1. auf den Port warten (mit Frist; Ende des Servers bricht ab)
    let up = false;
    while (!deadline.over && exited === undefined && !input.signal?.aborted) {
      const probe = await ws.exec(["node", "-e", PORT_PROBE, String(settings.port)], { timeoutMs: 5_000 }).catch(() => ({ code: 1 }));
      if (probe.code === 0) {
        up = true;
        break;
      }
      await sleep(POLL_MS);
    }
    if (!up) {
      const detail = scrub(tail.slice(-3).join(" | ")).slice(0, 300);
      outcome.error = input.signal?.aborted ? "abgebrochen" : exited !== undefined ? `Der Server hat sich mit Code ${exited} beendet${detail ? ` (${detail})` : ""}` : "Der Server war vor Ablauf der Zeit nicht erreichbar";
      return outcome;
    }
    // 2. Browser
    await ws.exec(["rm", "-rf", outAbs], { timeoutMs: 20_000 }).catch(() => undefined);
    const routes = input.routes.map((route, i) => ({ route, files: Object.fromEntries(VIEWPORTS.map((v) => [v.name, `${imagePath(side, i, route, v.name).slice(PREVIEW_PREFIX.length + side.length + 1)}`])) }));
    const job = { port: settings.port, outDir: outAbs, viewports: VIEWPORTS, routes, navTimeoutMs: Math.min(30_000, Math.max(2_000, deadline.remaining())), ...(input.login ? { login: input.login } : {}) };
    const env: Record<string, string> = { QUINE_PREVIEW_JOB: JSON.stringify(job), ...(input.playwrightModule ? { QUINE_PW_MODULE: input.playwrightModule } : {}) };
    const shooter = ws.spawn(["node", "-"], { env, stdin: SCREENSHOT_SCRIPT, timeoutMs: Math.max(1_000, deadline.remaining()) });
    let result: string | undefined;
    const aborter = (): void => void shooter.kill().catch(() => undefined);
    input.signal?.addEventListener("abort", aborter, { once: true });
    try {
      for await (const line of shooter.lines) if (line.startsWith("QUINE_PREVIEW_RESULT ")) result = line.slice("QUINE_PREVIEW_RESULT ".length);
      const { code } = await shooter.wait();
      if (result === undefined) {
        outcome.error = code === 124 ? "Zeitlimit beim Fotografieren" : `Der Browser lieferte kein Ergebnis (${scrub(shooter.stderr().trim().split("\n").pop() ?? "").slice(0, 200)})`;
        return outcome;
      }
    } finally {
      input.signal?.removeEventListener("abort", aborter);
    }
    let parsed: ShotResult[];
    try {
      parsed = JSON.parse(result) as ShotResult[];
      if (!Array.isArray(parsed)) throw new Error("kein Array");
    } catch {
      outcome.error = "Ergebnis des Browsers nicht lesbar";
      return outcome;
    }
    // 3. Bilder sicher vom Host lesen (der Klon gehört dem Agent)
    for (const shot of parsed) {
      const index = input.routes.indexOf(shot.route);
      const vp = VIEWPORTS.find((v) => v.name === shot.viewport);
      if (index < 0 || !vp) continue;
      const path = imagePath(side, index, shot.route, vp.name);
      if (shot.ok !== true) {
        outcome.shots.push({ route: shot.route, viewport: vp.name, ok: false, ...(shot.error ? { error: scrub(String(shot.error)).slice(0, 200) } : {}) });
        continue;
      }
      const data = hostRoot === undefined ? undefined : await readCloneFile(hostRoot, `${outRel}/${path.slice(PREVIEW_PREFIX.length + side.length + 1)}`);
      if (data === undefined || !isPng(data)) {
        outcome.shots.push({ route: shot.route, viewport: vp.name, ok: false, error: "Bild nicht lesbar" });
        continue;
      }
      outcome.images.set(path, data);
      outcome.shots.push({ route: shot.route, viewport: vp.name, ok: true, status: shot.status ?? null });
    }
    return outcome;
  } finally {
    await stopServer(proc, ws, settings.port, sleep);
    await waited.catch(() => undefined);
    await Promise.race([drain, sleep(1_000)]);
    await ws.exec(["rm", "-rf", outAbs], { timeoutMs: 20_000 }).catch(() => undefined);
    void now;
  }
}

/**
 * Macht die Vorschau: Stand des Klons (nachher) und, wenn `settings.baseline`, main (vorher, zweiter Worktree). Das Zeitlimit gilt für
 * alles zusammen. Wirft nie; Fehler stehen im Manifest und in den Hinweisen.
 */
export async function runPreview(input: RunPreviewInput): Promise<PreviewResult> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? defaultSleep;
  const deadline = new Deadline(now() + input.settings.timeoutMs, now);
  const notices: string[] = [];
  const say = (text: string): void => {
    notices.push(text);
    input.notice(text);
  };
  const manifest: PreviewManifest = { version: 1, status: "failed", baseline: input.settings.baseline ? "unavailable" : "off", routes: [], notices };
  const files: PreviewResult["files"] = [];
  const result = (): PreviewResult => ({ files, manifest });
  const hostRoot = input.ws.hostPath !== undefined && input.ws.hostPath !== "" ? input.ws.hostPath : undefined;
  try {
    if (hostRoot === undefined) {
      say("Vorschau nicht erstellt: Die Sandbox nennt den Klon nicht");
      return result();
    }
    if (input.settings.command === "") {
      say("Vorschau nicht erstellt: preview.command ist leer");
      return result();
    }
    if (input.routes.length === 0) return result();

    const after = await capture(input, "after", input.ws.path, hostRoot, deadline, now, sleep);
    if (after.error !== undefined) say(`Vorschau nicht erstellt: ${after.error}`);

    let before: CaptureOutcome | undefined;
    if (input.settings.baseline && after.error === undefined && !deadline.over && !input.signal?.aborted) {
      before = await captureBaseline(input, hostRoot, deadline, now, sleep, say);
      if (before && before.error === undefined) manifest.baseline = "ok";
      else if (before?.error !== undefined) say(`Vorher nicht verfügbar: ${before.error}`);
    }

    for (const [index, route] of input.routes.entries()) {
      const shots: PreviewShot[] = [];
      for (const vp of VIEWPORTS) {
        const a = after.shots.find((s) => s.route === route && s.viewport === vp.name);
        const afterPath = imagePath("after", index, route, vp.name);
        const beforePath = imagePath("before", index, route, vp.name);
        const okAfter = a?.ok === true && after.images.has(afterPath);
        const shot: PreviewShot = { viewport: vp.name, width: vp.width, state: okAfter ? "ok" : "failed" };
        if (okAfter) shot.after = afterPath;
        else shot.note = a?.error ?? after.error ?? "kein Bild";
        if (before?.images.has(beforePath)) shot.before = beforePath;
        shots.push(shot);
      }
      manifest.routes.push({ route, shots });
    }
    for (const [path, data] of [...after.images, ...(before?.images ?? [])]) files.push({ path, data });
    const total = manifest.routes.reduce((n, r) => n + r.shots.length, 0);
    const ok = manifest.routes.reduce((n, r) => n + r.shots.filter((s) => s.state === "ok").length, 0);
    manifest.status = ok === 0 ? "failed" : ok === total ? "ok" : "partial";
    if (ok > 0 && ok < total) say(`Vorschau unvollständig: ${ok} von ${total} Bildern`);
  } catch (error) {
    say(`Vorschau fehlgeschlagen: ${(input.scrub ?? ((t: string) => t))(error instanceof Error ? error.message : String(error)).split("\n")[0]?.slice(0, 200) ?? ""}`);
  }
  return result();
}

/** Zweiter Worktree von main (`refs/remotes/origin/HEAD`), gleicher Startbefehl; räumt den Worktree immer wieder weg. */
async function captureBaseline(input: RunPreviewInput, hostRoot: string, deadline: Deadline, now: () => number, sleep: (ms: number) => Promise<void>, say: (t: string) => void): Promise<CaptureOutcome | undefined> {
  const { ws } = input;
  const dir = `${ws.path}/${BASE_DIR}`;
  const git = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
  try {
    await ws.exec([...git, "worktree", "remove", "--force", dir], { timeoutMs: 30_000 }).catch(() => undefined);
    const added = await ws.exec([...git, "worktree", "add", "--detach", dir, "refs/remotes/origin/HEAD"], { timeoutMs: Math.min(120_000, Math.max(1_000, deadline.remaining())) });
    if (added.code !== 0) return { shots: [], images: new Map(), error: "Worktree von main nicht anlegbar" };
    if (input.prepareBaseline && input.prepareBaseline.trim() !== "") {
      const prepared = await ws.exec(["bash", "-c", 'cd "$0" && exec bash -c "$1"', dir, input.prepareBaseline], { timeoutMs: Math.max(1_000, deadline.remaining()) });
      if (prepared.code !== 0) return { shots: [], images: new Map(), error: "Vorbereitung von main fehlgeschlagen" };
    }
    return await capture(input, "before", dir, hostRoot, deadline, now, sleep);
  } catch (error) {
    say("Vorher nicht verfügbar");
    return { shots: [], images: new Map(), error: error instanceof Error ? (input.scrub ?? ((t: string) => t))(error.message).split("\n")[0]?.slice(0, 200) ?? "Fehler" : "Fehler" };
  } finally {
    await ws.exec([...git, "worktree", "remove", "--force", dir], { timeoutMs: 60_000 }).catch(() => undefined);
    await ws.exec([...git, "worktree", "prune"], { timeoutMs: 30_000 }).catch(() => undefined);
  }
}

/** Geänderte Dateien (Pfad relativ zum Repo): Unterschied zum Standard-Branch plus ungetrackte; scheitert Git, ist das Ergebnis leer. */
export async function changedForPreview(ws: Pick<Workspace, "exec">): Promise<string[]> {
  const git = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
  const names = new Set<string>();
  const diff = await ws.exec([...git, "diff", "--name-only", "-z", "refs/remotes/origin/HEAD"], { timeoutMs: 60_000 }).catch(() => undefined);
  if (diff && diff.code === 0) for (const p of diff.stdout.split("\0")) if (p !== "") names.add(p);
  const untracked = await ws.exec([...git, "ls-files", "--others", "--exclude-standard", "-z"], { timeoutMs: 60_000 }).catch(() => undefined);
  if (untracked && untracked.code === 0) for (const p of untracked.stdout.split("\0")) if (p !== "") names.add(p);
  return [...names].filter((p) => !(p === ".quine" || p.startsWith(".quine/"))).slice(0, 5000);
}
