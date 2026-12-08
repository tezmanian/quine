import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PushError, commitAndPush, type CommitAndPushInput } from "../src/push.js";
import { buildKnownSecrets } from "../src/secrets.js";
import { PATTERN_SAMPLES, VALUE, encodedSamples } from "./secret-samples.js";
import { basesOf, git, makeRemote, tempDir } from "./stack.js";

/**
 * Prüfung vor Commit und Push mit echtem Git (Entscheidung 0011): weitere Kodierungen, Muster (`secrets.patterns`) und Dateien,
 * die `.gitignore` erfasst. Direkt gegen `commitAndPush`, ohne Server.
 */

const TASK = "11111111-2222-3333-4444-555555555555";
const BRANCH = `quine/${TASK}`;
const AUTHOR = { name: "Quine", email: "quine@localhost" };

const write = (dir: string, rel: string, content: string): void => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), content);
};
const branches = (remote: string): string[] => git(remote, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean).sort();

/** Klon wie ihn die Sandbox anlegt; `seed` legt vorher Dateien im Remote (Branch main) ab. */
function setup(seed: Record<string, string> = {}): { remote: string; dir: string } {
  const remote = makeRemote();
  if (Object.keys(seed).length > 0) {
    const tmp = join(tempDir("quine-push-seed-"), "seed");
    git(tmpdir(), "clone", "--quiet", remote, tmp);
    for (const [file, content] of Object.entries(seed)) write(tmp, file, content);
    git(tmp, "add", "-A", "-f");
    git(tmp, "-c", "user.name=s", "-c", "user.email=s@b", "commit", "--quiet", "-m", "Seed");
    git(tmp, "push", "--quiet", "origin", "HEAD:main");
  }
  const dir = join(tempDir("quine-push-clone-"), "klon");
  git(tmpdir(), "clone", "--quiet", remote, dir);
  git(dir, "checkout", "--quiet", "-b", BRANCH);
  return { remote, dir };
}

function logCapture(): { lines: string[]; log: CommitAndPushInput["log"] } {
  const lines: string[] = [];
  const add = (m: string, d?: unknown): void => void lines.push(m + (d === undefined ? "" : JSON.stringify(d)));
  return { lines, log: { debug: add, info: add, warn: add, error: add } };
}

const run = (dir: string, remote: string, over: Partial<CommitAndPushInput> = {}) => {
  const { log } = logCapture();
  return commitAndPush({ dir, branch: BRANCH, remoteUrl: remote, auth: {}, secrets: [], ...basesOf(dir), title: "T", taskId: TASK, author: AUTHOR, log, ...over });
};
const fails = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PushError);
    return (error as Error).message;
  }
  throw new Error("kein Fehler");
};

describe("commitAndPush: weitere Kodierungen bekannter Werte", () => {
  for (const [name, text] of Object.entries(encodedSamples())) {
    it(`${name}: kein Commit, kein Push, Meldung mit Namen ohne Wert`, async () => {
      const secrets = await buildKnownSecrets({ secretNames: ["MEIN_SECRET"], source: () => VALUE });
      const { remote, dir } = setup();
      write(dir, "config.txt", text);
      const message = await fails(run(dir, remote, { secrets }));
      expect(message).toBe("Die Änderungen enthalten ein Secret (MEIN_SECRET); es wird nichts gepusht");
      expect(message).not.toContain(VALUE);
      expect(branches(remote)).toEqual(["refs/heads/main"]);
      expect(git(dir, "rev-list", "--count", "origin/HEAD..HEAD").trim()).toBe("0"); // nichts committet
    });
  }

  it("bekannte Werte blockieren auch bei secrets.patterns = off und warn", async () => {
    const secrets = await buildKnownSecrets({ secretNames: ["MEIN_SECRET"], source: () => VALUE });
    for (const patternMode of ["off", "warn"] as const) {
      const { remote, dir } = setup();
      write(dir, "config.txt", `x=${VALUE}\n`);
      await fails(run(dir, remote, { secrets, patternMode }));
      expect(branches(remote)).toEqual(["refs/heads/main"]);
    }
  });
});

