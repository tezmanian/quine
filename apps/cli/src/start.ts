import { existsSync } from "node:fs";
import { join } from "node:path";
import { isSet, type Context, type Env } from "./context.js";
import { useColor } from "./output.js";
import { livePids, portFree, readPids, removePids, writePids } from "./pidfile.js";
import { Supervisor, type ServiceSpec } from "./supervisor.js";

/** Secrets gehören nur den Prozessen, die sie brauchen: Die Web-UI bekommt keines davon. */
const SECRETS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "QUINE_WORKER_TOKEN"];

export class StartError extends Error {
  constructor(message: string, readonly hints: string[] = []) {
    super(message);
    this.name = "StartError";
  }
}

const clean = (env: Env, omit: readonly string[] = []): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && !omit.includes(key)) result[key] = value;
  return result;
};

/** Regel der Web-UI für Adresse und Passwort (dieselbe wie `accessMode` in apps/web). */
export function webAccessProblem(env: Env): string | undefined {
  const host = (env["QUINE_WEB_HOST"] ?? "127.0.0.1").trim().toLowerCase();
  const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
  const password = (env["QUINE_WEB_PASSWORD"] ?? "").trim();
  return loopback || password !== "" ? undefined : `QUINE_WEB_HOST=${env["QUINE_WEB_HOST"]} ist von außen erreichbar: Die Web-UI startet dafür nur mit QUINE_WEB_PASSWORD.`;
}

/** Was vor dem Start stimmen muss; alles Weitere prüft `pnpm quine doctor`. */
export function preflight(ctx: Context): void {
  const missing = [
    ["Server", join(ctx.root, "apps", "server", "dist", "main.js")],
    ["Worker", join(ctx.root, "apps", "worker", "dist", "main.js")],
    ["Web-UI", join(ctx.root, "apps", "web", ".next", "BUILD_ID")],
  ].filter(([, path]) => !existsSync(path as string));
  if (missing.length > 0) throw new StartError(`Es fehlt der Build: ${missing.map(([n]) => n).join(", ")}.`, ["pnpm install", "pnpm -r build"]);
  if (!isSet(ctx, "QUINE_WORKER_TOKEN")) {
    throw new StartError("QUINE_WORKER_TOKEN ist nicht gesetzt (Server und Worker brauchen dasselbe Token).", ["pnpm quine doctor --fix   (erzeugt es in der .env im Datenordner)"]);
  }
  const problem = webAccessProblem(ctx.env);
  if (problem) throw new StartError(problem, ["QUINE_WEB_PASSWORD in die .env im Datenordner eintragen"]);
}

/** Die drei Dienste mit ihrer Umgebung. Server und Worker teilen Datenordner und `.env`; die Web-UI bekommt keine Secrets. */
export function buildServices(ctx: Context): { server: ServiceSpec; worker: ServiceSpec; web: ServiceSpec } {
  const base = clean(ctx.env);
  base["QUINE_DATA_DIR"] = ctx.dataDir;
  base["QUINE_PORT"] = String(ctx.serverPort);
  base["QUINE_SERVER_URL"] = ctx.serverUrl;
  // Die Web-UI läuft auf ihrem Port: der Server erlaubt für den WebSocket genau diesen Ursprung, wenn nichts anderes gesetzt ist.
  base["QUINE_WEB_ORIGIN"] ??= `http://localhost:${ctx.webPort},http://127.0.0.1:${ctx.webPort}`;
  const node = process.execPath;
  const web: Record<string, string> = {};
  for (const key of ["QUINE_WEB_HOST", "QUINE_WEB_PASSWORD", "QUINE_UI_TOKEN", "QUINE_SERVER_PUBLIC_URL"]) {
    const value = ctx.env[key];
    if (value !== undefined) web[key] = value;
  }
  web["QUINE_WEB_PORT"] = String(ctx.webPort);
  web["QUINE_SERVER_URL"] = ctx.serverUrl;
  return {
    server: { name: "server", command: node, args: [join(ctx.root, "apps", "server", "dist", "main.js")], env: clean(base, ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]), cwd: ctx.root, color: "cyan" },
    worker: { name: "worker", command: node, args: [join(ctx.root, "apps", "worker", "dist", "main.js")], env: base, cwd: ctx.root, color: "magenta" },
    web: { name: "web", command: node, args: [join(ctx.root, "apps", "web", "scripts", "run.mjs")], env: clean({ ...web }, SECRETS), cwd: join(ctx.root, "apps", "web"), color: "green" },
  };
}

