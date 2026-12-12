import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, appendFileSync, chmodSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { DEFAULT_IMAGE_VERSION } from "@quine/plugin-agent-claude-code";
import { AUTH_SECRET as CODEX_SECRET, DEFAULT_IMAGE_VERSION as CODEX_IMAGE_VERSION } from "@quine/plugin-agent-codex";
import { DEFAULT_IMAGE } from "@quine/plugin-sandbox-docker";
import { isSet, type Context } from "./context.js";
import { webAccessProblem } from "./start.js";

export type Level = "ok" | "warn" | "fail";

export interface CheckResult {
  id: string;
  label: string;
  level: Level;
  detail: string;
  /** Was zu tun ist (bei `warn` und `fail`) */
  hint?: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DoctorDeps {
  exec(file: string, args: string[], options?: { timeoutMs?: number }): Promise<ExecResult>;
  fetch: typeof fetch;
  /** Ist der Port auf 127.0.0.1 frei? */
  portFree(port: number): Promise<boolean>;
  nodeVersion: string;
}

export const MIN_NODE = [22, 0, 0] as const;
export const MIN_GIT = [2, 31, 0] as const;

export type Version = readonly [number, number, number];

export function parseVersion(text: string): Version | undefined {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : undefined;
}

/** Größer als 0, wenn `a` neuer ist als `b`. */
export function compareVersions(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

const show = (v: Version): string => v.join(".");

export const realDeps: DoctorDeps = {
  exec: (file, args, options = {}) =>
    new Promise((resolve) => {
      // Unter Windows ist pnpm ein Skript (`pnpm.cmd`) und braucht die Kommandozeile; git und docker sind echte Programme.
      // Die Argumente sind feste Werte der Prüfungen, nie Eingaben von außen.
      const viaCmd = process.platform === "win32" && file === "pnpm";
      const [program, programArgs] = viaCmd ? ["cmd.exe", ["/d", "/s", "/c", file, ...args]] : [file, args];
      execFile(program as string, programArgs as string[], { timeout: options.timeoutMs ?? 30_000, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error === null) return resolve({ code: 0, stdout, stderr });
        const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 127;
        resolve({ code, stdout, stderr: stderr || error.message });
      });
    }),
  fetch: (input, init) => fetch(input, init),
  portFree: (port) =>
    new Promise((resolve) => {
      const server = net.createServer();
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    }),
  nodeVersion: process.versions.node,
};

const firstLine = (text: string): string => (text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim().slice(0, 200);

// ---------------------------------------------------------------------------
// Einzelne Prüfungen
// ---------------------------------------------------------------------------

export function checkNode(deps: DoctorDeps): CheckResult {
  const v = parseVersion(deps.nodeVersion);
  if (v && compareVersions(v, MIN_NODE) >= 0) return { id: "node", label: "Node.js", level: "ok", detail: `${deps.nodeVersion} (nötig: ${show(MIN_NODE)} oder neuer)` };
  return { id: "node", label: "Node.js", level: "fail", detail: `${deps.nodeVersion} ist zu alt`, hint: "Node 22 oder neuer installieren (https://nodejs.org), dann ein neues Terminal öffnen" };
}

export async function checkPnpm(deps: DoctorDeps): Promise<CheckResult> {
  const r = await deps.exec("pnpm", ["--version"]);
  if (r.code === 0 && parseVersion(r.stdout)) return { id: "pnpm", label: "pnpm", level: "ok", detail: r.stdout.trim() };
  return { id: "pnpm", label: "pnpm", level: "fail", detail: "nicht gefunden", hint: "pnpm installieren: `corepack enable` (liegt Node bei) oder `npm install -g pnpm`" };
}

export async function checkGit(deps: DoctorDeps): Promise<CheckResult> {
  const r = await deps.exec("git", ["--version"]);
  const v = r.code === 0 ? parseVersion(r.stdout) : undefined;
  if (!v) return { id: "git", label: "Git", level: "fail", detail: "nicht gefunden", hint: "Git installieren (https://git-scm.com); es muss ab Version 2.31 sein" };
  if (compareVersions(v, MIN_GIT) < 0) return { id: "git", label: "Git", level: "fail", detail: `${show(v)} ist zu alt (nötig: ${show(MIN_GIT)}, wegen GIT_CONFIG_COUNT für die Zugangsdaten)`, hint: "Git aktualisieren" };
  return { id: "git", label: "Git", level: "ok", detail: `${show(v)} (nötig: ${show(MIN_GIT)} oder neuer)` };
}

export async function checkDocker(deps: DoctorDeps): Promise<CheckResult> {
  const r = await deps.exec("docker", ["version", "--format", "{{.Server.Version}}"], { timeoutMs: 20_000 });
  if (r.code === 0 && r.stdout.trim() !== "") return { id: "docker", label: "Docker", level: "ok", detail: `Server ${r.stdout.trim()} erreichbar` };
  return {
    id: "docker",
    label: "Docker",
    level: "fail",
    detail: r.code === 127 ? "`docker` nicht gefunden" : `Dienst nicht erreichbar (${firstLine(r.stderr)})`,
    hint: "Docker Desktop (Windows/macOS) starten bzw. unter Linux den Dienst `docker` starten und den Benutzer in die Gruppe `docker` aufnehmen",
  };
}

/** Konfiguration, die der Worker für Sandbox und Agent nutzt (`worker-plugins.json`), samt Standardwerten. */
export function imageSettings(ctx: Context): { image: string; expectedVersion: string } {
  let image: string = DEFAULT_IMAGE;
  let expectedVersion: string = DEFAULT_IMAGE_VERSION;
  try {
    const json = JSON.parse(readFileSync(join(ctx.dataDir, "worker-plugins.json"), "utf8")) as Record<string, Record<string, unknown>>;
    const sandbox = json["@quine/plugin-sandbox-docker"]?.["image"];
    const version = json["@quine/plugin-agent-claude-code"]?.["imageVersion"];
    if (typeof sandbox === "string" && sandbox !== "") image = sandbox;
    if (typeof version === "string" && version !== "") expectedVersion = version;
  } catch {
    // keine oder ungültige Datei: Standardwerte (der Worker meldet Fehler in der Datei selbst)
  }
  return { image, expectedVersion };
}

const CODEX_PLUGIN = "@quine/plugin-agent-codex";

/** Ist der Agent OpenAI Codex eingerichtet? Ja, wenn sein Secret gesetzt ist oder `worker-plugins.json` ihn nennt (sonst bleibt der Worker ohne Codex und die Prüfungen schweigen). */
export function codexConfigured(ctx: Context): boolean {
  if (isSet(ctx, CODEX_SECRET)) return true;
  try {
    return CODEX_PLUGIN in (JSON.parse(readFileSync(join(ctx.dataDir, "worker-plugins.json"), "utf8")) as Record<string, unknown>);
  } catch {
    return false;
  }
}

/** Secret und CLI-Version von Codex im Image (nur wenn Codex eingerichtet ist). */
export async function checkCodex(ctx: Context, deps: DoctorDeps, dockerOk: boolean, imageOk: boolean): Promise<CheckResult[]> {
  if (!codexConfigured(ctx)) return [];
  const out: CheckResult[] = [
    isSet(ctx, CODEX_SECRET)
      ? { id: `secret-${CODEX_SECRET}`, label: CODEX_SECRET, level: "ok", detail: "gesetzt" }
      : { id: `secret-${CODEX_SECRET}`, label: CODEX_SECRET, level: "warn", detail: "nicht gesetzt (Agenten mit Plugin codex laufen dann nicht)", hint: "`codex login` ausführen und den Inhalt von ~/.codex/auth.json einzeilig als CODEX_AUTH_JSON=… in die .env im Datenordner schreiben" },
  ];
  const label = "Codex im Sandbox-Image";
  if (!dockerOk || !imageOk) return [...out, { id: "image-codex", label, level: "warn", detail: "nicht geprüft (Docker oder Image fehlt)", hint: "zuerst Docker und das Sandbox-Image einrichten" }];
  const { image } = imageSettings(ctx);
  let expectedVersion: string = CODEX_IMAGE_VERSION;
  try {
    const version = (JSON.parse(readFileSync(join(ctx.dataDir, "worker-plugins.json"), "utf8")) as Record<string, Record<string, unknown>>)[CODEX_PLUGIN]?.["imageVersion"];
    if (typeof version === "string" && version !== "") expectedVersion = version;
  } catch {
    // Standardwert
  }
  const v = await deps.exec("docker", ["run", "--rm", "--network", "none", image, "codex", "--version"], { timeoutMs: 120_000 });
  const found = v.code === 0 ? parseVersion(v.stdout) : undefined;
  if (!found) return [...out, { id: "image-codex", label, level: "fail", detail: `${image}: \`codex --version\` im Image schlägt fehl (${firstLine(v.stderr || v.stdout)})`, hint: `Image neu bauen lassen: docker rmi ${image}` }];
  const expected = parseVersion(expectedVersion);
  if (expected && compareVersions(found, expected) !== 0) {
    return [...out, { id: "image-codex", label, level: "fail", detail: `${image} enthält codex ${show(found)}, konfiguriert ist imageVersion ${expectedVersion}`, hint: `docker rmi ${image} (wird beim nächsten Lauf neu gebaut) oder imageVersion von ${CODEX_PLUGIN} in ${join(ctx.dataDir, "worker-plugins.json")} anpassen` }];
  }
  return [...out, { id: "image-codex", label, level: "ok", detail: `${image} mit codex ${show(found)}` }];
}

export async function checkImage(ctx: Context, deps: DoctorDeps, dockerOk: boolean): Promise<CheckResult> {
  const { image, expectedVersion } = imageSettings(ctx);
  const label = "Sandbox-Image";
  if (!/^[a-z0-9][a-z0-9._/:@-]*$/i.test(image)) return { id: "image", label, level: "fail", detail: `ungültiger Image-Name in worker-plugins.json: ${image.slice(0, 60)}`, hint: "image muss ein gültiger Docker-Image-Name sein" };
  if (!dockerOk) return { id: "image", label, level: "warn", detail: "nicht geprüft (Docker fehlt)", hint: "zuerst Docker einrichten" };
  const present = await deps.exec("docker", ["image", "inspect", image, "--format", "{{.Id}}"], { timeoutMs: 20_000 });
  if (present.code !== 0) {
    const dockerfile = join(ctx.root, "plugins", "sandbox-docker", "image", "Dockerfile");
    return existsSync(dockerfile)
      ? { id: "image", label, level: "warn", detail: `${image} ist noch nicht gebaut`, hint: "wird beim ersten Lauf gebaut (mehrere Minuten, braucht Internet); vorab: docker build -t " + image + " plugins/sandbox-docker/image" }
      : { id: "image", label, level: "fail", detail: `${image} fehlt und plugins/sandbox-docker/image/Dockerfile auch`, hint: "Repo vollständig klonen (git pull)" };
  }
  const v = await deps.exec("docker", ["run", "--rm", "--network", "none", image, "claude", "--version"], { timeoutMs: 120_000 });
  const found = v.code === 0 ? parseVersion(v.stdout) : undefined;
  if (!found) return { id: "image", label, level: "fail", detail: `${image}: \`claude --version\` im Image schlägt fehl (${firstLine(v.stderr || v.stdout)})`, hint: `Image neu bauen lassen: docker rmi ${image}` };
  const expected = parseVersion(expectedVersion);
  if (expected && compareVersions(found, expected) !== 0) {
    return { id: "image", label, level: "fail", detail: `${image} enthält claude ${show(found)}, konfiguriert ist imageVersion ${expectedVersion}`, hint: `docker rmi ${image} (wird beim nächsten Lauf neu gebaut) oder imageVersion in ${join(ctx.dataDir, "worker-plugins.json")} anpassen` };
  }
  return { id: "image", label, level: "ok", detail: `${image} mit claude ${show(found)}` };
}

export function checkDataDir(ctx: Context, fix: boolean): CheckResult {
  const label = "Datenordner";
  try {
    if (!existsSync(ctx.dataDir)) {
      if (!fix) return { id: "data", label, level: "fail", detail: `${ctx.dataDir} gibt es noch nicht`, hint: "pnpm quine doctor --fix legt ihn an" };
      mkdirSync(ctx.dataDir, { recursive: true });
    }
    const probe = join(ctx.dataDir, `.doctor-${randomBytes(4).toString("hex")}`);
    writeFileSync(probe, "x");
    unlinkSync(probe);
    return { id: "data", label, level: "ok", detail: `${ctx.dataDir} ist beschreibbar` };
  } catch (error) {
    return { id: "data", label, level: "fail", detail: `${ctx.dataDir} ist nicht beschreibbar (${(error as NodeJS.ErrnoException).code ?? "Fehler"})`, hint: "Rechte des Ordners prüfen oder QUINE_DATA_DIR auf einen anderen Ordner setzen" };
  }
}

const SECRET_HINTS: Record<string, string> = {
  CLAUDE_CODE_OAUTH_TOKEN: "`claude setup-token` ausführen und das Token als CLAUDE_CODE_OAUTH_TOKEN=… in die .env im Datenordner schreiben",
  GITHUB_TOKEN: "fein granuliertes GitHub-Token (Contents und Pull requests je „Read and write“) als GITHUB_TOKEN=… in die .env im Datenordner schreiben",
  QUINE_WORKER_TOKEN: "pnpm quine doctor --fix erzeugt es",
};

/** Secrets: nur gesetzt oder nicht gesetzt, nie der Wert. */
export function checkSecrets(ctx: Context): CheckResult[] {
  return ["QUINE_WORKER_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN"].map((name) =>
    isSet(ctx, name)
      ? { id: `secret-${name}`, label: name, level: "ok" as const, detail: "gesetzt" }
      : { id: `secret-${name}`, label: name, level: "fail" as const, detail: "nicht gesetzt", hint: SECRET_HINTS[name] as string },
  );
}

/** Legt `QUINE_WORKER_TOKEN` in der `.env` an, wenn er fehlt. Gibt `true` zurück, wenn etwas geschrieben wurde. Der Wert wird nie ausgegeben. */
export function fixWorkerToken(ctx: Context): boolean {
  if (isSet(ctx, "QUINE_WORKER_TOKEN")) return false;
  mkdirSync(ctx.dataDir, { recursive: true });
  const token = randomBytes(32).toString("hex");
  const existing = existsSync(ctx.envFile) ? readFileSync(ctx.envFile, "utf8") : "";
  const sep = existing === "" || existing.endsWith("\n") ? "" : "\n";
  appendFileSync(ctx.envFile, `${sep}QUINE_WORKER_TOKEN=${token}\n`);
  try {
    chmodSync(ctx.envFile, 0o600); // nur der Benutzer; unter Windows ohne Wirkung
  } catch {
    // nicht überall möglich
  }
  ctx.env["QUINE_WORKER_TOKEN"] = token;
  ctx.fileEnv["QUINE_WORKER_TOKEN"] = token;
  return true;
}

/** `owner/name` aus einer GitHub-Adresse; sonst `undefined`. */
export function githubRepoOf(url: string): string | undefined {
  const m = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

async function knownRepos(ctx: Context, deps: DoctorDeps, extra: string[]): Promise<{ repos: string[]; note: string }> {
  const repos = new Set(extra);
  let note = "";
  try {
    const token = ctx.env["QUINE_UI_TOKEN"];
    const res = await deps.fetch(`${ctx.serverUrl}/api/projects`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(3000) });
    if (res.ok) for (const p of (await res.json()) as { repoUrl: string }[]) {
      const repo = githubRepoOf(p.repoUrl);
      if (repo) repos.add(repo);
    }
    else note = `Server antwortet mit HTTP ${res.status}`;
  } catch {
    note = "Server läuft nicht";
  }
  return { repos: [...repos], note };
}

/** Hat das GitHub-Token Zugriff auf die konfigurierten Repos (Projekte des Servers und `--repo`)? */
export async function checkGithubAccess(ctx: Context, deps: DoctorDeps, extraRepos: string[]): Promise<CheckResult[]> {
  const label = "GitHub-Zugriff";
  const token = ctx.env["GITHUB_TOKEN"];
  if (!isSet(ctx, "GITHUB_TOKEN") || token === undefined) return [{ id: "github", label, level: "warn", detail: "nicht geprüft (GITHUB_TOKEN fehlt)", hint: SECRET_HINTS["GITHUB_TOKEN"] as string }];
  const { repos, note } = await knownRepos(ctx, deps, extraRepos);
  if (repos.length === 0) {
    return [{ id: "github", label, level: "ok", detail: `noch kein Repo bekannt${note ? ` (${note})` : ""}; geprüft wird, sobald ein Projekt existiert oder mit --repo owner/name` }];
  }
  const results: CheckResult[] = [];
  for (const repo of repos) {
    let level: Level = "ok";
    let detail = "";
    let hint: string | undefined;
    try {
      const res = await deps.fetch(`https://api.github.com/repos/${repo}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "quine-doctor" }, signal: AbortSignal.timeout(15_000) });
      if (res.status === 200) {
        const body = (await res.json()) as { permissions?: { push?: boolean } };
        if (body.permissions?.push === false) {
          level = "fail";
          detail = "Zugriff nur lesend";
          hint = "dem Token Contents und Pull requests je „Read and write“ geben";
        } else detail = "Zugriff ok";
      } else if (res.status === 401) {
        level = "fail";
        detail = "Token ungültig oder abgelaufen (HTTP 401)";
        hint = "neues Token anlegen und GITHUB_TOKEN ersetzen";
      } else if (res.status === 404 || res.status === 403) {
        level = "fail";
        detail = `kein Zugriff oder falscher Name (HTTP ${res.status})`;
        hint = "beim fein granulierten Token dieses Repo unter „Repository access“ auswählen";
      } else {
        level = "warn";
        detail = `GitHub antwortet mit HTTP ${res.status}`;
        hint = "später noch einmal prüfen";
      }
    } catch (error) {
      level = "warn";
      detail = `GitHub nicht erreichbar (${firstLine(error instanceof Error ? error.message : String(error))})`;
      hint = "Internetverbindung prüfen";
    }
    results.push({ id: `github-${repo}`, label: `${label} ${repo}`, level, detail, ...(hint ? { hint } : {}) });
  }
  return results;
}

export async function checkPorts(ctx: Context, deps: DoctorDeps): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const [name, port] of [["Server", ctx.serverPort], ["Web-UI", ctx.webPort]] as const) {
    if (await deps.portFree(port)) {
      out.push({ id: `port-${port}`, label: `Port ${port} (${name})`, level: "ok", detail: "frei" });
      continue;
    }
    let quine = false;
    if (name === "Server") {
      try {
        quine = (await deps.fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })).ok;
      } catch {
        quine = false;
      }
    }
    out.push({
      id: `port-${port}`,
      label: `Port ${port} (${name})`,
      level: "warn",
      detail: quine ? "belegt: Quine läuft schon" : "belegt",
      hint: quine ? "ein laufendes Quine mit Strg+C beenden, bevor ein zweites startet" : name === "Server" ? "anderes Programm beenden oder QUINE_PORT ändern" : "anderes Programm beenden oder QUINE_WEB_PORT ändern",
    });
  }
  return out;
}

export function checkWebAccess(ctx: Context): CheckResult {
  const problem = webAccessProblem(ctx.env);
  return problem
    ? { id: "web-access", label: "Web-UI Zugang", level: "fail", detail: problem, hint: "QUINE_WEB_PASSWORD in die .env im Datenordner eintragen oder QUINE_WEB_HOST=127.0.0.1" }
    : { id: "web-access", label: "Web-UI Zugang", level: "ok", detail: isSet(ctx, "QUINE_WEB_PASSWORD") ? "mit Passwort" : "nur lokal (127.0.0.1)" };
}

// ---------------------------------------------------------------------------
// Build aktuell? (Entscheidung 0005: der Plugin-Host zieht dist/ der Quelle vor)
// ---------------------------------------------------------------------------

export interface BuildUnit {
  name: string;
  dir: string;
  /** Quellen, die sich auf den Build auswirken (relativ zu `dir`) */
  sources: string[];
  /** Ergebnis des Builds (relativ zu `dir`) */
  output: string;
}

export function buildUnits(root: string): BuildUnit[] {
  const lib = (name: string, rel: string): BuildUnit => ({ name, dir: join(root, rel), sources: ["src", "package.json", "tsconfig.build.json"], output: "dist" });
  const pluginDirs = existsSync(join(root, "plugins")) ? readdirSync(join(root, "plugins"), { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(root, "plugins", e.name, "src"))) : [];
  return [
    { name: "plugin-sdk", dir: join(root, "packages", "plugin-sdk"), sources: ["src", "package.json", "tsconfig.json"], output: "dist" },
    lib("core", "packages/core"),
    ...pluginDirs.map((e) => lib(`plugins/${e.name}`, `plugins/${e.name}`)),
    lib("server", "apps/server"),
    lib("worker", "apps/worker"),
    lib("cli", "apps/cli"),
    { name: "web", dir: join(root, "apps", "web"), sources: ["src", "package.json", "next.config.ts", "postcss.config.mjs"], output: ".next/BUILD_ID" },
  ].filter((u) => existsSync(u.dir));
}

const SKIP = new Set(["node_modules", "dist", ".next", "test", ".turbo"]);

/** Jüngste Änderungszeit unter `path` (Datei oder Ordner); 0, wenn es nichts gibt. */
export function newestMtime(path: string): number {
  let info;
  try {
    info = statSync(path);
  } catch {
    return 0;
  }
  if (!info.isDirectory()) return info.mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP.has(entry.name)) continue;
    newest = Math.max(newest, newestMtime(join(path, entry.name)));
  }
  return newest;
}

/** Älteste Änderungszeit der Ergebnisdateien (bei einem Ordner die der jüngsten Datei: gebaut ist, wenn alles danach neu ist). */
function outputMtime(path: string): number {
  return newestMtimeIncludingAll(path);
}

function newestMtimeIncludingAll(path: string): number {
  let info;
  try {
    info = statSync(path);
  } catch {
    return 0;
  }
  if (!info.isDirectory()) return info.mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) newest = Math.max(newest, newestMtimeIncludingAll(join(path, entry.name)));
  return newest;
}

/** Kein Build älter als die Quellen (sonst lädt der Plugin-Host das alte `dist/`). */
export function checkBuilds(root: string): CheckResult {
  const label = "Build aktuell";
  const missing: string[] = [];
  const stale: string[] = [];
  for (const unit of buildUnits(root)) {
    const built = outputMtime(join(unit.dir, unit.output));
    if (built === 0) {
      missing.push(unit.name);
      continue;
    }
    const source = Math.max(...unit.sources.map((s) => newestMtime(join(unit.dir, s))));
    if (source > built) stale.push(unit.name);
  }
  if (missing.length > 0) return { id: "build", label, level: "fail", detail: `nicht gebaut: ${missing.join(", ")}`, hint: "pnpm install && pnpm -r build" };
  if (stale.length > 0) return { id: "build", label, level: "fail", detail: `älter als die Quellen: ${stale.join(", ")} (der Plugin-Host lädt sonst das alte dist/)`, hint: "pnpm -r build" };
  return { id: "build", label, level: "ok", detail: "dist/ und .next sind neuer als die Quellen" };
}

// ---------------------------------------------------------------------------
// Alles
// ---------------------------------------------------------------------------

export interface DoctorOptions {
  fix?: boolean;
  repos?: string[];
  deps?: Partial<DoctorDeps>;
}

export async function runDoctor(ctx: Context, options: DoctorOptions = {}): Promise<{ results: CheckResult[]; fixes: string[] }> {
  const deps: DoctorDeps = { ...realDeps, ...options.deps };
  const fixes: string[] = [];
  const results: CheckResult[] = [];
  const dataDirExisted = existsSync(ctx.dataDir);
  if (options.fix) {
    if (!dataDirExisted) fixes.push(`Datenordner ${ctx.dataDir} angelegt`);
    mkdirSync(ctx.dataDir, { recursive: true });
    if (fixWorkerToken(ctx)) fixes.push(`QUINE_WORKER_TOKEN erzeugt und in ${ctx.envFile} gespeichert`);
  }
  results.push(checkNode(deps));
  results.push(await checkPnpm(deps));
  results.push(await checkGit(deps));
  const docker = await checkDocker(deps);
  results.push(docker);
  const image = await checkImage(ctx, deps, docker.level === "ok");
  results.push(image);
  results.push(checkDataDir(ctx, options.fix === true));
  results.push(...(await checkCodex(ctx, deps, docker.level === "ok", image.level === "ok")));
  results.push(...checkSecrets(ctx));
  results.push(checkWebAccess(ctx));
  results.push(...(await checkGithubAccess(ctx, deps, options.repos ?? [])));
  results.push(...(await checkPorts(ctx, deps)));
  results.push(checkBuilds(ctx.root));
  return { results, fixes };
}

const ICON: Record<Level, string> = { ok: "ok  ", warn: "Hinweis", fail: "FEHLER" };

/** Text für das Terminal: je Punkt „ok“ oder was zu tun ist. */
export function formatResults(results: readonly CheckResult[], colored: boolean): string {
  const paint = (text: string, level: Level): string => (colored ? `\u001b[${level === "ok" ? 32 : level === "warn" ? 33 : 31}m${text}\u001b[0m` : text);
  const width = Math.max(...results.map((r) => r.label.length));
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${paint(ICON[r.level].padEnd(7), r.level)} ${r.label.padEnd(width)}  ${r.detail}`);
    if (r.hint && r.level !== "ok") lines.push(`${" ".repeat(8)} ${" ".repeat(width)}  → ${r.hint}`);
  }
  const fails = results.filter((r) => r.level === "fail").length;
  const warns = results.filter((r) => r.level === "warn").length;
  lines.push("", fails > 0 ? `${fails} Punkt(e) müssen behoben werden${warns > 0 ? `, ${warns} Hinweis(e)` : ""}.` : warns > 0 ? `Bereit, mit ${warns} Hinweis(en).` : "Alles in Ordnung. Start mit: pnpm quine");
  return lines.join("\n");
}
