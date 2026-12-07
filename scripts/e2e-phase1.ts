/**
 * Abnahme von Phase 1 (manuell, durch den Betreiber): von der Chat-Aufgabe bis zum gemergten Pull Request, gegen eine
 * LAUFENDE Quine-Instanz (`pnpm quine`) und ein Test-Repo.
 *
 *   pnpm -r build
 *   pnpm quine                                   # in einem zweiten Terminal weiterlaufen lassen
 *   pnpm e2e:phase1 -- --repo owner/name [--merge] [--report ergebnis.md] [--timeout-min 45]
 *
 * Ablauf: Projekt anlegen (oder das vorhandene zum Repo nehmen), eine Aufgabe mit eindeutigem Namen je Lauf
 * („Füge in src/abnahme/ die Funktion abnahme_<datum>_<zufall>(a, b) mit Test hinzu“) senden, Plan abwarten und freigeben,
 * Pull Request abwarten, prüfen, dass er die Funktion und einen Test enthält, und einen Bericht ausgeben. Mit `--merge` wird
 * der Pull Request gemergt und geprüft, dass die Aufgabe `done` wird; ohne `--merge` wird er geschlossen und sein Branch gelöscht.
 *
 * Gelesen werden `GITHUB_TOKEN` und `QUINE_UI_TOKEN` aus der Umgebung oder der `.env` im Datenordner (`QUINE_DATA_DIR`,
 * Standard `data/` im Repo); Adresse des Servers: `QUINE_SERVER_URL` oder `http://127.0.0.1:<QUINE_PORT>`. Tokens erscheinen nie in
 * der Ausgabe. Exitcodes: 0 bestanden, 1 nicht bestanden, 2 Voraussetzung fehlt. Braucht Node 22.18+ (führt .ts ohne Zusatzwerkzeug aus).
 */
import { writeFileSync } from "node:fs";
import { exitWhenIdle, formatReport, loadContext, runAcceptance } from "@quine/cli";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const repo = option("repo");
if (repo === undefined || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error("Aufruf: pnpm e2e:phase1 -- --repo owner/name [--merge] [--report datei.md] [--timeout-min n]");
  process.exit(2);
}
const ctx = loadContext();
const githubToken = ctx.env["GITHUB_TOKEN"];
if (githubToken === undefined) {
  console.error(`GITHUB_TOKEN fehlt (Umgebung oder ${ctx.envFile}).`);
  process.exit(2);
}

const report = await runAcceptance({
  repo,
  serverUrl: ctx.serverUrl,
  uiToken: ctx.env["QUINE_UI_TOKEN"],
  githubToken,
  merge: args.includes("--merge"),
  buildTimeoutMs: Number(option("timeout-min") ?? "45") * 60_000,
  log: (line) => console.log(line),
});
const text = formatReport(report);
console.log(`\n${text}`);
const file = option("report");
if (file) writeFileSync(file, `${text}\n`);
exitWhenIdle(report.ok ? 0 : 1); // nicht process.exit: Absturz unter Windows bei offenen fetch-Verbindungen
