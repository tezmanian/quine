import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { execTmpBase, git, tempDir, testBase } from "./stack.js";

const eacces: (file: string) => void = () => {
  throw Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
};

describe("Test-Ordner bei noexec-/tmp", () => {
  it("erlaubtes exec: tmpdir() bleibt die Basis", () => {
    expect(execTmpBase(tmpdir(), () => undefined)).toBe(true);
    expect(testBase(tmpdir(), () => undefined)).toBe(tmpdir());
  });

  it("andere Fehler der Probe (kein EACCES/EPERM) behalten tmpdir()", () => {
    const other = (): void => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    expect(execTmpBase(tmpdir(), other)).toBe(true);
  });

  it("noexec (EACCES/EPERM): Ausweichordner unter .git, dort läuft ein Hook, Probe räumt auf", () => {
    expect(execTmpBase(tmpdir(), eacces)).toBe(false);
    const perm = (): void => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };
    expect(execTmpBase(tmpdir(), perm)).toBe(false);

    const base = testBase(tmpdir(), eacces);
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
    expect(base).toBe(join(common, "quine-test-tmp"));
    expect(existsSync(base)).toBe(true);
    // Der Ausweichordner ist nie im Diff.
    expect(git(process.cwd(), "status", "--porcelain", "--", base)).toBe("");

    const dir = join(base, `hook-test-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      const hook = join(dir, "hook.sh");
      writeFileSync(hook, "#!/bin/sh\nexit 0\n");
      chmodSync(hook, 0o755);
      expect(() => execFileSync(hook, [], { stdio: "ignore" })).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tempDir() liefert einen Ordner, in dem Skripte ausführbar sind", () => {
    const hook = join(tempDir("quine-exec-check-"), "hook.sh");
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    chmodSync(hook, 0o755);
    expect(() => execFileSync(hook, [], { stdio: "ignore" })).not.toThrow();
  });
});