export async function waitForHealth(url: string, options: { timeoutMs?: number; fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void>; stillWanted?: () => boolean } = {}): Promise<boolean> {
  const { timeoutMs = 60_000, fetchFn = fetch, sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms)), stillWanted = () => true } = options;
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && stillWanted()) {
    try {
      const res = await fetchFn(`${url}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch {
      // noch nicht bereit
    }
    await sleep(300);
  }
  return false;
}

/** `pnpm quine`: Server, Worker und Web-UI als drei Prozesse aus dem Build. Gibt den Exitcode zurück. */
/** Läuft schon ein Quine, oder sind die Ports belegt? Dann mit klarer Meldung nicht starten. */
export async function checkNotRunning(ctx: Context, isPortFree: (port: number) => Promise<boolean> = (p) => portFree(p)): Promise<void> {
  const live = livePids(readPids(ctx.dataDir));
  if (live.length > 0) {
    throw new StartError(`Quine läuft bereits oder hat Prozesse übrig gelassen (${live.map((l) => `${l.name} ${l.pid}`).join(", ")}).`, ["pnpm quine stop"]);
  }
  removePids(ctx.dataDir);
  const busy: string[] = [];
  if (!(await isPortFree(ctx.serverPort))) busy.push(`${ctx.serverPort} (Server, QUINE_PORT)`);
  if (!(await isPortFree(ctx.webPort))) busy.push(`${ctx.webPort} (Web-UI, QUINE_WEB_PORT)`);
  if (busy.length > 0) {
    throw new StartError(`Port belegt: ${busy.join(", ")}. Läuft noch ein früherer Start oder ein anderes Programm?`, [
      "pnpm quine stop   (beendet übrig gebliebene Quine-Prozesse)",
      "Windows: Get-NetTCPConnection -LocalPort <port> | Select-Object OwningProcess   zeigt, wer den Port hält",
      "oder einen anderen Port in der .env setzen (QUINE_PORT, QUINE_WEB_PORT)",
    ]);
  }
}

export async function startAll(ctx: Context, io: { write?: (line: string) => void; stdout?: { isTTY?: boolean } } = {}): Promise<number> {
  preflight(ctx);
  await checkNotRunning(ctx);
  const colored = useColor(io.stdout ?? process.stdout);
  const write = io.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const supervisor = new Supervisor({ write, colored, labelWidth: 6 });
  const services = buildServices(ctx);

  let stopped = false;
  const stop = (reason: "signal" | "term"): void => {
    stopped = true;
    void supervisor.stop(reason);
  };
  const onInt = (): void => stop("signal");
  const onTerm = (): void => stop("term");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("SIGBREAK", onTerm);

  supervisor.note(`Datenordner: ${ctx.dataDir}`);
  supervisor.note(`Server: ${ctx.serverUrl} · Web-UI: http://localhost:${ctx.webPort}  (Strg+C beendet alles)`);
  const startedAt = new Date().toISOString();
  const recordPids = (): void => writePids(ctx.dataDir, { starter: process.pid, startedAt, services: supervisor.pids() });
  supervisor.launch(services.server);
  supervisor.launch(services.web);
  recordPids();
  // Der Worker wartet, bis der Server antwortet; er versucht es zwar selbst wieder, aber das gäbe nur unnötige Fehlermeldungen.
  void waitForHealth(ctx.serverUrl, { stillWanted: () => !stopped && supervisor.isRunning("server") }).then((ok) => {
    if (stopped || !supervisor.isRunning("server")) return;
    if (!ok) supervisor.note("Der Server antwortet nicht auf /health; der Worker wird trotzdem gestartet.", "red");
    supervisor.launch(services.worker);
    recordPids();
  });

  try {
    return await supervisor.wait();
  } finally {
    removePids(ctx.dataDir);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("SIGBREAK", onTerm);
  }
}
