import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPatch, runGitBuffer, type GitBufferRunner } from "../src/patch.js";
import { baseGitEnv, runGit } from "../src/push.js";
import { silentLogger } from "../src/log.js";
import { authSecrets, buildKnownSecrets } from "../src/secrets.js";
import { PATTERN_SAMPLES, VALUE, encodedSamples } from "./secret-samples.js";
import { basesOf, git, makeRemote, tempDir } from "./stack.js";

/** Klon wie ihn die Sandbox anlegt, Branch quine/t. */
function clone(): string {
  const dir = join(tempDir("quine-patch-clone-"), "klon");
  git(tmpdir(), "clone", "--quiet", makeRemote(), dir);
  git(dir, "checkout", "--quiet", "-b", "quine/t");
  return dir;
}

const create = (dir: string, over: Partial<Parameters<typeof createPatch>[0]> = {}) => createPatch({ dir, baseSha: basesOf(dir).startSha, secrets: [], maxBytes: 20 * 1024 * 1024, log: silentLogger, ...over });
const write = (dir: string, rel: string, content: string | Buffer): void => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), content);
};
const BIN = Buffer.from([0, 1, 2, 3, 255, 254, 0, 200, 10, 13, 0]);
const snapshot = (dir: string): string => git(dir, "status", "--porcelain=v1", "-z") + git(dir, "stash", "list");

/** Frischer Klon des Remotes, in dem der Patch angewendet wird. */
const fresh = (): string => {
  const dir = join(tempDir("quine-patch-apply-"), "ziel");
  git(tmpdir(), "clone", "--quiet", makeRemote(), dir);
  return dir;
};
const savePatch = (data: Buffer): string => {
  const file = join(tempDir("quine-patch-file-"), "p.patch");
  writeFileSync(file, data);
  return file;
};

