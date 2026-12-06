// `pnpm quine …`: startet die Kommandozeile aus dem Build (apps/cli/dist). Bewusst ohne Abhängigkeiten, damit die Meldung
// auch kommt, wenn noch nichts gebaut ist.
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const main = join(root, "apps", "cli", "dist", "main.js");
if (!existsSync(main)) {
  console.error("Quine ist noch nicht gebaut. Zuerst:\n\n  pnpm install\n  pnpm -r build\n");
  process.exit(1);
}
const child = spawn(process.execPath, [main, ...process.argv.slice(2)], { stdio: "inherit" });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
// Strg+C geht in der Konsole an alle Prozesse; der Starter wartet, bis sich die Kommandozeile selbst beendet.
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => undefined);
