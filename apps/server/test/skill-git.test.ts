import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SkillStore } from "../src/skill-collection.js";
import { GitFetcher, SkillUpdates, diffTrees, isPrivateIp, supportsPinning, validateGitUrl } from "../src/skill-git.js";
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
  it.each(["http://example.com/a.git", "ssh://git@example.com/a.git", "git@github.com:a/b.git", "file:///etc", "/tmp/x", "https://user:pw@example.com/a.git", "https://localhost/a.git", "https://127.0.0.1/a.git", "https://10.1.2.3/a.git", "https://[::1]/a.git", "https://intranet/a.git", "https://example.com/a.git?x=1", "https://exa mple.com/", "-oProxyCommand=x", "", "https://example.com/a'b", "https://[::ffff:127.0.0.1]/a.git", "https://[::ffff:7f00:1]/a.git", "https://0.0.0.0/a.git", "https://100.64.1.1/a.git", "https://198.18.0.1/a.git", "https://198.19.255.1/a.git", "https://224.0.0.1/a.git", "https://[ff02::1]/a.git", "https://[fec0::1]/a.git", "https://[fd00::1]/a.git", "https://[fe80::1]/a.git", "https://192.0.0.8/a.git", "https://169.254.169.254/a.git", "https://[64:ff9b::a00:1]/a.git", "https://2130706433/a.git", "https://0x7f.1/a.git"])("lehnt %j ab", (u) => {
    expect(() => validateGitUrl(u)).toThrow();
  });
  it("nimmt https mit öffentlichem Host", () => {
    expect(validateGitUrl("https://github.com/a/b.git")).toBe("https://github.com/a/b.git");
  });
});

