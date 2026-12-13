import { describe, expect, it } from "vitest";
import { checkRepoConnection, type GitRunner } from "../src/repo-check.js";
import { setup } from "./helpers.js";

/** Verbindungstest der Repos (Entscheidung 0039, Baustein C) mit gefaktem Git und SCM */

const SECRET = `s3cret-${"x".repeat(12)}`;
const scm = { defaultBase: "main", scm: { cloneUrl: async (u: string) => u, gitAuth: async () => ({ env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_VALUE_0: `Authorization: bearer ${SECRET}` } }) } };
const repo = { id: "api", repoUrl: "https://example.test/acme/api.git", scmPlugin: "@quine/plugin-scm-fake", base: "" };
const deps = (git: GitRunner, over: Record<string, unknown> = {}) => ({ scmFor: () => scm, checkRepo: async () => undefined, git, ...over });
const KEY = "gh" + "p_"; // Beispiel-Token nie als Literal schreiben, sondern zur Laufzeit zusammensetzen

describe("checkRepoConnection", () => {
  it("ok: Branch vorhanden, Zugangsdaten nur in der Umgebung, nie in den Argumenten", async () => {
    const seen: { args: string[]; env: Record<string, string> }[] = [];
    const r = await checkRepoConnection(deps(async (args, env) => (seen.push({ args, env }), `${"a".repeat(40)}\trefs/heads/main\n`)), repo);
    expect(r).toMatchObject({ id: "api", ok: true, code: "ok" });
    expect(seen[0]?.args).toEqual(["ls-remote", "--heads", repo.repoUrl, "refs/heads/main"]);
    expect(JSON.stringify(seen[0]?.args)).not.toContain(SECRET);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("Branch fehlt", async () => {
    const r = await checkRepoConnection(deps(async () => ""), { ...repo, base: "develop" });
    expect(r).toMatchObject({ ok: false, code: "base_missing" });
    expect(r.text).toContain("develop");
  });

  it("nicht erreichbar: Text maskiert Zugangsdaten und Token-Muster", async () => {
    const token = `${KEY}${"a".repeat(36)}`;
    const git: GitRunner = async () => {
      throw Object.assign(new Error("x"), { stderr: `fatal: unable to access 'https://user:${token}@example.test/': Authorization: bearer ${SECRET}` });
    };
    const r = await checkRepoConnection(deps(git), repo);
    expect(r).toMatchObject({ ok: false, code: "unreachable" });
    expect(r.text).not.toContain(token);
    expect(r.text).not.toContain(SECRET);
    expect(r.text.length).toBeLessThanOrEqual(200);
  });

  it("Zeitlimit", async () => {
    const r = await checkRepoConnection(deps(async () => { throw Object.assign(new Error("killed"), { killed: true }); }, { timeoutMs: 2000 }), repo);
    expect(r).toMatchObject({ ok: false, code: "timeout" });
  });

  it("Host nicht erlaubt, Plugin fehlt: kein Git-Aufruf", async () => {
    let called = false;
    const git: GitRunner = async () => ((called = true), "");
    const denied = await checkRepoConnection(deps(git, { checkRepo: async () => { throw Object.assign(new Error("Host nicht erlaubt"), { code: "repo_host_not_allowed" }); } }), repo);
    expect(denied.code).toBe("host_not_allowed");
    expect((await checkRepoConnection(deps(git, { scmFor: () => undefined }), repo)).code).toBe("plugin_missing");
    expect(called).toBe(false);
  });
});

describe("POST /projects/:id/repos/check", () => {
  it("prüft Haupt-Repo und weitere, einzeln per id, 400 bei unbekannter id, 404 ohne Projekt", async () => {
    const calls: string[][] = [];
    const h = await setup({ repoCheckGit: async (args) => (calls.push(args), `${"b".repeat(40)}\trefs/heads/main\n`) });
    const p = await h.project({ repoUrl: "https://example.test/acme/web.git" });
    expect((await h.api("PUT", `/api/projects/${p.id}/repos`, { repos: [{ id: "api", repoUrl: "https://example.test/acme/api.git", scmPlugin: "@quine/plugin-scm-fake" }] })).status).toBe(200);
    const all = await h.api<{ results: { id: string; ok: boolean }[] }>("POST", `/api/projects/${p.id}/repos/check`, {});
    expect(all.status).toBe(200);
    expect(all.json.results.map((r) => [r.id, r.ok])).toEqual([["web", true], ["api", true]]);
    const one = await h.api<{ results: { id: string }[] }>("POST", `/api/projects/${p.id}/repos/check`, { id: "api" });
    expect(one.json.results.map((r) => r.id)).toEqual(["api"]);
    expect((await h.api("POST", `/api/projects/${p.id}/repos/check`, { id: "zzz" })).status).toBe(400);
    expect((await h.api("POST", "/api/projects/nix/repos/check", {})).status).toBe(404);
    expect(calls).toHaveLength(3);
  });
});

describe("defaultGit: isolierte Umgebung", () => {
  it("privater Ordner als cwd und HOME, ohne fremde Konfiguration, danach entfernt", async () => {
    const { defaultGit } = await import("../src/repo-check.js");
    const { tmpdir } = await import("node:os");
    const { existsSync } = await import("node:fs");
    const out = await defaultGit(["config", "--list", "--show-origin"], { PATH: process.env["PATH"] ?? "/usr/bin:/bin", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "quine.test", GIT_CONFIG_VALUE_0: "ja" }, 5000);
    expect(out).toContain("quine.test=ja");
    expect(out).not.toContain(tmpdir() + "/.gitconfig");
    // HOME/cwd sind ein eigener Ordner, nicht tmpdir() selbst
    const dirs: string[] = [];
    const sh = await defaultGit(["-c", "alias.x=!pwd; echo $HOME $GIT_CONFIG_NOSYSTEM $GIT_CONFIG_GLOBAL", "x"], { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, 5000);
    const lines = sh.trim().split("\n");
    dirs.push(lines[0] ?? "");
    expect(dirs[0]).not.toBe(tmpdir());
    expect(dirs[0]?.startsWith(`${tmpdir()}/quine-repocheck-`)).toBe(true);
    expect(lines[1]).toBe(`${dirs[0]} 1 /dev/null`);
    expect(existsSync(dirs[0] ?? "")).toBe(false);
  });
});
