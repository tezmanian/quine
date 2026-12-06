import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/**
 * PID-Datei von `pnpm quine` im Datenordner. Damit findet `pnpm quine stop` Dienste wieder, die ein früherer Start
 * übrig gelassen hat (z. B. unter Windows, wenn der Starter beendet wurde, bevor er seine Kinder beenden konnte).
 */
export interface PidRecord {
  starter: number;
  startedAt: string;
  services: Record<string, number>;
}

const WINDOWS = process.platform === "win32";

export function pidFile(dataDir: string): string {
  return join(dataDir, "quine.pids.json");
}

export function writePids(dataDir: string, record: PidRecord): void {
  writeFileSync(pidFile(dataDir), `${JSON.stringify(record, null, 2)}\n`);
}

export function readPids(dataDir: string): PidRecord | undefined {
  const file = pidFile(dataDir);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as PidRecord;
    if (typeof parsed.starter !== "number" || typeof parsed.services !== "object" || parsed.services === null) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function removePids(dataDir: string): void {
  rmSync(pidFile(dataDir), { force: true });
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Noch laufende Prozesse aus der PID-Datei (ohne den eigenen). */
export function livePids(record: PidRecord | undefined): { name: string; pid: number }[] {
  if (!record) return [];
  return [["starter", record.starter] as const, ...Object.entries(record.services)]
    .filter(([, pid]) => pid !== process.pid && isAlive(pid))
    .map(([name, pid]) => ({ name, pid }));
}

/** Beendet einen Prozess samt Kindprozessen. Unter Windows hart (`taskkill /T /F`), sonst erst SIGTERM, dann SIGKILL. */
export async function killTree(pid: number, graceMs = 5000, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<void> {
  if (WINDOWS) {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  for (let waited = 0; waited < graceMs && isAlive(pid); waited += 100) await sleep(100);
  if (isAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* schon weg */
    }
  }
}

/** `pnpm quine stop`: beendet alles aus der PID-Datei und entfernt sie. Liefert die beendeten Prozesse. */
export async function stopRecorded(dataDir: string): Promise<{ name: string; pid: number }[]> {
  const live = livePids(readPids(dataDir));
  // Dienste zuerst, den Starter zuletzt (sonst startet er nichts neu, aber er würde ihre Beendigung melden).
  for (const p of [...live.filter((l) => l.name !== "starter"), ...live.filter((l) => l.name === "starter")]) await killTree(p.pid);
  removePids(dataDir);
  return live;
}

/** Ist der Port auf dieser Adresse frei? */
export function portFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}
