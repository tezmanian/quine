import type { Workspace } from "@quine/plugin-sdk";

/**
 * Subagent-Definitionen des Arbeitsbaums (Entscheidung 0049, Baustein A).
 *
 * Die CLI 2.1.330 lädt mit `--setting-sources project` `.claude/agents/` des Arbeitsbaums, also des PR-Branches (VERIFIED.md). Ein Agent, der
 * dort eine Datei anlegt, könnte sich so einen Subagent mit eigenen Rechten bauen. Deshalb wird das Verzeichnis vor dem Lauf in das
 * Konfigurationsverzeichnis des Laufs (tmpfs) verschoben und danach zurückgelegt. Was der Agent in der Zwischenzeit dort anlegt oder ändert,
 * wird verworfen und gemeldet (nie stilles Weiterreichen in den Commit). Fehlt der Ordner im Konfigurationsverzeichnis (Absturz, Verschieben
 * misslungen), stellt `restoreWorktreeAgents` ihn aus dem Commit vor dem Lauf wieder her; der Worker prüft zusätzlich vor Commit und Push (`apps/worker/src/agent-defs-reset.ts`).
 */

export const AGENTS_PATH = ".claude/agents";
const SAVED_NAME = "worktree-agents";
const TIMEOUT_MS = 30_000;

export interface HiddenAgents {
  /** Ordner, in den verschoben wurde (Konfigurationsverzeichnis des Laufs) */
  configDir: string;
  /** Der Pfad gab es im Arbeitsbaum (auch als Datei oder Symlink) */
  present: boolean;
  /** Dateinamen der ausgeblendeten Definitionen (nur für das Live-Log) */
  names: string[];
  /** `restoreWorktreeAgents` lief schon erfolgreich */
  restored: boolean;
  /**
   * Das Ausblenden ist nicht bestätigt (vorbelegtes Handle, `hideWorktreeAgents` wurde noch nicht ohne Fehler beendet): Fehlt dann das
   * Original im Konfigurationsverzeichnis, ist das Verschieben nicht gelaufen und der Ordner im Arbeitsbaum unverändert; er bleibt unberührt.
   */
  unconfirmed?: boolean;
  /** Commit vor dem Lauf; Quelle der Wiederherstellung aus Git (nicht `HEAD`, den der Agent per Commit verschieben kann) */
  baseSha?: string;
}

export interface RestoreResult {
  /** Der Agent hat den Pfad während des Laufs angelegt oder neu angelegt; das wurde verworfen */
  discarded: boolean;
}

/**
 * Verschiebt `.claude/agents` aus dem Arbeitsbaum nach `<configDir>/worktree-agents`. Wirft bei jedem Fehler (fail closed: Der Lauf startet
 * dann nicht). Der Aufrufer ruft `restoreWorktreeAgents` immer auf, sobald er `hideWorktreeAgents` angefangen hat (mit einem Handle `present: true`,
 * falls das Ausblenden scheitert: Das Verschieben könnte schon gelaufen sein).
 */
export async function hideWorktreeAgents(ws: Workspace, configDir: string): Promise<HiddenAgents> {
  const handle: HiddenAgents = { configDir, present: false, names: [], restored: false };
  const head = await ws.exec(["git", "-c", `safe.directory=${ws.path}`, "-C", ws.path, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: TIMEOUT_MS }).catch(() => undefined);
  const sha = head?.code === 0 ? head.stdout.trim() : "";
  if (/^[0-9a-f]{40,64}$/.test(sha)) handle.baseSha = sha;
  const script = [
    'src="$1/$3"; saved="$2/$4"',
    'if [ -e "$src" ] || [ -L "$src" ]; then',
    '  mv -- "$src" "$saved" || exit 1',
    '  echo present',
    '  if [ -d "$saved" ] && [ ! -L "$saved" ]; then ls -1A -- "$saved"; fi',
    "else",
    "  echo absent",
    "fi",
  ].join("\n");
  const r = await ws.exec(["sh", "-c", script, "sh", ws.path, configDir, AGENTS_PATH, SAVED_NAME], { timeoutMs: TIMEOUT_MS });
  const [state, ...names] = r.stdout.split("\n").filter((l) => l !== "");
  if (r.code !== 0 || (state !== "present" && state !== "absent")) {
    throw new Error(`Definitionen des Arbeitsbaums (${AGENTS_PATH}) konnten nicht ausgeblendet werden: ${r.stderr.trim().slice(0, 200) || `Code ${r.code}`}`);
  }
  handle.present = state === "present";
  handle.names = names;
  handle.unconfirmed = false;
  return handle;
}

