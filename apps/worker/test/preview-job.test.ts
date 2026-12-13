import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Run, Workspace } from "@quine/plugin-sdk";
import { cloneOf, createStack, fakeSandbox, waitFor, type Stack } from "./stack.js";

const PLAN = JSON.stringify({ summary: "x", steps: ["a"], risks: [], affected: [], tests: [] });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("img")]);

type Spawn = NonNullable<ReturnType<typeof fakeSandbox>["spawn"]>;

/** Server und Browser der Vorschau, gespielt: der „Browser“ legt Bilder in den Klon */
const previewSpawn = (opts: { serverCode?: number } = {}): Spawn => (cmd, o, _id, hostDir) => {
  const mk = (lines: string[], code: number, hang = false) => {
    let killed = false;
    return {
      lines: (async function* () {
        for (const l of lines) yield l;
        while (hang && !killed) await new Promise((r) => setTimeout(r, 5));
      })(),
      stderr: () => "",
      wait: async () => {
        while (hang && !killed) await new Promise((r) => setTimeout(r, 5));
        return { code: killed ? 143 : code };
      },
      kill: async () => void (killed = true),
    };
  };
  if (cmd[0] === "node" && cmd[1] === "-") {
    const job = JSON.parse(o?.env?.QUINE_PREVIEW_JOB ?? "{}") as { outDir: string; routes: { route: string; files: Record<string, string> }[]; viewports: { name: string }[] };
    const results: unknown[] = [];
    for (const r of job.routes)
      for (const vp of job.viewports) {
        const file = join(hostDir as string, job.outDir.replace(/^\/workspace\//, ""), r.files[vp.name] as string);
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, PNG);
        results.push({ route: r.route, viewport: vp.name, ok: true, status: 200 });
      }
    return mk([`QUINE_PREVIEW_RESULT ${JSON.stringify(results)}`], 0);
  }
  if (cmd[0] === "bash" && cmd.includes("pnpm --filter web start")) return opts.serverCode === undefined ? mk(["ready"], 0, true) : mk(["boom"], opts.serverCode);
  return undefined;
};

const SETTINGS = { "preview.enabled": true, "preview.command": "pnpm --filter web start", "preview.port": 4100, "preview.routes": "/settings\n/board", "preview.timeoutMinutes": 1 };

async function build(opts: { portDown?: boolean; settings?: Record<string, unknown>; spawn?: Spawn; globs?: string }) {
  const s = await createStack({
    server: { maxAttempts: 1 },
    agent: {
      script: async function* (task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
        if (task.phase === "plan") {
          fakeSandbox().planFile = PLAN;
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
          return;
        }
        mkdirSync(join(cloneOf(ws), "src"), { recursive: true });
        writeFileSync(join(cloneOf(ws), "src/a.ts"), "export const a = 1;\n");
        yield { type: "done", ok: true, summary: "Umgesetzt" };
      },
    },
    sandbox: { gitStatus: " M src/a.ts\0", ...(opts.portDown ? { portDown: true } : {}), ...(opts.spawn ? { spawn: opts.spawn } : {}) },
  });
  const p = await s.project({ automation: "autopilot" });
  if (opts.settings) expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, opts.settings)).status).toBe(200);
  if (opts.globs) expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "artifacts.paths": opts.globs })).status).toBe(200);
  const t = await s.task(p.id, { title: "Bauen", body: "" });
  await s.start();
  await waitFor(async () => ["in-review", "failed"].includes((await s.getTask(t.id)).status), 30_000, "Aufgabe beendet");
  const run = (await s.runsOf(t.id)).find((r) => r.phase === "build") as Run;
  return { s, t, run };
}
const messages = (s: Stack, runId: string): string[] => s.events.flatMap((e) => (e.type === "run.event" && e.runId === runId && e.event.type === "message" ? [e.event.text] : []));

describe("Im Job: Vorschau", () => {
  it("an: Server und Browser laufen, Bilder und Manifest gehen mit den Artefakten hoch (auch ohne artifacts.paths), vor complete", async () => {
    const { s, t, run } = await build({ settings: SETTINGS, spawn: previewSpawn() });
    expect((await s.getTask(t.id)).status).toBe("in-review");
    const listing = await s.quine.artifacts.list(run.id);
    expect(listing?.files.map((f) => f.path)).toEqual([
      "preview/after/01-settings-desktop.png",
      "preview/after/01-settings-narrow.png",
      "preview/after/02-board-desktop.png",
      "preview/after/02-board-narrow.png",
      "preview/manifest.json",
    ]);
    const order = s.requests.filter((r) => /\/(artifacts|fail|complete)$/.test(r.path)).map((r) => r.path.split("/").pop());
    expect(order.slice(-2)).toEqual(["artifacts", "complete"]);
    expect(messages(s, run.id).some((m) => m.startsWith("Vorschau: 2 Routen (/settings, /board)"))).toBe(true);
    // Umgebung des Servers: keine Secrets
    const server = (fakeSandbox().spawnCalls ?? []).find((c) => c.cmd.includes("pnpm --filter web start"));
    expect(Object.keys(server?.env ?? {}).sort()).toEqual(["CI", "HOST", "HOSTNAME", "NEXT_TELEMETRY_DISABLED", "NODE_ENV", "PORT"]);
  });

  it("aus (Standard): nichts gestartet, nichts hochgeladen", async () => {
    const { s, run } = await build({ spawn: previewSpawn() });
    expect(s.calls("/artifacts")).toHaveLength(0);
    expect((fakeSandbox().spawnCalls ?? []).some((c) => c.cmd.includes("pnpm --filter web start"))).toBe(false);
    expect(await s.quine.artifacts.list(run.id)).toBeNull();
  });

  it("Fehler beim Start des Servers: Hinweis statt Abbruch, Ergebnis unverändert", async () => {
    const { s, t, run } = await build({ settings: SETTINGS, spawn: previewSpawn({ serverCode: 1 }), portDown: true, globs: "src/**" });
    expect((await s.getTask(t.id)).status).toBe("in-review");
    expect(messages(s, run.id).some((m) => m.startsWith("Vorschau nicht erstellt: Der Server hat sich mit Code 1 beendet"))).toBe(true);
    // die übrigen Artefakte kommen trotzdem
    expect((await s.quine.artifacts.list(run.id))?.files.map((f) => f.path)).toEqual(["src/a.ts"]);
  });

  it("keine passende Änderung: Hinweis, kein Server", async () => {
    const { s, run } = await build({ settings: { ...SETTINGS, "preview.routes": "docs/** => /docs" }, spawn: previewSpawn() });
    expect(messages(s, run.id)).toContain("Vorschau übersprungen: keine geänderte Datei passt zu einer Route");
    expect((fakeSandbox().spawnCalls ?? []).some((c) => c.cmd.includes("pnpm --filter web start"))).toBe(false);
  });
});
