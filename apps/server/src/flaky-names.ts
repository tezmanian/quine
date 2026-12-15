import type { CheckRun, Logger, ScmProvider } from "@quine/plugin-sdk";
import { redactTokenPatterns } from "./agents.js";

/**
 * Namen einzelner fehlgeschlagener Tests für die Wackler-Liste. Quelle sind die Annotations der roten Check-Läufe (vitest und
 * Playwright schreiben `::error title=…`, der Titel ist `datei:zeile:spalte › Test` bei Playwright und `datei > Suite > Test` bei vitest). Die Methode `getCheckAnnotations`
 * ist eine optionale Zusatzmethode der SCM-Plugins außerhalb des SDK (Vorschlag in inbox/2026-12-15-check-annotations.md); fehlt sie,
 * scheitert der Aufruf oder nennt keine Annotation einen Test (z. B. Fehler bei der Einrichtung), fehlt der Lauf in der Zuordnung und
 * es zählt wie bisher der Name des Laufs.
 */

type Annotation = { title?: string; message: string; path?: string; level: string };
type WithAnnotations = { getCheckAnnotations(repoUrl: string, checkId: string): Promise<Annotation[]> };
const hasAnnotations = (scm: unknown): scm is WithAnnotations => typeof (scm as Partial<WithAnnotations>).getCheckAnnotations === "function";

/** Zuordnung Name des roten Laufs → Namen der fehlgeschlagenen Tests; Läufe ohne erkannten Test fehlen */
export type FailedTests = Record<string, string[]>;

/** Höchstzahl Testnamen je Lauf und Läufe, deren Annotations gelesen werden */
export const MAX_TESTS_PER_RUN = 20;
export const MAX_RUNS_READ = 10;
const MAX_TEST_NAME = 200;

/** Eng gefasst: optional `[Projekt] › `, Dateipfad, optional `:zeile[:spalte]`, dann ` › ` (Playwright) oder ` > ` (vitest, Reporter `github-actions`) und der Name. Meldungen der Workflow-Befehle (ohne Titel) zählen nie als Test. */
const TEST_TITLE = /^(?:\[[^\]\s]+\] › )?[^\s›>]+\.[cm]?[jt]sx?(?::\d+){0,2} [›>] \S/;

/** Eine Zeile, ohne Steuerzeichen und Token-Muster, gekürzt (erst bereinigen, dann kürzen) */
export function cleanTestName(text: string): string {
  return redactTokenPatterns(text).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TEST_NAME);
}

/** Testnamen je roter Lauf aus den Annotations; Fehler je Lauf sind nur eine Warnung (höchstens eine je Aufruf). */
export async function failedTestNames(scm: ScmProvider, repoUrl: string, failed: readonly Pick<CheckRun, "id" | "name">[], log: Logger): Promise<FailedTests> {
  const out: FailedTests = {};
  if (!hasAnnotations(scm)) return out;
  let warned = false;
  for (const run of failed.slice(0, MAX_RUNS_READ)) {
    try {
      const names = new Set<string>();
      for (const a of await scm.getCheckAnnotations(repoUrl, run.id)) {
        if ((a.level !== "failure" && a.level !== "error") || typeof a.title !== "string") continue;
        const name = cleanTestName(a.title);
        if (TEST_TITLE.test(name)) names.add(name);
        if (names.size >= MAX_TESTS_PER_RUN) break;
      }
      if (names.size > 0) out[run.name] = [...names];
    } catch (error) {
      if (!warned) {
        warned = true;
        log.warn("Annotations des roten Laufs nicht lesbar; die Wackler-Liste zählt den Namen des Laufs", { message: redactTokenPatterns((error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0] ?? "").slice(0, 200) });
      }
    }
  }
  return out;
}

/** Namen für die Wackler-Liste: je Lauf seine Tests, sonst der Name des Laufs */
export const flakyNamesFor = (runNames: readonly string[], tests: FailedTests | undefined): string[] => runNames.flatMap((n) => tests?.[n] ?? [n]);
