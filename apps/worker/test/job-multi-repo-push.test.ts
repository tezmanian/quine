import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { cloneOf, createStack, fakeSandbox, fakeScm, git, makeRemote, waitFor, type Stack } from "./stack.js";

/** Push je geändertem Repo (Entscheidung 0039, Baustein B) */

const EXTRA = { id: "api", repoUrl: "https://example.test/acme/api.git", scmPlugin: "@quine/plugin-scm-fake" };

interface Opts {
  repos?: boolean;
  /** welche Repos der Agent ändert */
  change: ("repo" | "api")[];
  /** Pfad, den der Agent zusätzlich in `api` anlegt */
  extraApiFile?: string;
  /** Vor dem Push legt jemand einen fremden Commit auf den Branch im Remote von `api` */
  moveApi?: (remote: string, branch: string) => void;
  failApiPush?: boolean;
}

async function run(opts: Opts) {
  const apiRemote = makeRemote();
  const files = (opts.change.includes("repo") ? ["repo:src/m.ts"] : []).concat(opts.change.includes("api") ? ["api:src/a.ts"] : []);
  const s = await createStack({
    server: { maxAttempts: 1 },
    ...(opts.failApiPush ? { failGit: (args: readonly string[]) => args.includes("push") && args.some((a) => a.includes(apiRemote)) } : {}),
    agent: {
      script: async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
        if (t.phase === "plan") {
          fakeSandbox().planFile = JSON.stringify({ summary: "Plan", steps: ["a"], files, tests: [], risks: [] });
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
          return;
        }
        const write = (dir: string, path: string): void => {
          mkdirSync(join(dir, path, ".."), { recursive: true });
          writeFileSync(join(dir, path), `export const x = "${path}";\n`);
        };
        if (opts.change.includes("repo")) write(cloneOf(ws), "src/m.ts");
        const mounts = fakeSandbox().created.at(-1)?.input.mounts as { host: string }[] | undefined;
        const apiDir = mounts?.[0]?.host;
        if (opts.change.includes("api") && apiDir) {
          write(apiDir, "src/a.ts");
          write(apiDir, ".quine/notiz.md");
          if (opts.extraApiFile) write(apiDir, opts.extraApiFile);
        }
        if (opts.moveApi && apiDir) opts.moveApi(apiRemote, git(apiDir, "rev-parse", "--abbrev-ref", "HEAD").trim());
        yield { type: "done", ok: true, summary: "Umgesetzt" };
      },
    },
    sandbox: {
      checks: () => ({ code: 0 }),
      exec: (cmd, id) => {
        const state = fakeSandbox();
        const dir = state.clones?.[id];
        if (cmd[0] === "git" && cmd.includes("-C") && cmd.includes("status")) {
          const where = cmd[cmd.indexOf("-C") + 1];
          return { code: 0, stdout: where === "/workspace/api" && opts.change.includes("api") ? " M src/a.ts\u0000" : "", stderr: "" };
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
  fakeScm().remotes = { [EXTRA.repoUrl]: apiRemote };
  const p = await s.project({ automation: "autopilot" });
  if (opts.repos !== false) expect((await s.api("PUT", `/api/projects/${p.id}/repos`, { repos: [EXTRA] })).status).toBe(200);
  const t = await s.task(p.id, { title: "Login bauen", body: "" });
  await s.start();
  await waitFor(async () => (s.calls("/complete").length > 0 || (await s.runsOf(t.id)).some((r) => r.status === "failed")) && (await s.runsOf(t.id)).some((r) => r.phase === "build" && r.status !== "running" && r.status !== "queued"), 30_000, "Build-Lauf beendet");
  const complete = s.calls("/complete").map((c) => c.body as { result?: { push?: { branch: string }; pushes?: { repoId: string; branch: string; commit: string; files: string[] }[]; fixOutcome?: { kind: string } } }).at(-1)?.result;
  return { s, t, apiRemote, complete };
}

const branches = (remote: string): string => git(remote, "for-each-ref", "--format=%(refname)");
const stackText = async (s: Stack, id: string): Promise<string> => JSON.stringify([s.requests, await s.runsOf(id)]);

describe("Push je geändertem Repo", () => {
  it("pusht jedes geänderte Repo mit eigener Anmeldung, nimmt .quine/ aus und meldet pushes", async () => {
    const { s, apiRemote, complete } = await run({ change: ["repo", "api"] });
    expect(branches(s.remote)).toContain("refs/heads/quine/");
    expect(branches(apiRemote)).toContain("refs/heads/quine/");
    expect(complete?.pushes?.map((p) => p.repoId)).toEqual(["repo", "api"]);
    expect(complete?.push?.branch).toBe(complete?.pushes?.[0]?.branch);
    expect(complete?.pushes?.[1]?.files).toEqual(["src/a.ts"]);
    // `.quine/` des weiteren Repos kam nicht in den Push
    const branch = complete?.pushes?.[1]?.branch ?? "";
    expect(git(apiRemote, "ls-tree", "-r", "--name-only", branch)).not.toContain(".quine");
    // eigene Anmeldung je Repo
    expect(s.scm.calls.filter((c) => c.method === "gitAuth").map((c) => c["repoUrl"])).toContain(EXTRA.repoUrl);
  });

  it("nur ein weiteres Repo geändert: nur dort wird gepusht, push zeigt auf dieses Repo", async () => {
    const { s, apiRemote, complete } = await run({ change: ["api"] });
    expect(branches(apiRemote)).toContain("refs/heads/quine/");
    expect(branches(s.remote)).not.toContain("refs/heads/quine/");
    expect(complete?.pushes?.map((p) => p.repoId)).toEqual(["api"]);
    expect(complete?.push?.branch).toBe(complete?.pushes?.[0]?.branch);
  });

  it("Push in einem Repo abgelehnt (Branch inzwischen verändert): Lauf wird verworfen (branch-moved)", async () => {
    const { complete, t, s } = await run({
      change: ["repo", "api"],
      moveApi: (remote, branch) => {
        const seed = join(remote, "..", "fremd");
        git(remote, "clone", "--quiet", remote, seed);
        writeFileSync(join(seed, "fremd.txt"), "x\n");
        git(seed, "add", ".");
        git(seed, "commit", "--quiet", "-m", "fremd");
        git(seed, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
      },
    });
    expect(complete?.fixOutcome?.kind).toBe("branch-moved");
    expect(complete?.pushes).toBeUndefined();
    expect((await s.runsOf(t.id)).length).toBeGreaterThan(0);
  });

  it("Fehler beim Push mittendrin: Meldung nennt Repo und bereits gepushte Repos, kein Token im Log", async () => {
    const { s, t } = await run({ change: ["repo", "api"], failApiPush: true });
    const text = await stackText(s, t.id);
    expect(text).toContain("Push im Repo api fehlgeschlagen");
    expect(text).toContain("bereits gepusht: repo");
    expect(text).not.toContain("tok_fake_9f8e7d6c5b4a");
  });

  it("Ein-Repo-Projekt unverändert: push wie bisher, kein pushes-Feld", async () => {
    const { complete, s } = await run({ repos: false, change: ["repo"] });
    expect(complete?.push?.branch).toMatch(/^quine\//);
    expect(complete?.pushes).toBeUndefined();
    expect(branches(s.remote)).toContain("refs/heads/quine/");
  });
});