describe("commitAndPush: Muster (secrets.patterns)", () => {
  for (const [name, sample] of Object.entries(PATTERN_SAMPLES)) {
    it(`${name}: block (Standard) stoppt, warn pusht mit Hinweis, off pusht ohne`, async () => {
      for (const mode of [undefined, "block"] as const) {
        const { remote, dir } = setup();
        write(dir, "k.txt", `key = ${sample}\n`);
        const message = await fails(run(dir, remote, mode === undefined ? {} : { patternMode: mode }));
        expect(message).toBe(`Die Änderungen enthalten ein Secret-Muster (${name}); es wird nichts gepusht`);
        expect(message).not.toContain(sample);
        expect(branches(remote)).toEqual(["refs/heads/main"]);
      }
      {
        const { remote, dir } = setup();
        write(dir, "k.txt", `key = ${sample}\n`);
        const { lines, log } = logCapture();
        const result = await run(dir, remote, { patternMode: "warn", log });
        expect(result.warnings?.join("\n")).toContain(name);
        expect(result.warnings?.join("\n")).not.toContain(sample);
        expect(lines.join("\n")).toContain(name);
        expect(lines.join("\n")).not.toContain(sample);
        expect(branches(remote)).toContain(`refs/heads/${BRANCH}`);
      }
      {
        const { remote, dir } = setup();
        write(dir, "k.txt", `key = ${sample}\n`);
        const result = await run(dir, remote, { patternMode: "off" });
        expect(result.warnings).toBeUndefined();
        expect(branches(remote)).toContain(`refs/heads/${BRANCH}`);
      }
    });
  }

  it("Muster in einer Binärdatei (im --binary-Diff komprimiert) wird über --text erkannt", async () => {
    const { remote, dir } = setup();
    writeFileSync(join(dir, "blob.bin"), Buffer.concat([Buffer.from([0, 1, 2, 255, 0]), Buffer.from(PATTERN_SAMPLES["GitHub-Token (ghp_)"] as string), Buffer.from([0, 9])]));
    expect(await fails(run(dir, remote))).toContain("GitHub-Token (ghp_)");
  });

  it("wiederverwendete Commits (reused) mit Muster: block stoppt, warn liefert reused mit Hinweis", async () => {
    const make = () => {
      const s = setup();
      write(s.dir, "k.txt", `key = ${PATTERN_SAMPLES["Anthropic-Schlüssel (sk-ant-)"]}\n`);
      git(s.dir, "add", "-A");
      git(s.dir, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "--quiet", "-m", "früherer Lauf");
      return s;
    };
    const blocked = make();
    expect(await fails(run(blocked.dir, blocked.remote))).toContain("Anthropic-Schlüssel (sk-ant-)");
    expect(branches(blocked.remote)).toEqual(["refs/heads/main"]);

    const warned = make();
    const result = await run(warned.dir, warned.remote, { patternMode: "warn", startSha: git(warned.dir, "rev-parse", "HEAD").trim() });
    expect(result.reused).toBe(true);
    expect(result.warnings?.join("\n")).toContain("Anthropic-Schlüssel (sk-ant-)");
  });

  it("ohne Treffer: alles wie bisher (kein warnings-Feld, Branch gepusht)", async () => {
    for (const patternMode of [undefined, "off", "warn", "block"] as const) {
      const { remote, dir } = setup();
      write(dir, "src/a.ts", "export const a = 1;\n// ghp_ und AKIA stehen hier nur als Wörter\n");
      const result = await run(dir, remote, patternMode === undefined ? {} : { patternMode });
      expect(Object.keys(result)).toEqual(["commit", "files"]);
      expect(branches(remote)).toContain(`refs/heads/${BRANCH}`);
    }
  });
});

