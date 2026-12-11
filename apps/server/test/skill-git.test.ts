import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SkillStore } from "../src/skill-collection.js";
import { GitFetcher, SkillUpdates, diffTrees, validateGitUrl } from "../src/skill-git.js";
import { silentLogger } from "../src/log.js";
import { skillMd } from "./skill-fixtures.js";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

function repo(): { dir: string; commit: (msg: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), "skill-repo-"));
  git(dir, "init", "-q", "-b", "main");
  return { dir, commit: (msg) => { git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", msg); return git(dir, "rev-parse", "HEAD"); } };
}
function setup() {
  const r = repo();
  mkdirSync(join(r.dir, "skills/demo"), { recursive: true });
  writeFileSync(join(r.dir, "skills/demo/SKILL.md"), skillMd("demo", "Demo", "eins"));
  const c1 = r.commit("eins");
  const dataDir = mkdtempSync(join(tmpdir(), "skills-data-"));
  const store = new SkillStore({ dataDir, log: silentLogger, now: () => new Date() });
  const updates = new SkillUpdates({ store, fetcher: new GitFetcher({ dataDir, allowLocal: true }), now: () => new Date() });
  return { r, c1, store, updates, dataDir };
}

describe("validateGitUrl", () => {
  it.each(["http://example.com/a.git", "ssh://git@example.com/a.git", "git@github.com:a/b.git", "file:///etc", "/tmp/x", "https://user:pw@example.com/a.git", "https://localhost/a.git", "https://127.0.0.1/a.git", "https://10.1.2.3/a.git", "https://[::1]/a.git", "https://intranet/a.git", "https://example.com/a.git?x=1", "https://exa mple.com/", "-oProxyCommand=x", "", "https://example.com/a'b"])("lehnt %j ab", (u) => {
    expect(() => validateGitUrl(u)).toThrow();
  });
  it("nimmt https mit öffentlichem Host", () => {
    expect(validateGitUrl("https://github.com/a/b.git")).toBe("https://github.com/a/b.git");
  });
});

describe("Git-Quelle", () => {
  it("legt den Skill auf einen Commit fest; Update: Vorschau mit Diff, Apply nur mit Token und Commit", async () => {
    const { r, c1, store, updates, dataDir } = setup();
    void dataDir;
    const added = await updates.addFromGit({ url: r.dir, subdir: "skills/demo" }, "ada");
    expect(added).toMatchObject({ name: "demo", commit: c1, created: true, scripts: false });
    expect((await store.get("demo"))?.git).toMatchObject({ commit: c1, subdir: "skills/demo" });
    // Kein stilles Nachziehen: neuer Commit im Repo ändert nichts
    writeFileSync(join(r.dir, "skills/demo/SKILL.md"), skillMd("demo", "Demo", "zwei"));
    writeFileSync(join(r.dir, "skills/demo/run.sh"), "#!/bin/sh\necho hi\n");
    const c2 = r.commit("zwei");
    expect((await store.get("demo"))?.git?.commit).toBe(c1);
    const p = await updates.preview("demo");
    expect(p).toMatchObject({ upToDate: false, currentCommit: c1, commit: c2, check: { ok: true } });
    expect(p.diff).toMatchObject({ added: ["run.sh"], changed: ["SKILL.md"], removed: [], newScripts: ["run.sh"] });
    expect(p.diff.text.find((t) => t.path === "SKILL.md")?.lines).toEqual(["- eins", "+ zwei"]);
    expect(p.token).toBeTruthy();
    await expect(updates.apply("demo", { token: "falsch", commit: c2 }, "ada")).rejects.toMatchObject({ status: 409 });
    await expect(updates.apply("demo", { token: p.token as string, commit: c1 }, "ada")).rejects.toMatchObject({ code: "commit_mismatch" });
    // Token ist einmalig
    await expect(updates.apply("demo", { token: p.token as string, commit: c2 }, "ada")).rejects.toMatchObject({ status: 409 });
    const p2 = await updates.preview("demo");
    const done = await updates.apply("demo", { token: p2.token as string, commit: c2 }, "ada");
    expect(done.commit).toBe(c2);
    const now = await store.get("demo");
    expect(now?.git?.commit).toBe(c2);
    expect(now?.scripts).toBe(true);
    expect((await updates.preview("demo")).upToDate).toBe(true);
  });
  it("Vorschau mit ungültigem neuen Stand liefert keinen Token", async () => {
    const { r, updates } = setup();
    await updates.addFromGit({ url: r.dir, subdir: "skills/demo" }, "ada");
    writeFileSync(join(r.dir, "skills/demo/.env"), "A=1");
    r.commit("env");
    const p = await updates.preview("demo");
    expect(p.check.ok).toBe(false);
    expect(p.token).toBeUndefined();
  });
  it("lehnt Symlinks im Repo ab und Skills mit falschem Namen", async () => {
    const { r, updates } = setup();
    symlinkSync("/etc/passwd", join(r.dir, "skills/demo/link"));
    r.commit("link");
    await expect(updates.addFromGit({ url: r.dir, subdir: "skills/demo" }, "ada")).rejects.toMatchObject({ status: 422 });
  });
  it("Update nur für Git-Skills; unbekannter Ref/Unterordner = Fehler", async () => {
    const { r, updates, store } = setup();
    await expect(updates.preview("nix")).rejects.toMatchObject({ status: 404 });
    await expect(updates.addFromGit({ url: r.dir, ref: "gibtsnicht", subdir: "skills/demo" }, "a")).rejects.toMatchObject({ code: "git_failed" });
    await expect(updates.addFromGit({ url: r.dir, subdir: "nope" }, "a")).rejects.toMatchObject({ code: "git_failed" });
    await store.add([{ path: "SKILL.md", data: Buffer.from(skillMd("up")), kind: "file" }], { source: "upload", by: "a" });
    await expect(updates.preview("up")).rejects.toMatchObject({ code: "not_git" });
  });
  it("lehnt lokale Pfade ohne allowLocal ab", async () => {
    const { r, dataDir } = setup();
    await expect(new GitFetcher({ dataDir }).fetch(r.dir, "HEAD", "")).rejects.toMatchObject({ code: "invalid_git_url" });
  });
});

describe("diffTrees", () => {
  it("begrenzt den Textdiff", () => {
    const big = Array.from({ length: 1400 }, (_, i) => `zeile ${i} ${"x".repeat(30)}`).join("\n");
    const d = diffTrees([], [{ path: "a.md", data: Buffer.from(big) }, { path: "b.md", data: Buffer.from(big) }]);
    expect(d.truncated).toBe(true);
  });
});
