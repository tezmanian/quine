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

function reader(dir: string, over: { dataDir?: string; gitBin?: string; gitPrefix?: string[]; timeoutMs?: number; maxFileBytes?: number; env?: Record<string, string>; now?: () => number; base?: string } = {}) {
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
    const files = await r.files(project);
    expect(files).toEqual([
      { name: "a.md", size: 3, content: "# A" },
      { name: "b.md", size: 3, content: "# B" },
    ]);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("fehlender inbox/-Ordner: leere Liste", async () => {
    const { r } = reader(repo({ "README.md": "r" }));
    expect(await r.files(project)).toEqual([]);
  });

  it("Symlinks in inbox/ werden ignoriert (kein Ausbruch)", async () => {
    const { r } = reader(repo({ "inbox/ok.md": "ok", "secret.txt": "geheim" }, { "inbox/link.md": "../secret.txt" }));
    expect((await r.files(project)).map((f) => f.name)).toEqual(["ok.md"]);
  });

  it("zu große Datei: Größe ja, Inhalt null", async () => {
    const { r } = reader(repo({ "inbox/big.md": "x".repeat(500), "inbox/small.md": "s" }), { maxFileBytes: 100 });
    expect(await r.files(project)).toEqual([
      { name: "big.md", size: 500, content: null },
      { name: "small.md", size: 1, content: "s" },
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

  it("Fehler (Repo fehlt): 503 ohne Zugangsdaten, Temp-Ordner weg", async () => {
    const secret = "geheimes-token-12345678";
    const { r, dataDir } = reader(join(tmpdir(), "gibt-es-nicht-xyz"), { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_VALUE_0: `Authorization: basic ${secret}` } });
    const error = await r.files(project).catch((e: unknown) => e as Error & { status?: number; code?: string });
    expect(error).toMatchObject({ status: 503, code: "inbox_unavailable" });
    expect((error as Error).message).not.toContain(secret);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("Zeitlimit: Fehler und Temp-Ordner gelöscht", async () => {
    const { r, dataDir } = reader(repo({ "inbox/a.md": "a" }), { gitBin: "/bin/sh", gitPrefix: ["-c", "sleep 30", "sh"], timeoutMs: 300 });
    await expect(r.files(project)).rejects.toMatchObject({ code: "inbox_unavailable", message: expect.stringContaining("Zeitlimit") });
    expect(readdirSync(dataDir)).toEqual([]);
    expect(existsSync(dataDir)).toBe(true);
  });

  it("Zugangsdaten nur über die Umgebung des Prozesses, nie als Argument", async () => {
    const out = join(tmp(), "log.txt");
    const script = `echo "$@ :: $GIT_CONFIG_VALUE_0 :: $GIT_TERMINAL_PROMPT" >> '${out}'; exec git "$@"`;
    const { r } = reader(repo({ "inbox/a.md": "a" }), { gitBin: "/bin/sh", gitPrefix: ["-c", script, "sh"], env: { GIT_CONFIG_VALUE_0: "ENV-GEHEIMNIS" } });
    await r.files(project);
    const lines = readFileSync(out, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) {
      const [args, env, prompt] = line.split(" :: ");
      expect(args).not.toContain("ENV-GEHEIMNIS");
      expect(env).toBe("ENV-GEHEIMNIS");
      expect(prompt).toBe("0");
    }
  });
});

describe("InboxReader ohne Git", () => {
  it("SCM-Plugin fehlt: klare Meldung", async () => {
    const r = new InboxReader({ dataDir: tmp(), log, scmFor: () => undefined });
    await expect(r.files(project)).rejects.toMatchObject({ status: 503, code: "inbox_unavailable" });
  });

  it("git fehlt: Fehlermeldung statt Absturz, Temp-Ordner weg", async () => {
    const dataDir = tmp();
    const r = new InboxReader({ dataDir, log, gitBin: "/nicht/vorhanden/git", scmFor: () => ({ scm: { cloneUrl: async (u) => u, gitAuth: async () => ({ env: {} }) }, defaultBase: "main" }) });
    await expect(r.files(project)).rejects.toMatchObject({ code: "inbox_unavailable" });
    expect(readdirSync(dataDir)).toEqual([]);
  });
});
