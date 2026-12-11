import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { InboxReader, isInboxFileName } from "../src/inbox-reader.js";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "inbox-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });

/** Lokales Repo mit Branch `trunk` und `inbox/`-Inhalt */
function repo(files: Record<string, string>, links: Record<string, string> = {}): string {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "trunk");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    symlinkSync(target, join(dir, path));
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "x");
  return dir;
}

function reader(dir: string, over: { dataDir?: string; gitBin?: string; gitPrefix?: string[]; timeoutMs?: number; totalTimeoutMs?: number; maxFileBytes?: number; env?: Record<string, string>; now?: () => number; base?: string } = {}) {
  const dataDir = over.dataDir ?? tmp();
  const calls = { auth: 0 };
  const r = new InboxReader({
    dataDir,
    log,
    scmFor: () => ({
      scm: { cloneUrl: async () => `file://${dir}`, gitAuth: async () => ((calls.auth++, { env: over.env ?? {} })) },
      defaultBase: over.base ?? "main",
    }),
    ...(over.gitBin ? { gitBin: over.gitBin } : {}),
    ...(over.gitPrefix ? { gitPrefix: over.gitPrefix } : {}),
    ...(over.timeoutMs ? { timeoutMs: over.timeoutMs } : {}),
    ...(over.totalTimeoutMs ? { totalTimeoutMs: over.totalTimeoutMs } : {}),
    ...(over.maxFileBytes ? { maxFileBytes: over.maxFileBytes } : {}),
    ...(over.now ? { now: over.now } : {}),
  });
  return { r, dataDir, calls };
}
const project = { id: "p1", repoUrl: "https://example.test/r.git", scmPlugin: "x" };

describe("isInboxFileName", () => {
  it("nur einfache .md-Namen", () => {
    expect(isInboxFileName("2026-12-10-frage.md")).toBe(true);
    for (const bad of ["../x.md", "a/b.md", "x.txt", ".md", "a..b/../c.md", "-x.md", "a b.md", ""]) expect(isInboxFileName(bad), bad).toBe(false);
  });
});

