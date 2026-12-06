// Ein eigener Prozess auf derselben SQLite-Datei wie der Test (Entscheidung 0004, Punkt 3): holt Jobs ab und schreibt
// nebenbei in andere Tabellen. Ausgabe: eine JSON-Zeile mit dem Ergebnis. Läuft gegen den Build (dist/).
import { createInterface } from "node:readline";
import { createSqliteStorage } from "../../dist/index.js";

const [, , dbPath, name, writes] = process.argv;
const storage = createSqliteStorage({ path: dbPath });
const claimed = [];
let inserted = 0;
let errors = [];

// Start erst auf Zeichen des Tests, damit beide Prozesse wirklich gleichzeitig arbeiten.
const lines = createInterface({ input: process.stdin });
console.log("ready");
await new Promise((resolve) => lines.once("line", resolve));
lines.close();

const stamp = new Date().toISOString();
async function claimLoop() {
  for (;;) {
    try {
      const job = await storage.jobs.claim(["probe"], 60_000);
      if (!job) return;
      claimed.push(job.id);
      await storage.jobs.complete(job.id, job.lockToken);
    } catch (error) {
      errors.push(`claim: ${error.message}`);
      return;
    }
  }
}
async function writeLoop() {
  for (let i = 0; i < Number(writes); i++) {
    try {
      await storage.projects.insert({ id: `${name}-${i}`, name: `${name} ${i}`, repoUrl: "https://example.test/r", scmPlugin: "x", automation: "suggest", intakeLabel: "factory", maxParallelRuns: 2 });
      inserted += 1;
    } catch (error) {
      errors.push(`insert: ${error.message}`);
    }
  }
}
await Promise.all([claimLoop(), writeLoop()]);
storage.close();
console.log(JSON.stringify({ name, stamp, claimed, inserted, errors }));