/**
 * Stellt den Zustand des Arbeitsbaums her: Alles, was jetzt unter `.claude/agents` liegt, wird entfernt (vom Agenten geschrieben, wird
 * gemeldet); lag der Ordner vorher dort, kommt das Original aus dem Konfigurationsverzeichnis zurück. Fehlt das Original, wird der Pfad
 * aus dem Commit vor dem Lauf (`baseSha`, sonst `HEAD`) neu erzeugt (steht er dort nicht, bleibt er weg). Idempotent; wirft bei Fehlern.
 */
export async function restoreWorktreeAgents(ws: Workspace, handle: HiddenAgents): Promise<RestoreResult> {
  if (handle.restored) return { discarded: false };
  const script = [
    'dst="$1/$3"; saved="$2/$4"; present="$5"; unconfirmed="$6"; ref="$7"; changed=no',
    'if [ "$unconfirmed" = yes ] && [ ! -e "$saved" ] && [ ! -L "$saved" ]; then echo no; exit 0; fi',
    'if [ -e "$dst" ] || [ -L "$dst" ]; then changed=yes; rm -rf -- "$dst" || exit 1; fi',
    'if [ -e "$saved" ] || [ -L "$saved" ]; then',
    '  mkdir -p -- "$(dirname -- "$dst")" && mv -- "$saved" "$dst" || exit 1',
    'elif [ "$present" = yes ]; then',
    '  if [ -n "$(git -c safe.directory="$1" -C "$1" ls-tree --name-only "$ref" -- "$3")" ]; then',
    '    git -c safe.directory="$1" -c core.hooksPath=/dev/null -C "$1" checkout "$ref" -- "$3" || exit 1',
    "  fi",
    "fi",
    'echo "$changed"',
  ].join("\n");
  const r = await ws.exec(["sh", "-c", script, "sh", ws.path, handle.configDir, AGENTS_PATH, SAVED_NAME, handle.present ? "yes" : "no", handle.unconfirmed === true ? "yes" : "no", handle.baseSha ?? "HEAD"], { timeoutMs: TIMEOUT_MS });
  if (r.code !== 0) throw new Error(`Definitionen des Arbeitsbaums (${AGENTS_PATH}) konnten nicht wiederhergestellt werden: ${r.stderr.trim().slice(0, 200) || `Code ${r.code}`}`);
  handle.restored = true;
  return { discarded: r.stdout.trim() === "yes" };
}

/**
 * Nachweis über `system/init.agents` (Entscheidung 0049, Abschnitt 2): Namen, die dort stehen, aber im Arbeitsbaum liegen, dürfen nicht
 * vorkommen. Fail closed: fehlt `agents` (oder ist es kein Array aus Zeichenketten), gilt das als Verstoß.
 * `worktreeNames`: Namen der Definitionen im Arbeitsbaum (Dateiname ohne `.md`). Ergebnis: Liste der Verstöße, leer = in Ordnung.
 */
export function unexpectedAgents(initAgents: unknown, worktreeNames: readonly string[]): string[] {
  if (!Array.isArray(initAgents) || !initAgents.every((a) => typeof a === "string")) return ["init.agents fehlt oder ist kein Array"];
  const hidden = new Set(worktreeNames);
  return (initAgents as string[]).filter((a) => hidden.has(a));
}
