import type { Workspace } from "@quine/plugin-sdk";
import { SAFE_GIT } from "./git-status.js";
import { AGENTS_DIR } from "./skills.js";

/**
 * Absicherung zu Entscheidung 0049, Baustein A: Das Claude-Plugin blendet `.claude/agents/` des Arbeitsbaums während des Laufs aus und legt es
 * danach zurück. Kommt es dazu nicht (Absturz von Plugin oder Container, hartes Kill nach Zeitlimit), stünde im Arbeitsbaum eine **Löschung** der
 * Agent-Definitionen, die der Commit des Workers in den PR übernähme. Der Agent kann dort außerdem per `git commit` Definitionen anlegen,
 * ändern oder löschen; das sieht das Plugin nicht. Deshalb vergleicht der Worker nach jedem Lauf (auch bei Abbruch, Zeitlimit und Limit, vor
 * Status-Prüfung, Commit und Push) `.claude/agents` mit dem **Startstand des Klons** (`startSha`, vor dem Lauf festgehalten, nicht `HEAD`) und
 * setzt Abweichungen in Arbeitsbaum und Index darauf zurück (Entscheidung 0049, Abschnitt 2: Änderungen des Agenten dort werden verworfen).
 * Der Worker committet das Ergebnis danach wie jede andere Änderung; im PR steht netto nichts unter `.claude/agents`.
 */

/** Zusammenführende Läufe (MERGE_HEAD) lösen Konflikte ggf. auch in `.claude/agents`; dort wird nichts zurückgesetzt */
async function mergeInProgress(ws: Pick<Workspace, "exec">): Promise<boolean> {
  const r = await ws.exec([...SAFE_GIT, "rev-parse", "-q", "--verify", "MERGE_HEAD"], { timeoutMs: 60_000 });
  return r.code === 0;
}

function names(stdout: string): string[] {
  return stdout.split("\0").filter((p) => p !== "" && (p === AGENTS_DIR || p.startsWith(`${AGENTS_DIR}/`)));
}

/**
 * Setzt `.claude/agents` auf den Stand von `startSha` zurück (Arbeitsbaum und Index). Gibt die geänderten Pfade zurück (leer: nichts zu tun).
 * Nicht versionierte, per `.git/info/exclude` ausgeschlossene Kopien (Entscheidung 0039) bleiben. Wirft nie; ein Git-Fehler ergibt eine leere Liste.
 */
export async function resetAgentDefs(ws: Pick<Workspace, "exec">, startSha: string | undefined): Promise<string[]> {
  if (startSha === undefined || !/^[0-9a-f]{40,64}$/.test(startSha)) return [];
  try {
    if (await mergeInProgress(ws)) return [];
    const git = [...SAFE_GIT, "--literal-pathspecs"];
    const queries = [
      ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", startSha, "--", AGENTS_DIR], // Arbeitsbaum gegen Start
      ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "--cached", startSha, "--", AGENTS_DIR], // Index gegen Start
      ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", startSha, "HEAD", "--", AGENTS_DIR], // Commits des Agenten
      ["ls-files", "-z", "--others", "--exclude-standard", "--", AGENTS_DIR], // neu angelegt, nicht versioniert
    ];
    const changed = new Set<string>();
    for (const q of queries) {
      const r = await ws.exec([...git, ...q], { timeoutMs: 60_000 });
      if (r.code !== 0) return [];
      for (const p of names(r.stdout)) changed.add(p);
    }
    if (changed.size === 0) return [];
    const paths = [...changed].sort();
    const atStart = await ws.exec([...git, "ls-tree", "-r", "--name-only", "-z", startSha, "--", AGENTS_DIR], { timeoutMs: 60_000 });
    if (atStart.code !== 0) return [];
    const inStart = new Set(names(atStart.stdout));
    // Erst alles Abweichende aus Index und Arbeitsbaum entfernen, dann die Dateien des Startstands zurückholen
    const unstage = await ws.exec([...git, "rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch", "--", ...paths], { timeoutMs: 60_000 });
    if (unstage.code !== 0) return [];
    // Nur genau diese Pfade (auch wenn ignoriert): Der Befehl läuft im Klon wie Git, nicht über einen relativen `rm`
    const remove = await ws.exec([...git, "clean", "-f", "-x", "-q", "--", ...paths], { timeoutMs: 60_000 });
    if (remove.code !== 0) return [];
    const restorable = paths.filter((p) => inStart.has(p));
    if (restorable.length > 0) {
      const restore = await ws.exec([...git, "checkout", startSha, "--", ...restorable], { timeoutMs: 60_000 });
      if (restore.code !== 0) return [];
    }
    return paths;
  } catch {
    return [];
  }
}
