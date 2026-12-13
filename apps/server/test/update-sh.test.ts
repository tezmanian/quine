import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
const SCRIPT = new URL("../../../deploy/update.sh", import.meta.url).pathname;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Fakes als exportierte Shell-Funktionen (keine Dateien: /tmp kann noexec sein); sie protokollieren Aufruf und QUINE_BUILD_SHA
const FAKES = `git() {
  if [ "$1" = "pull" ]; then echo "git pull" >> "$FAKE_LOG"; return 0; fi
  if [ "$1" = "-C" ] && [ "$3" = "rev-parse" ]; then
    if [ -n "\${FAKE_GIT_FAIL:-}" ]; then echo "fatal: not a git repository" >&2; return 128; fi
    echo "${SHA}"; return 0
  fi
  return 1
}
docker() { echo "docker $* sha=[\${QUINE_BUILD_SHA-}]" >> "$FAKE_LOG"; }
export -f git docker
`;

function run(opts: { gitFails?: boolean; envFile?: string; inheritedSha?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "update-sh-"));
  dirs.push(root);
  mkdirSync(join(root, "deploy"));
  copyFileSync(SCRIPT, join(root, "deploy", "update.sh"));
  const log = join(root, "calls.log");
  writeFileSync(join(root, "fakes.sh"), FAKES);
  if (opts.envFile !== undefined) writeFileSync(join(root, "deploy", ".env"), opts.envFile);
  const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "", FAKE_LOG: log, HOME: root };
  if (opts.gitFails) env["FAKE_GIT_FAIL"] = "1";
  if (opts.inheritedSha) env["QUINE_BUILD_SHA"] = opts.inheritedSha;
  const cmd = `source "${join(root, "fakes.sh")}"; exec bash "${join(root, "deploy", "update.sh")}"`;
  const r = spawnSync("bash", ["-c", cmd], { env, encoding: "utf8" });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {
    // keine Aufrufe
  }
  return { status: r.status, stderr: r.stderr, calls };
}

describe("deploy/update.sh", () => {
  it("übergibt QUINE_BUILD_SHA aus Git an docker compose build", () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain(`docker compose build sha=[${SHA}]`);
    expect(r.calls.some((c) => c.startsWith("docker compose up -d"))).toBe(true);
    expect(r.stderr).not.toContain("Warnung");
  });

  it("ohne ermittelbaren SHA: nur Warnung, Bau läuft weiter", () => {
    const r = run({ gitFails: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("QUINE_BUILD_SHA nicht ermittelbar");
    expect(r.calls).toContain("docker compose build sha=[]");
    expect(r.calls.some((c) => c.startsWith("docker compose up -d"))).toBe(true);
  });

  it("abweichender Wert in .env: Git gewinnt, Warnung", () => {
    const r = run({ envFile: `FOO=bar\nQUINE_BUILD_SHA=${OTHER}\n` });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain(`docker compose build sha=[${SHA}]`);
    expect(r.stderr).toContain("weicht vom Git-Stand ab");
    expect(r.stderr).not.toContain(OTHER);
  });

  it("gleicher Wert in .env: keine Warnung", () => {
    const r = run({ envFile: `QUINE_BUILD_SHA="${SHA}"\n` });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("Warnung");
  });

  it("Reihenfolge: pull, build, up, builder prune, image prune", () => {
    const r = run();
    const names = r.calls.map((c) => c.replace(/ sha=\[.*\]$/, ""));
    expect(names).toEqual([
      "git pull",
      "docker compose build",
      "docker compose up -d",
      "docker builder prune -f --filter until=48h",
      "docker image prune -f",
    ]);
  });
});
