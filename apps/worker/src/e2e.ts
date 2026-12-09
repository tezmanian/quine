import type { Workspace } from "@quine/plugin-sdk";

/**
 * Erkennung „Projekt hat e2e-Tests“ (Playwright): Der Worker sucht in der Sandbox nach `playwright.config.{ts,js,mjs,cts,mts}`
 * bis Tiefe 3 (ohne `node_modules` und `.git`). Bewusst einfach: Bei Fehler, Zeitüberschreitung oder ohne Treffer gilt „kein e2e“.
 */
export type E2eInfo = { found: false } | { found: true; /** Ordner der Konfiguration relativ zum Klon, `.` für die Wurzel */ configDir: string };

const ROOT = "/workspace";
const CONFIG = /^playwright\.config\.(?:ts|js|mjs|cts|mts)$/;
export const DETECT_E2E_TIMEOUT_MS = 15_000;

export async function detectE2e(ws: Pick<Workspace, "spawn">): Promise<E2eInfo> {
  try {
    const proc = ws.spawn(
      ["find", ROOT, "-maxdepth", "4", "(", "-name", "node_modules", "-o", "-name", ".git", ")", "-prune", "-o", "-type", "f", "-name", "playwright.config.*", "-print"],
      { timeoutMs: DETECT_E2E_TIMEOUT_MS },
    );
    const dirs: string[] = [];
    for await (const line of proc.lines) {
      const path = line.trim();
      if (!path.startsWith(`${ROOT}/`)) continue;
      const rel = path.slice(ROOT.length + 1);
      const slash = rel.lastIndexOf("/");
      const name = slash < 0 ? rel : rel.slice(slash + 1);
      if (!CONFIG.test(name)) continue;
      dirs.push(slash < 0 ? "." : rel.slice(0, slash));
    }
    const { code } = await proc.wait();
    // find kann bei einzelnen unlesbaren Ordnern mit Code 1 enden, die Treffer gelten trotzdem; 124 = Zeitüberschreitung
    if (code === 124) return { found: false };
    const best = dirs.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
    return best === undefined ? { found: false } : { found: true, configDir: best };
  } catch {
    return { found: false };
  }
}
