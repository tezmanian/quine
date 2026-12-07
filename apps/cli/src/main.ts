import { writeFileSync } from "node:fs";
import { runAcceptance, formatReport } from "./acceptance.js";
import { loadContext } from "./context.js";
import { formatResults, runDoctor } from "./doctor.js";
import { useColor } from "./output.js";
import { StartError, startAll } from "./start.js";
import { exitWhenIdle } from "./exit.js";
import { stopRecorded } from "./pidfile.js";

const HELP = `Quine

  pnpm quine                      startet Server, Worker und Web-UI (aus dem Build); Strg+C beendet alles
  pnpm quine doctor [--fix]       prüft die Einrichtung; --fix legt Datenordner und QUINE_WORKER_TOKEN an
                  [--repo owner/name]   zusätzliches Repo für die Prüfung des GitHub-Tokens (wiederholbar)
  pnpm quine stop                 beendet übrig gebliebene Quine-Prozesse (PID-Datei im Datenordner)
  pnpm quine acceptance --repo owner/name [--merge] [--report datei.md] [--timeout-min n]
                                  Abnahme von Phase 1 gegen eine laufende Instanz und ein Test-Repo
                                  (eindeutige Aufgabe je Lauf; ohne --merge wird der PR geschlossen, der Branch gelöscht)
`;

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
function options(args: string[], name: string): string[] {
  return args.flatMap((a, i) => (a === `--${name}` && args[i + 1] !== undefined ? [args[i + 1] as string] : []));
}

async function main(argv: string[]): Promise<number> {
  const [command = "start", ...args] = argv;
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return 0;
  }
  const ctx = loadContext();

  if (command === "start") return startAll(ctx);

  if (command === "stop") {
    const stopped = await stopRecorded(ctx.dataDir);
    console.log(stopped.length === 0 ? "Keine laufenden Quine-Prozesse gefunden." : `Beendet: ${stopped.map((p) => `${p.name} (${p.pid})`).join(", ")}`);
    return 0;
  }

  if (command === "doctor") {
    const { results, fixes } = await runDoctor(ctx, { fix: args.includes("--fix"), repos: options(args, "repo") });
    for (const fix of fixes) console.log(`Behoben: ${fix}`);
    if (fixes.length > 0) console.log("");
    console.log(formatResults(results, useColor(process.stdout)));
    return results.some((r) => r.level === "fail") ? 1 : 0;
  }

  if (command === "acceptance") {
    const repo = option(args, "repo");
    if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      console.error("Aufruf: pnpm quine acceptance --repo owner/name [--merge] [--report datei.md] [--timeout-min n]");
      return 2;
    }
    const githubToken = ctx.env["GITHUB_TOKEN"];
    if (!githubToken) {
      console.error("GITHUB_TOKEN fehlt (Umgebung oder .env im Datenordner).");
      return 2;
    }
    const minutes = Number(option(args, "timeout-min") ?? "45");
    const report = await runAcceptance({
      repo,
      serverUrl: ctx.serverUrl,
      uiToken: ctx.env["QUINE_UI_TOKEN"],
      githubToken,
      merge: args.includes("--merge"),
      buildTimeoutMs: minutes * 60_000,
      log: (line) => console.log(line),
    });
    const text = formatReport(report);
    console.log(`\n${text}`);
    const file = option(args, "report");
    if (file) writeFileSync(file, `${text}\n`);
    return report.ok ? 0 : 1;
  }

  console.error(`Unbekannter Befehl: ${command}\n\n${HELP}`);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => exitWhenIdle(code),
  (error: unknown) => {
    if (error instanceof StartError) {
      console.error(`\n${error.message}`);
      for (const hint of error.hints) console.error(`  → ${hint}`);
    } else {
      console.error("[quine] Fehler:", error instanceof Error ? error.message : error);
    }
    exitWhenIdle(1);
  },
);
