// Wächter-Tests: startet nur die Vollständigkeits- und Spiegel-Tests aus scripts/guards.txt (je Paket ein vitest-Lauf).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Einträge der Liste: Kommentare (#) und Leerzeilen entfallen */
export function parseGuardList(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/** Gruppiert Pfade `apps/<paket>/…` nach Paketordner; Pfade je Paket relativ zum Paket */
export function groupByPackage(files) {
  const groups = new Map();
  for (const f of files) {
    const m = /^(apps\/[^/]+|packages\/[^/]+|plugins\/[^/]+\/[^/]+)\/(.+)$/.exec(f);
    if (m === null) throw new Error(`Eintrag ohne Paketordner: ${f}`);
    const list = groups.get(m[1]) ?? [];
    list.push(m[2]);
    groups.set(m[1], list);
  }
  return groups;
}

function main() {
  const files = parseGuardList(readFileSync(join(ROOT, "scripts/guards.txt"), "utf8"));
  const missing = files.filter((f) => !existsSync(join(ROOT, f)));
  if (missing.length > 0) {
    console.error(`test:guards: Testdateien fehlen (scripts/guards.txt anpassen):\n${missing.map((m) => `  ${m}`).join("\n")}`);
    process.exit(2);
  }
  const start = Date.now();
  let red = 0;
  for (const [dir, rel] of groupByPackage(files)) {
    const pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")).name;
    const r = spawnSync("pnpm", ["--filter", pkg, "exec", "vitest", "run", ...rel], { cwd: ROOT, stdio: "inherit" });
    if (r.status !== 0) red++;
  }
  const secs = Math.round((Date.now() - start) / 1000);
  console.log(`test:guards: ${red === 0 ? "grün" : `rot (${red} Paket(e))`}, ${files.length} Dateien, ${secs} s`);
  process.exit(red === 0 ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