describe("isPrivateIp", () => {
  it.each(["10.0.0.1", "127.0.0.1", "0.0.0.0", "100.64.0.1", "198.18.0.1", "192.0.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:10.0.0.1", "::ffff:a00:1", "fec0::1", "ff02::1", "fc00::1", "fe80::1", "2002:7f00:1::", "kaputt"])("%s ist intern", (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });
  it.each(["8.8.8.8", "140.82.112.3", "198.20.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "2001:4860:4860::8888"])("%s ist öffentlich", (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });
  it("erkennt die git-Version für das Pinning", () => {
    expect(supportsPinning("git version 2.39.5")).toBe(true);
    expect(supportsPinning("git version 2.36.1")).toBe(false);
    expect(supportsPinning("git version 3.0.0")).toBe(true);
    expect(supportsPinning("")).toBe(false);
  });
});

describe("GitFetcher: Netzschutz", () => {
  function fake(resolve: (h: string) => Promise<string[]>, version = "git version 2.39.5") {
    const calls: string[][] = [];
    const dataDir = mkdtempSync(join(tmpdir(), "skills-ssrf-"));
    const runGit = async (args: string[]): Promise<Buffer> => {
      calls.push(args);
      if (args[0] === "--version") return Buffer.from(version);
      if (args[0] === "fetch" || args.includes("fetch")) throw new Error("git fetch fehlgeschlagen: stop");
      return Buffer.alloc(0);
    };
    return { calls, fetcher: new GitFetcher({ dataDir, resolve, runGit }) };
  }
  it.each([["10.0.0.5"], ["127.0.0.1"], ["::1"], ["169.254.169.254"]])("lehnt Host ab, der auf %s auflöst, ohne git aufzurufen", async (ip) => {
    const { calls, fetcher } = fake(async () => [ip]);
    await expect(fetcher.fetch("https://git.example.com/a.git", "HEAD", "")).rejects.toMatchObject({ status: 400, code: "invalid_git_url" });
    expect(calls).toEqual([]);
  });
  it("lehnt eine gemischte Antwort (öffentlich + privat) ab", async () => {
    const { calls, fetcher } = fake(async () => ["8.8.8.8", "10.0.0.5"]);
    await expect(fetcher.fetch("https://git.example.com/a.git", "HEAD", "")).rejects.toMatchObject({ status: 400, code: "invalid_git_url" });
    expect(calls).toEqual([]);
  });
  it("Auflösung schlägt fehl → 422", async () => {
    const { calls, fetcher } = fake(async () => { throw new Error("ENOTFOUND"); });
    await expect(fetcher.fetch("https://git.example.com/a.git", "HEAD", "")).rejects.toMatchObject({ status: 422, code: "git_failed" });
    expect(calls).toEqual([]);
  });
  it("lehnt andere Ports als 443 ab", async () => {
    const { calls, fetcher } = fake(async () => ["8.8.8.8"]);
    await expect(fetcher.fetch("https://git.example.com:8443/a.git", "HEAD", "")).rejects.toMatchObject({ status: 400, code: "invalid_git_url" });
    expect(calls).toEqual([]);
  });
  it("nagelt öffentliche Adressen fest und schaltet Weiterleitungen ab", async () => {
    const { calls, fetcher } = fake(async () => ["8.8.8.8", "2606:4700::1111"]);
    await expect(fetcher.fetch("https://git.example.com/a.git", "HEAD", "")).rejects.toMatchObject({ status: 422, code: "git_failed" });
    const f = calls.find((c) => c.includes("fetch")) as string[];
    expect(f).toContain("http.followRedirects=false");
    expect(f).toContain("http.curloptResolve=git.example.com:443:8.8.8.8,[2606:4700::1111]");
    expect(f.indexOf("http.curloptResolve=git.example.com:443:8.8.8.8,[2606:4700::1111]")).toBeLessThan(f.indexOf("fetch"));
  });
  it("weist die Git-Quelle ohne Pinning (alte git-Version) ab; fail closed", async () => {
    const { calls, fetcher } = fake(async () => ["8.8.8.8"], "git version 2.30.2");
    await expect(fetcher.fetch("https://git.example.com/a.git", "HEAD", "")).rejects.toMatchObject({ status: 422, code: "git_unsupported" });
    expect(calls.some((c) => c.includes("fetch"))).toBe(false);
  });
  it("IP-Literal braucht keine Auflösung, aber Weiterleitungen sind aus", async () => {
    const { calls, fetcher } = fake(async () => { throw new Error("nicht aufrufen"); });
    await expect(fetcher.fetch("https://8.8.8.8/a.git", "HEAD", "")).rejects.toMatchObject({ code: "git_failed" });
    expect((calls.find((c) => c.includes("fetch")) as string[])).toContain("http.followRedirects=false");
  });
  it("folgt keiner Weiterleitung (lokaler HTTP-Server, git mit followRedirects=false)", async () => {
    const http = await import("node:http");
    let hits = 0;
    const target = http.createServer((_q, res) => { hits++; res.end("x"); });
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
    const tport = (target.address() as { port: number }).port;
    const redirect = http.createServer((_q, res) => { res.writeHead(302, { location: `http://127.0.0.1:${tport}/internal` }); res.end(); });
    await new Promise<void>((r) => redirect.listen(0, "127.0.0.1", r));
    const rport = (redirect.address() as { port: number }).port;
    try {
      const work = mkdtempSync(join(tmpdir(), "redir-"));
      git(work, "init", "-q", "--bare");
      const { execFile } = await import("node:child_process");
      const fetchIt = (args: string[]): Promise<string | null> => new Promise((res) => execFile("git", [...args, "fetch", "--depth", "1", `http://127.0.0.1:${rport}/a.git`, "HEAD"], { cwd: work, timeout: 20_000, env: { PATH: process.env.PATH ?? "", HOME: work, GIT_TERMINAL_PROMPT: "0" } }, (e, _o, err) => res(e ? String(err) : null)));
      expect(await fetchIt(["-c", "http.followRedirects=false"])).toContain("302");
      expect(hits).toBe(0);
      await fetchIt([]); // Gegenprobe: ohne die Einstellung folgt git der Weiterleitung
      expect(hits).toBeGreaterThan(0);
    } finally {
      target.close();
      redirect.close();
    }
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
