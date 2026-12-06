import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import { loadContext, type Context, type Env } from "../src/context.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

export function tempDir(prefix = "quine-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export function write(path: string, content = "x"): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** Kontext mit eigenem Hauptverzeichnis und Datenordner im Temp-Ordner; `env` ersetzt die Umgebung des Prozesses. */
export function makeContext(env: Env = {}, files: Record<string, string> = {}): Context & { tmp: string } {
  const tmp = tempDir();
  const root = join(tmp, "repo");
  mkdirSync(root, { recursive: true });
  const dataDir = join(tmp, "data");
  mkdirSync(dataDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) write(join(dataDir, name), content);
  return { ...loadContext({ QUINE_DATA_DIR: dataDir, ...env }, root), tmp };
}