describe("commitAndPush: Dateien, die .gitignore erfasst", () => {
  it(".env mit git add -f: block → kein Commit, kein Push; Meldung nennt den Pfad, nie den Inhalt", async () => {
    const { remote, dir } = setup({ ".gitignore": ".env\n" });
    write(dir, ".env", "DB_PASSWORD=geheim123456\n");
    write(dir, "src/a.ts", "a\n");
    git(dir, "add", "-f", ".env");
    const message = await fails(run(dir, remote));
    expect(message).toBe("Die Änderungen enthalten Dateien, die .gitignore ausschließt (.env); es wird nichts gepusht");
    expect(message).not.toContain("geheim123456");
    expect(branches(remote)).toEqual(["refs/heads/main"]);
    expect(git(dir, "rev-list", "--count", "origin/HEAD..HEAD").trim()).toBe("0");
  });

  it(".env mit git add -f: warn und off pushen mit Hinweis in warnings", async () => {
    for (const patternMode of ["warn", "off"] as const) {
      const { remote, dir } = setup({ ".gitignore": ".env\n" });
      write(dir, ".env", "DB_PASSWORD=geheim123456\n");
      git(dir, "add", "-f", ".env");
      const { lines, log } = logCapture();
      const result = await run(dir, remote, { patternMode, log });
      expect(result.warnings?.join("\n")).toContain(".env");
      expect(result.warnings?.join("\n")).not.toContain("geheim123456");
      expect(lines.join("\n")).not.toContain("geheim123456");
      expect(branches(remote)).toContain(`refs/heads/${BRANCH}`);
    }
  });

  it("eine .env ohne git add -f bleibt draußen (add -A beachtet .gitignore): kein Treffer", async () => {
    const { remote, dir } = setup({ ".gitignore": ".env\n" });
    write(dir, ".env", "A=1\n");
    write(dir, "src/a.ts", "a\n");
    const result = await run(dir, remote);
    expect(result.warnings).toBeUndefined();
    expect(git(remote, "ls-tree", "-r", "--name-only", BRANCH).split("\n").filter(Boolean)).toEqual([".gitignore", "README.md", "src/a.ts"]);
  });

  it("geänderte .gitignore gibt die Datei frei: erkannt über die .gitignore aus HEAD", async () => {
    const { remote, dir } = setup({ ".gitignore": ".env\n" });
    write(dir, ".gitignore", "# leer\n");
    write(dir, ".env", "A=1\n");
    const message = await fails(run(dir, remote));
    expect(message).toContain("Dateien, die .gitignore ausschließt (.env)");
    expect(branches(remote)).toEqual(["refs/heads/main"]);
  });

  it("neue .gitignore, die eine neu aufgenommene Datei erfasst (git add -f): erkannt über die Regeln der Arbeitskopie", async () => {
    const { remote, dir } = setup();
    write(dir, ".gitignore", "*.local\n");
    write(dir, "x.local", "A=1\n");
    git(dir, "add", "-f", "x.local");
    expect(await fails(run(dir, remote))).toContain("(x.local)");
  });

  it("schon versionierte Datei, die ignoriert wäre, blockiert nicht jeden Lauf (nur neu aufgenommene zählen)", async () => {
    const { remote, dir } = setup({ ".gitignore": "*.log\n", "alt.log": "alt\n" });
    write(dir, "alt.log", "geändert\n");
    write(dir, "src/a.ts", "a\n");
    const result = await run(dir, remote);
    expect(result.warnings).toBeUndefined();
    expect(branches(remote)).toContain(`refs/heads/${BRANCH}`);
  });

  it(".quine/ zählt nicht, auch wenn .gitignore es erfasst", async () => {
    const { remote, dir } = setup({ ".gitignore": ".quine/\n" });
    write(dir, ".quine/plan.json", "{}\n");
    write(dir, "src/a.ts", "a\n");
    const result = await run(dir, remote);
    expect(result.warnings).toBeUndefined();
  });

  it("wiederverwendeter Commit mit ignorierter Datei: block stoppt", async () => {
    const { remote, dir } = setup({ ".gitignore": ".env\n" });
    write(dir, ".env", "A=1\n");
    git(dir, "add", "-f", ".env");
    git(dir, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "--quiet", "-m", "früherer Lauf");
    expect(await fails(run(dir, remote))).toContain("(.env)");
    expect(branches(remote)).toEqual(["refs/heads/main"]);
  });

  it("lange Pfade und Steuerzeichen im Namen werden in der Meldung gekürzt und neutralisiert", async () => {
    const { remote, dir } = setup({ ".gitignore": "*.local\n" });
    const name = `${"d".repeat(150)}.local`;
    write(dir, name, "A=1\n");
    git(dir, "add", "-f", name);
    const message = await fails(run(dir, remote));
    expect(message).toContain("…");
    expect(message).not.toContain(name);
  });

  it("Git-Fehler bei der Prüfung: fail closed", async () => {
    const { remote, dir } = setup({ ".gitignore": ".env\n" });
    write(dir, "src/a.ts", "a\n");
    const real = (await import("../src/push.js")).runGit;
    const git2: typeof real = (args, options) => (args.includes("ls-files") ? Promise.resolve({ code: 128, stdout: "", stderr: "kaputt" }) : real(args, options));
    expect(await fails(run(dir, remote, { git: git2 }))).toContain("nicht prüfbar");
    expect(branches(remote)).toEqual(["refs/heads/main"]);
  });
});