describe.skipIf(!hasGit)("InboxReader mit lokalem Git-Repo", () => {
  it("liest inbox/ im Standard-Branch (HEAD des Remotes, nicht defaultBase), sortiert, ohne Verzeichnisse und Nicht-.md", async () => {
    const dir = repo({ "inbox/b.md": "# B", "inbox/a.md": "# A", "inbox/notes.txt": "x", "inbox/sub/c.md": "c", "README.md": "r" });
    const { r, dataDir } = reader(dir);
    const { files } = await r.files(project);
    expect(files).toEqual([
      { name: "a.md", size: 3, content: "# A" },
      { name: "b.md", size: 3, content: "# B" },
    ]);
    expect(readdirSync(dataDir)).toEqual(["inbox-mirror"]);
  });

  it("fehlender inbox/-Ordner: leere Liste", async () => {
    const { r } = reader(repo({ "README.md": "r" }));
    expect((await r.files(project)).files).toEqual([]);
  });

  it("Symlinks in inbox/ werden ignoriert (kein Ausbruch)", async () => {
    const { r } = reader(repo({ "inbox/ok.md": "ok", "secret.txt": "geheim" }, { "inbox/link.md": "../secret.txt" }));
    expect((await r.files(project)).files.map((f) => f.name)).toEqual(["ok.md"]);
  });

  it("zu große Datei: Größe ja, Inhalt null", async () => {
    const { r } = reader(repo({ "inbox/big.md": "x".repeat(500), "inbox/small.md": "s" }), { maxFileBytes: 100 });
    expect((await r.files(project)).files).toEqual([
      { name: "big.md", size: 500, content: null },
      { name: "small.md", size: 1, content: "s" },
    ]);
  });

  it("große Datei neben kleiner (Grenzfall size == Limit): kein Fehler, Spiegel bleibt, zweiter Abruf geht", async () => {
    let now = 0;
    const { r, dataDir } = reader(repo({ "inbox/big.md": "x".repeat(5000), "inbox/edge.md": "e".repeat(100), "inbox/small.md": "s" }), { maxFileBytes: 100, now: () => now });
    const expected = [
      { name: "big.md", size: 5000, content: null },
      { name: "edge.md", size: 100, content: "e".repeat(100) },
      { name: "small.md", size: 1, content: "s" },
    ];
    const first = await r.files(project);
    expect(first.stale).toBe(false);
    expect(first.files).toEqual(expected);
    expect(existsSync(join(dataDir, "inbox-mirror", project.id))).toBe(true);
    now += 120_000;
    const second = await r.files(project);
    expect(second.stale).toBe(false);
    expect(second.files).toEqual(expected);
  });

  it("nur große Dateien: alle mit content null", async () => {
    const { r } = reader(repo({ "inbox/a.md": "a".repeat(300), "inbox/b.md": "b".repeat(400) }), { maxFileBytes: 100 });
    expect((await r.files(project)).files).toEqual([
      { name: "a.md", size: 300, content: null },
      { name: "b.md", size: 400, content: null },
    ]);
  });

  it("zwischengespeichert (60 s) und höchstens ein Abruf gleichzeitig", async () => {
    let now = 0;
    const { r, calls } = reader(repo({ "inbox/a.md": "a" }), { now: () => now });
    await Promise.all([r.files(project), r.files(project), r.files(project)]);
    expect(calls.auth).toBe(1);
    now = 30_000;
    await r.files(project);
    expect(calls.auth).toBe(1);
    now = 61_000;
    await r.files(project);
    expect(calls.auth).toBe(2);
  });

  it("Fehler (Repo fehlt): 503 ohne Zugangsdaten, Spiegel bleibt", async () => {
    const secret = "geheimes-token-12345678";
    const { r, dataDir } = reader(join(tmpdir(), "gibt-es-nicht-xyz"), { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_VALUE_0: `Authorization: basic ${secret}` } });
    const error = await r.files(project).catch((e: unknown) => e as Error & { status?: number; code?: string });
    expect(error).toMatchObject({ status: 503, code: "inbox_unavailable" });
    expect((error as Error).message).not.toContain(secret);
    expect(existsSync(join(dataDir, "inbox-mirror", "p1"))).toBe(true); // Netz-/Fetch-Fehler: Spiegel bleibt
  });

  it("Zeitlimit je Aufruf: Fehler nennt Schritt und Limit", async () => {
    const { r, dataDir } = reader(repo({ "inbox/a.md": "a" }), { gitBin: "/bin/sh", gitPrefix: ["-c", 'case "$1" in fetch) sleep 30;; esac; exec git "$@"', "sh"], timeoutMs: 300 });
    await expect(r.files(project)).rejects.toMatchObject({ code: "inbox_unavailable", message: expect.stringMatching(/Zeitlimit von 300 ms im Schritt fetch/) });
    expect(readdirSync(dataDir).filter((n) => n.startsWith("inbox-tmp-"))).toEqual([]);
  });

  it("Zugangsdaten nur über die Umgebung des Prozesses, nie als Argument", async () => {
    const out = join(tmp(), "log.txt");
    const script = `echo "$@ :: $GIT_CONFIG_VALUE_0 :: $GIT_TERMINAL_PROMPT" >> '${out}'; exec git "$@"`;
    const { r } = reader(repo({ "inbox/a.md": "a" }), { gitBin: "/bin/sh", gitPrefix: ["-c", script, "sh"], env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: "ENV-GEHEIMNIS" } });
    await r.files(project);
    const lines = readFileSync(out, "utf8").trim().split("\n").filter((l) => !l.startsWith("init ")); // init läuft ohne Zugangsdaten
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) {
      const [args, env, prompt] = line.split(" :: ");
      expect(args).not.toContain("ENV-GEHEIMNIS");
      expect(env).toBe("ENV-GEHEIMNIS");
      expect(prompt).toBe("0");
    }
  });

  it("Gesamtzeitlimit über alle Schritte greift, Meldung nennt Schritt und Limit", async () => {
    // ls-remote und init sind schnell, der Fetch hängt
    const script = 'case "$1" in fetch) sleep 30;; esac; exec git "$@"';
    const { r } = reader(repo({ "inbox/a.md": "a" }), { gitBin: "/bin/sh", gitPrefix: ["-c", script, "sh"], totalTimeoutMs: 1500, timeoutMs: 20_000 });
    await expect(r.files(project)).rejects.toMatchObject({ code: "inbox_unavailable", message: expect.stringMatching(/Zeitlimit von 1.5 s im Schritt fetch überschritten/) });
  });

  it("Spiegel bleibt bestehen, zweiter Abruf nach Cache-Ablauf holt inkrementell", async () => {
    const dir = repo({ "inbox/a.md": "a" });
    let now = 0;
    const { r, dataDir } = reader(dir, { now: () => now });
    expect((await r.files(project)).files.map((f) => f.name)).toEqual(["a.md"]);
    const mirror = join(dataDir, "inbox-mirror", "p1");
    expect(existsSync(mirror)).toBe(true);
    writeFileSync(join(dir, "inbox", "b.md"), "b");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "y");
    now = 61_000;
    expect((await r.files(project)).files.map((f) => f.name)).toEqual(["a.md", "b.md"]);
    expect(existsSync(mirror)).toBe(true);
    expect(readdirSync(dataDir)).toEqual(["inbox-mirror"]);
  });

  it("Fehler nach erfolgreichem Stand: alter Stand mit stale und Alter; ohne alten Stand inbox_unavailable", async () => {
    const dir = repo({ "inbox/a.md": "a" });
    let now = 0;
    const { r } = reader(dir, { now: () => now });
    expect(await r.files(project)).toMatchObject({ stale: false, ageSeconds: 0 });
    rmSync(dir, { recursive: true, force: true });
    now = 90_000;
    const res = await r.files(project);
    expect(res).toMatchObject({ stale: true, ageSeconds: 90, files: [{ name: "a.md", content: "a" }] });
    expect(res.error).toEqual(expect.any(String));
    const fresh = reader(join(tmpdir(), "gibt-es-nicht-xyz")).r;
    await expect(fresh.files(project)).rejects.toMatchObject({ code: "inbox_unavailable" });
  });

  it("Zeitlimit mit altem Stand: stale mit Schritt in der Meldung", async () => {
    const dir = repo({ "inbox/a.md": "a" });
    let now = 0;
    const flag = join(tmp(), "slow");
    const script = `[ -e '${flag}' ] && [ "$1" = fetch ] && sleep 30; exec git "$@"`;
    const { r } = reader(dir, { now: () => now, gitBin: "/bin/sh", gitPrefix: ["-c", script, "sh"], totalTimeoutMs: 2000 });
    await r.files(project);
    writeFileSync(flag, "");
    now = 70_000;
    const res = await r.files(project);
    expect(res.stale).toBe(true);
    expect(res.error).toMatch(/Zeitlimit von 2 s im Schritt fetch/);
  });

  it("Zugangsdaten nicht in der Git-Config des Spiegels; Wechsel der repoUrl baut den Spiegel neu", async () => {
    const dir = repo({ "inbox/a.md": "a" });
    const secret = "geheimes-token-12345678";
    const { r, dataDir } = reader(dir, { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: `Authorization: basic ${secret}` } });
    await r.files(project);
    const mirror = join(dataDir, "inbox-mirror", "p1");
    const config = readFileSync(join(mirror, "config"), "utf8");
    expect(config).not.toContain(secret);
    expect(config).not.toContain(dir);
    writeFileSync(join(mirror, "stempel"), "x");
    await r.files({ ...project, repoUrl: "https://example.test/anderes.git" });
    expect(existsSync(join(mirror, "stempel"))).toBe(false);
  });

  it("Fetch-Fehler (Netz/Auth) löscht den Spiegel nicht", async () => {
    const flag = join(tmp(), "fail");
    let now = 1_000_000;
    const { r, dataDir } = reader(repo({ "inbox/a.md": "a" }), {
      now: () => now,
      gitBin: "/bin/sh",
      gitPrefix: ["-c", `if [ "$1" = fetch ] && [ -e '${flag}' ]; then echo 'fatal: Authentication failed' >&2; exit 128; fi; exec git "$@"`, "sh"],
    });
    await r.files(project);
    const mirror = join(dataDir, "inbox-mirror", "p1");
    writeFileSync(join(mirror, "stempel"), "x");
    writeFileSync(flag, "");
    now += 120_000;
    const res = await r.files(project);
    expect(res.stale).toBe(true);
    expect(existsSync(join(mirror, "stempel"))).toBe(true);
  });

  it("Blobs gebündelt: Zahl der Git-Aufrufe unabhängig von der Dateizahl", async () => {
    const count = async (n: number): Promise<number> => {
      const out = join(tmp(), "calls.txt");
      const files: Record<string, string> = {};
      for (let i = 0; i < n; i++) files[`inbox/f${i}.md`] = `inhalt ${i}`;
      const { r } = reader(repo(files), { gitBin: "/bin/sh", gitPrefix: ["-c", `echo x >> '${out}'; exec git "$@"`, "sh"] });
      expect((await r.files(project)).files).toHaveLength(n);
      return readFileSync(out, "utf8").trim().split("\n").length;
    };
    expect(await count(2)).toBe(await count(25));
  });
});

describe("InboxReader ohne Git", () => {
  it("SCM-Plugin fehlt: klare Meldung", async () => {
    const r = new InboxReader({ dataDir: tmp(), log, scmFor: () => undefined });
    await expect(r.files(project)).rejects.toMatchObject({ status: 503, code: "inbox_unavailable" });
  });

  it("git fehlt: Fehlermeldung statt Absturz", async () => {
    const dataDir = tmp();
    const r = new InboxReader({ dataDir, log, gitBin: "/nicht/vorhanden/git", scmFor: () => ({ scm: { cloneUrl: async (u) => u, gitAuth: async () => ({ env: {} }) }, defaultBase: "main" }) });
    await expect(r.files(project)).rejects.toMatchObject({ code: "inbox_unavailable" });
    expect(readdirSync(dataDir).filter((n) => n.startsWith("inbox-tmp-"))).toEqual([]);
  });
});
