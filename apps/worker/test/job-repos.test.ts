import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { cloneOf, createStack, fakeSandbox, git, waitFor, type Stack } from "./stack.js";

/** Projekte mit mehreren Repos (Entscheidung 0039, Baustein A): Klonen, Pfade, Vorbereitung und Prüfungen je Repo */

const EXTRA = { id: "api", repoUrl: "https://example.test/acme/api.git", scmPlugin: "@quine/plugin-scm-fake", description: "Backend <<<x>>>" };
const messages = (s: Stack): string[] => s.calls("/events").flatMap((r) => (r.body as AgentEvent[]).flatMap((e) => (e.type === "message" ? [e.text] : [])));
const bash = (): string[][] => (fakeSandbox().spawnCalls ?? []).filter((c) => c.cmd[0] === "bash").map((c) => c.cmd);

async function run(opts: { apiChecks?: boolean; repos: boolean; files: string[]; apiChanged?: boolean; failClone?: boolean; token?: string }) {
  const prompts: string[] = [];
  const s = await createStack({
    server: { maxAttempts: 1 },
    ...(opts.failClone ? { failGit: (args: readonly string[]) => args.includes("clone") } : {}),
    agent: {
      script: async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
        prompts.push(t.prompt);
        if (t.phase === "plan") {
          fakeSandbox().planFile = JSON.stringify({ summary: "Plan", steps: ["[api] a"], files: opts.files, tests: [], risks: [] });
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
          return;
        }
        mkdirSync(join(cloneOf(ws), "src"), { recursive: true });
        writeFileSync(join(cloneOf(ws), "src/m.ts"), "export const m = 1;\n");
        yield { type: "done", ok: true, summary: "Umgesetzt" };
      },
    },
    sandbox: {
      checks: () => ({ code: 0 }),
      // Der Fake-Container kennt `git -C /workspace/<id>`: nur `api` hat Änderungen (wenn gewünscht)
      exec: (cmd, id) => {
        const state = fakeSandbox();
        const dir = state.clones?.[id];
        if (cmd[0] === "git" && cmd.includes("-C") && cmd.includes("status")) {
          const where = cmd[cmd.indexOf("-C") + 1];
          return { code: 0, stdout: where === "/workspace/api" && opts.apiChanged ? " M src/a.ts\u0000" : "", stderr: "" };
        }
        if (cmd.includes("--version")) return { code: 0, stdout: "2.1.330 (Claude Code)\n", stderr: "" };
        if (cmd[0] === "test" && cmd[1] === "-f") return { code: dir !== undefined && existsSync(cmd[2]?.replace(/^\/workspace/, dir) ?? "") ? 0 : 1, stdout: "", stderr: "" };
        if (cmd[0] === "cat") return state.planFile !== undefined ? { code: 0, stdout: state.planFile, stderr: "" } : { code: 1, stdout: "", stderr: "fehlt" };
        if (cmd[0] === "git" && dir !== undefined) {
          try {
            return { code: 0, stdout: execFileSync("git", cmd.slice(1), { cwd: dir, encoding: "utf8" }), stderr: "" };
          } catch (error) {
            return { code: 1, stdout: "", stderr: String((error as Error).message) };
          }
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  if (opts.token) s.scm.token = opts.token;
  const p = await s.project({ automation: "autopilot" });
  if (opts.repos) expect((await s.api("PUT", `/api/projects/${p.id}/repos`, { repos: [opts.apiChecks === false ? EXTRA : { ...EXTRA, checks: { command: "pnpm test:api" } }] })).status).toBe(200);
  expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "checks.mode": "enforce", "checks.command": "pnpm test", "sandbox.setupCommand": "pnpm install" })).status).toBe(200);
  const t = await s.task(p.id, { title: "Login bauen", body: "" });
  await s.start();
  const status = await waitFor(async () => {
    const st = (await s.getTask(t.id)).status;
    return st === "in-review" || st === "failed" ? st : false;
  }, 30_000, "Aufgabe in Prüfung oder fehlgeschlagen");
  return { s, t, prompts, status };
}

