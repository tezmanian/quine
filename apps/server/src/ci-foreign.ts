import type { CheckRun } from "@quine/plugin-sdk";
import { globToRegExp, parseGlobs } from "./glob.js";

/**
 * Fremde rote CI erkennen (Baustein „wackelnde Tests“): reine Funktionen ohne Ein- und Ausgabe.
 * Konservativ: Was sich keinem Paket zuordnen lässt, gilt als eigen (dann bleibt es bei der normalen Reparatur).
 */

export const DEFAULT_PACKAGE_DIRS = "apps/*, packages/*, plugins/*";

/** Muster der Paketwurzeln aus der Einstellung `ci.packageDirs` (Komma oder Zeilenumbruch getrennt). */
export function parsePackageDirs(text: string): string[] {
  return text
    .split(/[,\n]/)
    .flatMap((part) => parseGlobs(part))
    .map((p) => p.replace(/\/+$/, ""))
    .filter((p) => p !== "" && !p.includes(".."));
}

/** Das Paket (Wurzelordner) zu einem Pfad, sonst `undefined`. */
export function packageOfPath(path: string, dirs: readonly string[]): string | undefined {
  const clean = path.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  const parts = clean.split("/");
  for (const dir of dirs) {
    const depth = dir.split("/").length;
    if (parts.length <= depth) continue; // der Ordner selbst oder eine Datei auf seiner Ebene ist kein Paketinhalt
    const prefix = parts.slice(0, depth).join("/");
    if (globToRegExp(dir).test(prefix)) return prefix;
  }
  return undefined;
}

export interface ChangedPackages {
  packages: Set<string>;
  /** Geänderte Dateien außerhalb jedes Pakets (Wurzel, Workflows, Lockfile …), ohne reine Dokumentation */
  unmapped: string[];
}

export function changedPackages(files: readonly string[], dirs: readonly string[]): ChangedPackages {
  const packages = new Set<string>();
  const unmapped: string[] = [];
  for (const file of files) {
    const pkg = packageOfPath(file, dirs);
    if (pkg !== undefined) packages.add(pkg);
    else if (!/\.md$/i.test(file)) unmapped.push(file);
  }
  return { packages, unmapped };
}

const PATH_TOKEN = /[\w.@-]+(?:\/[\w.@-]+)+/g;
const FILTER_TOKEN = /--filter[= ]+["']?([\w@./-]+)/g;

/**
 * Die Pakete, die ein roter Lauf betrifft (aus Name und Log-Auszug): Pfade unter einer Paketwurzel und `pnpm --filter <name>`
 * (Name → Ordner über den letzten Namensteil; ohne Wissen über die Ordner kommt jede Paketwurzel in Frage, das ist bewusst konservativ). `undefined`, wenn nichts erkennbar ist.
 */
export function packagesOfRun(name: string, log: string, dirs: readonly string[]): Set<string> | undefined {
  const text = `${name}\n${log}`;
  const found = new Set<string>();
  for (const m of text.matchAll(PATH_TOKEN)) {
    const pkg = packageOfPath(`${m[0]}/x`, dirs);
    if (pkg !== undefined) found.add(pkg);
  }
  for (const m of text.matchAll(FILTER_TOKEN)) {
    const tail = (m[1] ?? "").split("/").pop() ?? "";
    if (tail === "") continue;
    for (const dir of dirs) {
      if (!dir.endsWith("/*")) continue;
      const pkg = `${dir.slice(0, -2)}/${tail}`;
      if (packageOfPath(`${pkg}/x`, dirs) === pkg) found.add(pkg);
    }
  }
  return found.size === 0 ? undefined : found;
}

export interface FailedRun {
  name: string;
  /** `undefined` = nicht erkennbar (gilt als eigen) */
  packages: ReadonlySet<string> | undefined;
}

/** Liegen ALLE roten Läufe außerhalb der geänderten Pakete? (Nur dann kommt „fremd“ überhaupt in Frage.) */
export function allOutside(failed: readonly FailedRun[], changed: ChangedPackages): boolean {
  if (failed.length === 0 || changed.unmapped.length > 0) return false;
  return failed.every((run) => run.packages !== undefined && [...run.packages].every((p) => !changed.packages.has(p)));
}

/** Ist jeder genannte Lauf auf dem Main-Commit (neuester Lauf je Name) abgeschlossen und grün? Ein fehlender Lauf zählt als nicht grün. */
export function greenOnMain(names: readonly string[], mainRuns: readonly CheckRun[]): boolean {
  const latest = new Map<string, CheckRun>();
  for (const run of mainRuns) {
    const old = latest.get(run.name);
    if (!old || run.id.length > old.id.length || (run.id.length === old.id.length && run.id > old.id)) latest.set(run.name, run);
  }
  return names.every((n) => {
    const run = latest.get(n);
    return run !== undefined && run.status === "completed" && run.conclusion === "success";
  });
}

/** `foreign` nur, wenn alle roten Läufe außerhalb der geänderten Pakete liegen UND derselbe Lauf auf main grün ist. */
export function classify(failed: readonly FailedRun[], changed: ChangedPackages, mainRuns: readonly CheckRun[] | undefined): "foreign" | "own" {
  if (mainRuns === undefined || !allOutside(failed, changed)) return "own";
  return greenOnMain(failed.map((r) => r.name), mainRuns) ? "foreign" : "own";
}
