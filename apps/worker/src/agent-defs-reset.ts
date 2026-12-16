import type { Workspace } from "@quine/plugin-sdk";
import { SAFE_GIT } from "./git-status.js";
import { AGENTS_DIR } from "./skills.js";

/**
 * Absicherung zu Entscheidung 0049, Baustein A: Das Claude-Plugin blendet `.claude/agents/` des Arbeitsbaums während des Laufs aus und legt es
 * danach zurück. Kommt es dazu nicht (Absturz von Plugin oder Container, hartes Kill nach Zeitlimit), stünde im Arbeitsbaum eine **Löschung** der
 * Agent-Definitionen, die der Commit des Workers in den PR übernähme. Deshalb prüft der Worker nach jedem Lauf (auch bei Abbruch, Zeitlimit und
 * Limit, vor Status-Prüfung, Commit und Push) gegen `HEAD` und nimmt solche Löschungen zurück. Andere Änderungen des Agenten bleiben unberührt
 * (sichtbar im Diff); dass Definitionen des Arbeitsbaums nie wirken, stellt das Plugin sicher, nicht dieser Schritt.
 */

/** Pfade unter `.claude/agents`, die im Arbeitsbaum fehlen, aber in `HEAD` stehen (` D` oder `D ` in `git status --porcelain`) */
export function deletedAgentPaths(porcelainZ: string): string[] {
  const out: string[] = [];
  for (const entry of porcelainZ.split("\0")) {
    if (entry.length < 4 || entry[2] !== " ") continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if ((status === " D" || status === "D " || status === "AD") && (path === AGENTS_DIR || path.startsWith(`${AGENTS_DIR}/`))) out.push(path);
  }
  return out;
}

/**
 * Setzt gelöschte Definitionen in `.claude/agents` aus `HEAD` zurück. Gibt die zurückgesetzten Pfade zurück (leer: nichts zu tun).
 * Wirft nie; ein Git-Fehler ergibt eine leere Liste (der Aufrufer meldet höchstens eine Zeile).
 */
export async function resetDeletedAgentDefs(ws: Pick<Workspace, "exec">): Promise<string[]> {
  try {
    const status = await ws.exec([...SAFE_GIT, "status", "--porcelain", "-z", "--untracked-files=no", "--", AGENTS_DIR], { timeoutMs: 60_000 });
    if (status.code !== 0) return [];
    const deleted = deletedAgentPaths(status.stdout);
    if (deleted.length === 0) return [];
    const restore = await ws.exec([...SAFE_GIT, "checkout", "HEAD", "--", ...deleted], { timeoutMs: 60_000 });
    return restore.code === 0 ? deleted : [];
  } catch {
    return [];
  }
}
