import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { detectE2e } from "../src/e2e.js";
import { buildPrompt, e2eNote, fixPrompt, planPrompt, promptFor, reviewPrompt } from "../src/prompts.js";
import { cloneOf, createStack, fakeSandbox, waitFor } from "./stack.js";

const task = { title: "Login bauen", body: "" };
const FOUND = { found: true, configDir: "apps/web" } as const;
const fix = { attempt: 1, headSha: "a".repeat(40), failures: [] };
const HINT = "The project has e2e tests";

const fakeWs = (spec: { lines?: string[]; code?: number; throws?: boolean; wait?: () => Promise<{ code: number }> }) => {
  const calls: string[][] = [];
  const ws = {
    spawn: (cmd: string[]) => {
      if (spec.throws) throw new Error("kein find");
      calls.push(cmd);
      return { lines: (async function* () { yield* spec.lines ?? []; })(), stderr: () => "", wait: spec.wait ?? (async () => ({ code: spec.code ?? 0 })), kill: async () => undefined };
    },
  };
  return { ws, calls };
};

describe("detectE2e", () => {
  it("findet die Konfiguration, nimmt den flachsten Ordner, sucht ohne node_modules bis Tiefe 3", async () => {
    const { ws, calls } = fakeWs({ lines: ["/workspace/a/b/c/playwright.config.mts", "/workspace/apps/web/playwright.config.ts", "/workspace/apps/web/playwright.auth.config.ts"] });
    expect(await detectE2e(ws)).toEqual({ found: true, configDir: "apps/web" });
    expect(calls[0]).toContain("node_modules");
    expect(calls[0]).toContain("-maxdepth");
    expect(calls[0]?.[calls[0].indexOf("-maxdepth") + 1]).toBe("4");
  });

  it("Konfiguration in der Wurzel", async () => {
    expect(await detectE2e(fakeWs({ lines: ["/workspace/playwright.config.js"] }).ws)).toEqual({ found: true, configDir: "." });
  });

  it("nichts gefunden, andere Dateinamen, Fehler, Zeitüberschreitung: kein e2e", async () => {
    expect(await detectE2e(fakeWs({}).ws)).toEqual({ found: false });
    expect(await detectE2e(fakeWs({ lines: ["/workspace/playwright.config.json", "/workspace/x/playwright.config.ts.bak"] }).ws)).toEqual({ found: false });
    expect(await detectE2e(fakeWs({ throws: true }).ws)).toEqual({ found: false });
    expect(await detectE2e(fakeWs({ wait: async () => { throw new Error("weg"); } }).ws)).toEqual({ found: false });
    expect(await detectE2e(fakeWs({ lines: ["/workspace/playwright.config.ts"], code: 124 }).ws)).toEqual({ found: false });
  });
});

describe("e2e-Hinweis im Prompt", () => {
  it("build und fix: nur mit e2e, gelungener Vorbereitung und checks.mode ≠ off", () => {
    const b = buildPrompt(task, [], false, undefined, "2026-12-09", "agent", "ok", FOUND);
    expect(b).toContain(HINT);
    expect(b).toContain("playwright test <file>");
    expect(b).toContain("not the whole suite");
    expect(fixPrompt(task, [], fix, false, "n", "enforce", "ok", FOUND)).toContain(HINT);
    expect(promptFor("build", task, [], false, undefined, undefined, undefined, "agent", "ok", FOUND)).toContain(HINT);
    expect(promptFor("build", task, [], false, fix, undefined, undefined, "agent", "ok", FOUND)).toContain(HINT);

    expect(buildPrompt(task, [], false, undefined, "2026-12-09", "agent", "ok", { found: false })).not.toContain(HINT);
    expect(buildPrompt(task, [], false, undefined, "2026-12-09", "agent", "ok")).not.toContain(HINT);
    expect(buildPrompt(task, [], false, undefined, "2026-12-09", "off", "ok", FOUND)).not.toContain(HINT);
    expect(buildPrompt(task, [], false, undefined, "2026-12-09", "agent", { failed: "Code 1" }, FOUND)).not.toContain(HINT);
    expect(buildPrompt(task, [], false, undefined, "2026-12-09", "agent", "none", FOUND)).not.toContain(HINT);
    expect(fixPrompt(task, [], fix, false, "n", "off", "ok", FOUND)).not.toContain(HINT);
  });

  it("plan und review enthalten ihn nie", () => {
    expect(promptFor("plan", task, [], false, undefined, undefined, undefined, "agent", "ok", FOUND)).not.toContain(HINT);
    expect(promptFor("review", task, [], false, undefined, undefined, { base: "main", headSha: "b".repeat(40) }, "agent", "ok", FOUND)).not.toContain(HINT);
    expect(planPrompt(task, [], "ok")).not.toContain(HINT);
    expect(reviewPrompt(task, [], { base: "main", headSha: "b".repeat(40) }, undefined, undefined, "ok")).not.toContain(HINT);
  });

  it("ein unzulässiger Ordnername aus dem Repo kommt nicht in den Prompt", () => {
    const note = e2eNote({ found: true, configDir: "a b\n`rm -rf`" }, "agent", "ok");
    expect(note).toContain("in the folder of the Playwright configuration");
    expect(note).not.toContain("rm -rf");
    expect(e2eNote({ found: true, configDir: "." }, "agent", "ok")).toContain("in the root folder");
  });
});

describe("e2e-Hinweis im Job", () => {
  async function run(findLines: string[], setupCommand: string | undefined) {
    const prompts: Record<string, string> = {};
    const s = await createStack({
      server: { maxAttempts: 1 },
      workerEnv: { QUINE_HEARTBEAT_MS: "40" },
      agent: {
        script: async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
          prompts[t.phase] = t.prompt;
          if (t.phase === "plan") {
            fakeSandbox().planFile = JSON.stringify({ summary: "Plan", steps: [], files: [], tests: [], risks: [] });
            yield { type: "done", ok: true, summary: "Plan" };
            return;
          }
          const path = join(cloneOf(ws), "src/a.ts");
          mkdirSync(join(path, ".."), { recursive: true });
          writeFileSync(path, "export const a = 1;\n");
          yield { type: "done", ok: true, summary: "Umgesetzt" };
        },
      },
      sandbox: { findLines, checks: () => ({ code: 0 }) },
    });
    const p = await s.project({ automation: "autopilot" });
    if (setupCommand !== undefined) expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "sandbox.setupCommand": setupCommand })).status).toBe(200);
    const t = await s.task(p.id, { title: "Login bauen", body: "" });
    await s.start();
    await waitFor(async () => (await s.getTask(t.id)).status === "in-review", 20_000, "Aufgabe in-review");
    return { prompts };
  }

  it("Sandbox meldet eine playwright.config: build-Prompt hat den Hinweis, plan nicht", async () => {
    const { prompts } = await run(["/workspace/apps/web/playwright.config.ts"], "pnpm install");
    expect(prompts["build"]).toContain(HINT);
    expect(prompts["build"]).toContain("`apps/web`");
    expect(prompts["plan"]).not.toContain(HINT);
  });

  it("keine playwright.config: kein Hinweis", async () => {
    const { prompts } = await run([], "pnpm install");
    expect(prompts["build"]).not.toContain(HINT);
  });

  it("ohne Vorbereitung: kein Hinweis, auch wenn e2e da ist", async () => {
    const { prompts } = await run(["/workspace/playwright.config.ts"], undefined);
    expect(prompts["build"]).not.toContain(HINT);
  });
});