describe("createPatch", () => {
  it("ungetracktes node_modules/ ohne .gitignore kommt nicht in den Patch; eine echte Änderung daneben schon", async () => {
    const dir = clone();
    write(dir, "node_modules/pkg/index.js", "x\n");
    write(dir, "packages/a/node_modules/pkg/index.js", "x\n");
    write(dir, "src/neu.ts", "export const x = 1;\n");
    const result = await create(dir);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    const text = result.data.toString("utf8");
    expect(text).toContain("src/neu.ts");
    expect(text).not.toContain("node_modules");
  });

  it("offene Änderungen (neu, geändert, gelöscht, Binärdatei): git apply gelingt Byte-genau", async () => {
    const dir = clone();
    write(dir, "README.md", "# Test\ngeändert\n");
    write(dir, "src/neu.ts", "export const x = 1;\n");
    write(dir, "bild.bin", BIN);
    const result = await create(dir);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    const target = fresh();
    git(target, "apply", savePatch(result.data));
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe("# Test\ngeändert\n");
    expect(readFileSync(join(target, "src/neu.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(target, "bild.bin")).equals(BIN)).toBe(true);
  });

  it("gelöschte Dateien kommen als Löschung im Patch", async () => {
    const dir = clone();
    execFileSync("rm", [join(dir, "README.md")]);
    const result = await create(dir);
    if (result.kind !== "ok") throw new Error(result.kind);
    const target = fresh();
    git(target, "apply", savePatch(result.data));
    expect(existsSync(join(target, "README.md"))).toBe(false);
  });

  it("nach Commits: git am wendet sie an (mit Binärdatei und Autor)", async () => {
    const dir = clone();
    write(dir, "a.txt", "eins\n");
    write(dir, "b.bin", BIN);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "Erster");
    write(dir, "a.txt", "zwei\n");
    git(dir, "commit", "--quiet", "-am", "Zweiter");
    const result = await create(dir);
    if (result.kind !== "ok") throw new Error(result.kind);
    expect(result.data.toString("utf8")).toContain("Subject: [PATCH 1/2] Erster");
    const target = fresh();
    git(target, "am", savePatch(result.data));
    expect(readFileSync(join(target, "a.txt"), "utf8")).toBe("zwei\n");
    expect(readFileSync(join(target, "b.bin")).equals(BIN)).toBe(true);
    expect(git(target, "log", "--format=%s").trim().split("\n")).toEqual(["Zweiter", "Erster", "Anfang"]);
  });

  it("Commits plus offene Änderungen: git am wendet beides an", async () => {
    const dir = clone();
    write(dir, "a.txt", "committet\n");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "Erster");
    write(dir, "offen.txt", "noch nicht committet\n");
    write(dir, "a.txt", "committet\nund geändert\n");
    const result = await create(dir);
    if (result.kind !== "ok") throw new Error(result.kind);
    const target = fresh();
    git(target, "am", savePatch(result.data));
    expect(readFileSync(join(target, "a.txt"), "utf8")).toBe("committet\nund geändert\n");
    expect(readFileSync(join(target, "offen.txt"), "utf8")).toBe("noch nicht committet\n");
  });

  it(".quine/ ist nicht enthalten (offen und auch, wenn der Agent es committet hat)", async () => {
    const dir = clone();
    write(dir, ".quine/plan.json", "{\"geheim\":\"notiz\"}");
    write(dir, "x.txt", "x\n");
    let result = await create(dir);
    if (result.kind !== "ok") throw new Error(result.kind);
    expect(result.data.toString()).toContain("x.txt");
    expect(result.data.toString()).not.toContain(".quine");
    expect(result.data.toString()).not.toContain("notiz");

    git(dir, "add", "-f", ".quine/plan.json", "x.txt");
    git(dir, "commit", "--quiet", "-m", "mit .quine");
    result = await create(dir);
    if (result.kind !== "ok") throw new Error(result.kind);
    expect(result.data.toString()).toContain("x.txt");
    expect(result.data.toString()).not.toContain("notiz");
  });

  it("nur .quine/ oder keine Änderungen: kein Patch", async () => {
    const dir = clone();
    expect(await create(dir)).toEqual({ kind: "none" });
    write(dir, ".quine/plan.json", "{}");
    expect(await create(dir)).toEqual({ kind: "none" });
  });

  it("Größengrenze: größer als maxBytes ist too-large, genau die Grenze nicht", async () => {
    const dir = clone();
    write(dir, "gross.txt", `${"x".repeat(5000)}\n`);
    const ok = await create(dir);
    if (ok.kind !== "ok") throw new Error(ok.kind);
    expect(await create(dir, { maxBytes: ok.data.length })).toMatchObject({ kind: "ok" });
    expect(await create(dir, { maxBytes: ok.data.length - 1 })).toMatchObject({ kind: "too-large" });
    // Ausgabe weit über maxBuffer (maxBytes + 1 MB): Abbruch des Prozesses wird als zu groß erkannt
    write(dir, "riesig.bin", Buffer.alloc(3 * 1024 * 1024, 7));
    const big = await create(dir, { maxBytes: 1000 });
    expect(big.kind).toBe("too-large");
    expect(big.kind === "too-large" && big.bytes).toBeGreaterThan(1000);
  });

  it("Secret im Patch: verworfen, ohne Inhalt im Ergebnis und im Log", async () => {
    const dir = clone();
    write(dir, "config.txt", "token=ghp_supergeheimerWert1234\n");
    const lines: string[] = [];
    const log = { debug: (m: string, d?: unknown) => lines.push(m + JSON.stringify(d)), info: (m: string, d?: unknown) => lines.push(m + JSON.stringify(d)), warn: (m: string, d?: unknown) => lines.push(m + JSON.stringify(d)), error: (m: string, d?: unknown) => lines.push(m + JSON.stringify(d)) };
    const result = await create(dir, { secrets: authSecrets({ GIT_CONFIG_VALUE_0: "Authorization: basic abc", TOKEN: "ghp_supergeheimerWert1234" }), log });
    expect(result).toEqual({ kind: "secret" });
    expect(lines.join("\n")).not.toContain("ghp_supergeheimerWert1234");
  });

  it("Agent-Token und Worker-Token im Patch: verworfen, das Log nennt nur den Namen", async () => {
    const lines: string[] = [];
    const log = { debug: () => undefined, info: () => undefined, warn: (m: string, d?: unknown) => lines.push(m + JSON.stringify(d)), error: () => undefined };
    const secrets = await buildKnownSecrets({ secretNames: ["CLAUDE_CODE_OAUTH_TOKEN"], source: () => "sk-ant-oat-dummy-agent-0001", workerToken: "worker-token-dummy-0002" });
    for (const [file, value, name] of [["a.txt", "sk-ant-oat-dummy-agent-0001", "CLAUDE_CODE_OAUTH_TOKEN"], ["b.txt", "worker-token-dummy-0002", "QUINE_WORKER_TOKEN"]] as const) {
      const dir = clone();
      write(dir, file, `x=${value}\n`);
      expect(await create(dir, { secrets, log })).toEqual({ kind: "secret" });
      expect(lines.join("\n")).toContain(name);
      expect(lines.join("\n")).not.toContain(value);
    }
    const clean = clone();
    write(clean, "ok.txt", "nichts Geheimes\n");
    expect((await create(clean, { secrets })).kind).toBe("ok");
  });

  it("Secret in einer Binärdatei (im --binary-Diff komprimiert) wird erkannt", async () => {
    const dir = clone();
    write(dir, "blob.bin", Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from("sk-ant-oat-dummy-agent-0001"), Buffer.from([0, 9])]));
    const secrets = await buildKnownSecrets({ secretNames: ["CLAUDE_CODE_OAUTH_TOKEN"], source: () => "sk-ant-oat-dummy-agent-0001" });
    expect(await create(dir, { secrets })).toEqual({ kind: "secret" });
  });

  it("der echte Index des Klons und der Arbeitsbaum bleiben unverändert; keine temporären Dateien im Klon", async () => {
    const dir = clone();
    write(dir, "neu.txt", "neu\n");
    write(dir, "README.md", "anders\n");
    const before = snapshot(dir); // `git status` schreibt den Index neu: erst danach festhalten
    const indexBefore = readFileSync(join(dir, ".git", "index"));
    // Eigenes TMPDIR: Andere Testdateien legen parallel eigene quine-patch-* im gemeinsamen tmpdir() an (sonst wackelt der Test).
    const ownTmp = tempDir();
    const tmpEnv = process.env["TMPDIR"];
    process.env["TMPDIR"] = ownTmp;
    try {
      expect(tmpdir()).toBe(ownTmp);
      await create(dir);
    } finally {
      if (tmpEnv === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = tmpEnv;
    }
    expect(readFileSync(join(dir, ".git", "index")).equals(indexBefore)).toBe(true);
    expect(snapshot(dir)).toBe(before);
    expect(git(dir, "status", "--porcelain")).toContain("?? neu.txt"); // weiterhin nicht vorgemerkt
    expect(readdirSync(ownTmp).filter((f) => f.startsWith("quine-patch-"))).toEqual([]);
    expect(statSync(join(dir, ".git", "index")).isFile()).toBe(true);
  });

  it("manipulierte Git-Konfiguration bricht ab (kein Git-Aufruf mit Filtern oder Diff-Programmen)", async () => {
    const dir = clone();
    write(dir, "x.txt", "x\n");
    git(dir, "config", "filter.evil.clean", "touch /tmp/quine-evil");
    await expect(create(dir)).rejects.toThrow(/Git-Konfiguration des Klons wurde verändert/);
    git(dir, "config", "--unset", "filter.evil.clean");
    git(dir, "config", "diff.external", "echo");
    await expect(create(dir)).rejects.toThrow(/verändert/);
  });

  it("Hooks des Klons laufen nicht", async () => {
    const dir = clone();
    write(dir, "x.txt", "x\n");
    const marker = join(tempDir(), "hook-lief");
    for (const name of ["pre-commit", "post-checkout", "reference-transaction"]) {
      write(dir, `.git/hooks/${name}`, `#!/bin/sh\ntouch ${marker}\n`);
      execFileSync("chmod", ["+x", join(dir, ".git/hooks", name)]);
    }
    expect((await create(dir)).kind).toBe("ok");
    expect(existsSync(marker)).toBe(false);
  });

  it("ungültige oder fehlende baseSha: no-base", async () => {
    const dir = clone();
    write(dir, "x.txt", "x\n");
    expect(await create(dir, { baseSha: "" })).toEqual({ kind: "no-base" });
    expect(await create(dir, { baseSha: "origin/HEAD" })).toEqual({ kind: "no-base" });
    expect(await create(dir, { baseSha: "0".repeat(40) })).toEqual({ kind: "no-base" });
  });

  it("Commits des Agents sind im Patch, auch wenn er refs/remotes/origin/* auf seinen HEAD verbiegt; offene Änderungen kommen dazu", async () => {
    const dir = clone();
    const base = basesOf(dir).startSha;
    write(dir, "eins.txt", "1\n");
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", "eins");
    write(dir, "zwei.txt", "2\n");
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", "zwei");
    git(dir, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
    git(dir, "update-ref", "refs/remotes/origin/quine/t", "HEAD");
    write(dir, "offen.txt", "o\n");
    const result = await create(dir, { baseSha: base });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    const text = result.data.toString("utf8");
    expect(text).toContain("Subject: [PATCH 1/2] eins");
    expect(text).toContain("Subject: [PATCH 2/2] zwei");
    expect(text).toContain("offen.txt");
    expect(git(dir, "rev-list", "--count", "HEAD").trim()).toBe(String(Number(git(dir, "rev-list", "--count", base).trim()) + 2));
  });

  it("alle Git-Aufrufe tragen die Schutz-Argumente und --no-ext-diff/--no-textconv, Umgebung ohne Secrets", async () => {
    const dir = clone();
    write(dir, "x.txt", "x\n");
    const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
    const gitText: typeof runGit = async (args, opts) => {
      calls.push({ args, env: opts.env });
      return runGit(args, opts);
    };
    const gitBuf: GitBufferRunner = async (args, opts) => {
      calls.push({ args, env: opts.env });
      return runGitBuffer(args, opts);
    };
    process.env["QUINE_TEST_GEHEIM"] = "geheim-im-worker";
    try {
      await create(dir, { git: gitText, gitBuffer: gitBuf });
    } finally {
      delete process.env["QUINE_TEST_GEHEIM"];
    }
    expect(calls.length).toBeGreaterThan(4);
    for (const call of calls) {
      expect(call.args.slice(0, 4)).toEqual(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]);
      expect(call.args.join(" ")).toContain("core.attributesFile=");
      expect(JSON.stringify(call.env)).not.toContain("geheim-im-worker");
      expect(call.env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
    }
    const diffs = calls.filter((c) => c.args.includes("diff") || c.args.includes("format-patch"));
    expect(diffs.length).toBeGreaterThan(0);
    for (const call of diffs) expect(call.args).toEqual(expect.arrayContaining(["--no-ext-diff", "--no-textconv"]));
    expect(calls.some((c) => c.env["GIT_INDEX_FILE"] !== undefined && !c.env["GIT_INDEX_FILE"].startsWith(dir))).toBe(true);
    void baseGitEnv;
  });
});

describe("createPatch: weitere Kodierungen und Muster (secrets.patterns)", () => {
  const logTo = (lines: string[]) => ({
    debug: () => undefined,
    info: (m: string, d?: unknown) => lines.push(m + JSON.stringify(d)),
    warn: (m: string, d?: unknown) => lines.push(m + JSON.stringify(d)),
    error: () => undefined,
  });

  for (const [name, text] of Object.entries(encodedSamples())) {
    it(`${name}: Patch verworfen, das Log nennt nur den Namen`, async () => {
      const secrets = await buildKnownSecrets({ secretNames: ["MEIN_SECRET"], source: () => VALUE });
      const dir = clone();
      write(dir, "config.txt", text);
      const lines: string[] = [];
      expect(await create(dir, { secrets, log: logTo(lines) })).toEqual({ kind: "secret" });
      expect(lines.join("\n")).toContain("MEIN_SECRET");
      expect(lines.join("\n")).not.toContain(VALUE);
    });
  }

  for (const [name, sample] of Object.entries(PATTERN_SAMPLES)) {
    it(`Muster ${name}: block verwirft, warn lädt mit Hinweis, off ignoriert`, async () => {
      const content = `key = ${sample}\n`;
      const lines: string[] = [];
      const blocked = clone();
      write(blocked, "k.txt", content);
      expect(await create(blocked, { log: logTo(lines) })).toEqual({ kind: "secret" }); // Standard: block
      expect(await create(blocked, { patternMode: "block", log: logTo(lines) })).toEqual({ kind: "secret" });

      const warned = await create(blocked, { patternMode: "warn", log: logTo(lines) });
      expect(warned.kind).toBe("ok");
      if (warned.kind === "ok") expect(warned.warnings?.join("\n")).toContain(name);
      const off = await create(blocked, { patternMode: "off", log: logTo(lines) });
      expect(off.kind).toBe("ok");
      if (off.kind === "ok") expect(off.warnings).toBeUndefined();
      expect(lines.join("\n")).toContain(name);
      expect(lines.join("\n")).not.toContain(sample);
    });
  }

  it("Muster in einem Commit des Agents wird ebenfalls erkannt", async () => {
    const dir = clone();
    write(dir, "k.txt", `key = ${PATTERN_SAMPLES["GitHub-Token (ghp_)"]}\n`);
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "--quiet", "-m", "x");
    expect(await create(dir)).toEqual({ kind: "secret" });
  });
});