describe("Job mit mehreren Repos", () => {
  it("klont weitere Repos mit eigener Auth, hängt sie ein, bereitet nur geänderte Repos vor und prüft sie in ihrem Ordner", async () => {
    const { s, prompts, status } = await run({ repos: true, files: ["api:src/a.ts"], apiChanged: true });
    expect(status).toBe("in-review");
    // gitAuth auch für das weitere Repo, Klon auf dem Host, Mount nach /workspace/api
    expect(s.scm.calls.filter((c) => c.method === "gitAuth").map((c) => c["repoUrl"])).toContain(EXTRA.repoUrl);
    const mounts = fakeSandbox().created[0]?.input.mounts as { host: string; container: string; readOnly: boolean }[];
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toMatchObject({ container: "/workspace/api", readOnly: false });
    expect(mounts[0]?.host.endsWith("/api")).toBe(true);
    expect(existsSync(mounts[0]?.host ?? "")).toBe(false); // nach dem Lauf aufgeräumt
    // Vorbereitung und Prüfung nur im geänderten Repo
    const cmds = bash();
    expect(cmds).toContainEqual(["bash", "-c", 'cd "$0" && exec bash -c "$1"', "/workspace/api", "pnpm install"]);
    expect(cmds).toContainEqual(["bash", "-c", 'cd "$0" && exec bash -c "$1"', "/workspace/api", "pnpm test:api"]);
    // das Haupt-Repo ist laut Plan und git status unverändert: keine Prüfung dort, keine gemeinsame Prüfung, Vorbereitung nur in der Planung (noch ohne Plan: alle Repos)
    expect(cmds.filter((c) => c[3] === "/workspace/repo" && c[4] !== "pnpm install")).toHaveLength(0);
    expect(cmds).not.toContainEqual(["bash", "-c", "pnpm test"]);
    expect(cmds.filter((c) => c[3] === "/workspace/api" && c[4] === "pnpm install")).toHaveLength(2);
    const log = messages(s);
    expect(log.some((m) => m.includes("[api] läuft: pnpm install"))).toBe(true);
    expect(log.some((m) => m.includes("[api] fertig"))).toBe(true);
    // Prompt: Abschnitt Repositories auf Englisch, Beschreibung als Daten entschärft
    const build = prompts.at(-1) ?? "";
    expect(build).toContain("## Repositories");
    expect(build).toContain("/workspace/api");
    expect(build).toContain("‹‹‹x›››");
    // Änderungen in weiteren Repos werden sichtbar gemeldet (Push folgt mit Baustein B)
    expect(log.some((m) => m.includes("Änderungen in weiteren Repos (api) werden noch nicht gepusht"))).toBe(true);
    // der Plan-Prompt verlangt den Präfix
    expect(prompts[0]).toContain("must start with the repository ID and a colon");
    // Ausschluss der Repo-Ordner von Commits
    expect(fakeSandbox().execCalls.some((c) => c.cmd.join(" ").includes(".git/info/exclude"))).toBe(true);
    expect(fakeSandbox().execCalls.some((c) => c.cmd[0] === "ln" && c.cmd.includes("/workspace/repo"))).toBe(true);
  });

  it("geändertes Repo ohne eigenen Befehl: gemeinsame Prüfung einmal im Wurzelordner", async () => {
    const { status } = await run({ repos: true, apiChecks: false, files: ["api:src/a.ts"], apiChanged: true });
    expect(status).toBe("in-review");
    // api hat keinen eigenen Befehl: der Projektbefehl läuft einmal im Wurzelordner
    expect(bash().filter((c) => c.at(-1) === "pnpm test")).toEqual([["bash", "-c", "pnpm test"]]);
  });

  it("Klonfehler eines weiteren Repos: Lauf scheitert mit klarer Meldung, ohne Token im Log", async () => {
    const token = "tok_geheim_1234567890abcdef";
    const { s, t, status } = await run({ repos: true, files: ["api:src/a.ts"], failClone: true, token });
    expect(status).toBe("failed");
    const text = JSON.stringify([s.requests, await s.runsOf(t.id)]);
    expect(text).toContain("Klonen des Repos api");
    expect(text).not.toContain(token);
    expect(text).not.toContain(Buffer.from(`x-access-token:${token}`).toString("base64"));
  });

  it("Ein-Repo-Projekt unverändert: keine Mounts, keine Repo-Meldungen, Befehle ohne Ordnerwechsel, kein Repositories-Abschnitt", async () => {
    const { s, prompts, status } = await run({ repos: false, files: ["src/m.ts"] });
    expect(status).toBe("in-review");
    expect(fakeSandbox().created[0]?.input.mounts).toBeUndefined();
    expect(messages(s).some((m) => m.startsWith("Repos:"))).toBe(false);
    expect(bash()).toContainEqual(["bash", "-c", "pnpm test"]);
    expect(bash()).toContainEqual(["bash", "-c", "pnpm install"]);
    expect(prompts.every((p) => !p.includes("## Repositories"))).toBe(true);
    expect(git(s.remote, "for-each-ref", "--format=%(refname)")).toContain("refs/heads/quine/");
  });

  it("Sandbox ohne Fähigkeit multiRepoMounts: Lauf scheitert vor dem Klonen und vor sandbox.create", async () => {
    const s = await createStack({
      server: { maxAttempts: 1 },
      agent: { script: async function* () { yield { type: "done", ok: true, summary: "x" }; } },
      sandbox: { noMultiRepoMounts: true },
    });
    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PUT", `/api/projects/${p.id}/repos`, { repos: [EXTRA] })).status).toBe(200);
    const t = await s.task(p.id, { title: "X", body: "" });
    await s.start();
    await waitFor(async () => (await s.getTask(t.id)).status === "failed", 30_000, "fehlgeschlagen");
    const text = JSON.stringify(await s.runsOf(t.id)) + JSON.stringify(s.requests);
    expect(text).toContain("multiRepoMounts");
    expect(text).toContain("inbox/2026-12-12-multi-repo-sandbox.md");
    expect(fakeSandbox().created).toHaveLength(0);
  });

  it("Sandbox ohne Mounts unter /workspace (echtes Docker-Plugin): klare Fehlermeldung, Ein-Repo-Projekte unberührt", async () => {
    const prompts: string[] = [];
    const s = await createStack({
      server: { maxAttempts: 1 },
      agent: { script: async function* (t: AgentTask) { prompts.push(t.prompt); yield { type: "done", ok: true, summary: "x" }; } },
      sandbox: { createError: "Mount: Ziel /workspace/api ist nicht erlaubt" },
    });
    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PUT", `/api/projects/${p.id}/repos`, { repos: [EXTRA] })).status).toBe(200);
    const t = await s.task(p.id, { title: "X", body: "" });
    await s.start();
    await waitFor(async () => (await s.getTask(t.id)).status === "failed", 30_000, "fehlgeschlagen");
    const text = JSON.stringify(await s.runsOf(t.id)) + JSON.stringify(s.requests);
    expect(text).toContain("Projekt mit mehreren Repos");
    expect(text).toContain("inbox/2026-12-12-multi-repo-sandbox.md");
  });
});
