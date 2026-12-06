import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { connect, openStorage, tempDbPath } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "fixtures", "process.mjs");
const built = existsSync(join(here, "..", "dist", "index.js"));

interface Result {
  name: string;
  claimed: string[];
  inserted: number;
  errors: string[];
}

/** Startet einen Prozess, wartet auf „ready“ und gibt eine Funktion zurück, die ihn losschickt und sein Ergebnis liefert. */
function launch(dbPath: string, name: string, writes: number): Promise<{ go: () => Promise<Result> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, dbPath, name, String(writes)], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    let ready = false;
    let finish: (r: Result) => void = () => undefined;
    const result = new Promise<Result>((res, rej) => {
      finish = res;
      child.once("error", rej);
      child.once("exit", (code) => {
        const line = out.trim().split("\n").at(-1) ?? "";
        try {
          res(JSON.parse(line) as Result);
        } catch {
          rej(new Error(`Prozess ${name} endete mit Code ${code} ohne Ergebnis: ${err.slice(0, 300)} ${out.slice(0, 200)}`));
        }
      });
    });
    void finish;
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (!ready && out.includes("ready")) {
        ready = true;
        resolve({
          go: () => {
            child.stdin.write("go\n");
            return result;
          },
        });
      }
    });
    child.once("error", reject);
    child.once("exit", () => {
      if (!ready) reject(new Error(`Prozess ${name} ist vor „ready“ beendet: ${err.slice(0, 300)}`));
    });
  });
}

describe.skipIf(!built)("zwei Prozesse auf derselben SQLite-Datei (Entscheidung 0004, Punkt 3)", () => {
  it("jeder Job wird genau einmal vergeben, Schreiben in andere Tabellen läuft dazwischen ohne „database is locked“", async () => {
    const path = tempDbPath();
    const storage = await openStorage({ path });
    const total = 400;
    for (let i = 0; i < total; i++) await storage.jobs.enqueue("probe", { n: i });

    const [a, b] = await Promise.all([launch(path, "a", 60), launch(path, "b", 60)]);
    const [ra, rb] = await Promise.all([a.go(), b.go()]);

    expect([...ra.errors, ...rb.errors]).toEqual([]);
    const all = [...ra.claimed, ...rb.claimed];
    expect(all).toHaveLength(total); // nichts verloren
    expect(new Set(all).size).toBe(total); // nichts doppelt
    expect(ra.inserted + rb.inserted).toBe(120);

    // Der Test selbst sieht alles, was die Prozesse geschrieben haben (WAL über Prozessgrenzen).
    const reader = connect({ path });
    expect(await reader.projects.list()).toHaveLength(120);
    for (const id of all.slice(0, 5)) expect((await reader.jobs.get(id))?.status).toBe("done");
    expect((await reader.jobs.claim(["probe"], 1000))).toBeUndefined();
  }, 60_000);

  it("ein Prozess hält eine Schreibtransaktion offen: der andere wartet (busy_timeout) und scheitert nicht", async () => {
    const path = tempDbPath();
    const storage = await openStorage({ path });
    for (let i = 0; i < 20; i++) await storage.jobs.enqueue("probe", { n: i });
    let pending: Promise<Result> | undefined;
    await storage.transaction(async (tx) => {
      await tx.projects.insert({ id: "halter", name: "h", repoUrl: "r", scmPlugin: "x", automation: "suggest", intakeLabel: "f", maxParallelRuns: 1 });
      const other = await launch(path, "c", 0);
      pending = other.go(); // läuft los, während die Transaktion offen ist
      await new Promise((r) => setTimeout(r, 400));
    });
    const holder = await (pending as Promise<Result>); // erst nach dem Commit abwarten
    expect(holder.errors).toEqual([]);
    expect(holder.claimed).toHaveLength(20);
  }, 60_000);
});
