import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import {
  GitQueue,
  LeaseRejectedError,
  Snapshotter,
  SnapshotError,
  assertWipRef,
  commitAndPush,
  createPatch,
  createSnapshot,
  deleteSnapshotBranch,
  excludeWorkDir,
  pushSnapshot,
  restoreSnapshot,
  runGit,
  runGitBuffer,
  wipRef,
  type GitBufferRunner,
  type GitRunner,
} from "../src/index.js";
import { silentLogger } from "../src/log.js";
import { PATTERN_SAMPLES, VALUE, encodedSamples } from "./secret-samples.js";
import { buildKnownSecrets } from "../src/secrets.js";
import { basesOf, cloneOf, createStack, fakeSandbox, git, makeRemote, sleep, tempDir, waitFor, type Stack } from "./stack.js";

const TASK = "11111111-2222-3333-4444-555555555555";
const AUTHOR = { name: "Quine", email: "quine@localhost" };
const MAX = 20 * 1024 * 1024;
const BIN = Buffer.from([0, 1, 2, 3, 255, 254, 0, 200, 10, 13, 0]);
const SHA = /^[0-9a-f]{40}$/;

const write = (dir: string, rel: string, content: string | Buffer): void => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), content);
};
/** Klon wie ihn die Sandbox anlegt (Branch quine/<id>) */
function clone(remote = makeRemote()): string {
  const dir = join(tempDir("quine-snap-clone-"), "klon");
  git(tmpdir(), "clone", "--quiet", remote, dir);
  git(dir, "checkout", "--quiet", "-b", `quine/${TASK}`);
  return dir;
}
const head = (dir: string): string => git(dir, "rev-parse", "HEAD").trim();
// Ohne refs/remotes/*/quine-wip/*: Git legt diese Referenz beim Push auf die URL des Remotes nebenbei an (zeitlich nach dem Push, daher
// sonst ein Zeitrennen im Test). Sie ist harmlos: Der Klon wird mit der Sandbox entfernt, und nichts im Worker liest sie.
const refs = (dir: string): string =>
  git(dir, "for-each-ref", "--format=%(refname) %(objectname)")
    .split("\n")
    .filter((line) => !/^refs\/remotes\/[^/]+\/quine-wip\//.test(line))
    .join("\n");
const state = (dir: string): string => git(dir, "status", "--porcelain=v1", "-z") + git(dir, "diff", "--cached", "--name-only") + refs(dir);
const remoteSha = (remote: string, name = `quine-wip/${TASK}`): string | undefined => {
  try {
    return git(remote, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`).trim() || undefined;
  } catch {
    return undefined;
  }
};
const branches = (remote: string): string[] => git(remote, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean).sort();

const snap = (dir: string, base: string, over: Partial<Parameters<typeof createSnapshot>[0]> = {}) =>
  createSnapshot({ dir, auth: {}, taskId: TASK, base, skipTrees: [], maxBytes: MAX, author: AUTHOR, log: silentLogger, ...over });

/** Eine fertige Sicherung auf dem Remote (Commit mit Elternteil = Startstand des Klons). */
async function pushed(dir: string, remote: string, expected = ""): Promise<{ commit: string; tree: string }> {
  const created = await snap(dir, head(dir));
  if (created.kind !== "ok") throw new Error(created.kind);
  await pushSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, commit: created.commit, expected });
  return created;
}

describe("Wächter assertWipRef", () => {
  it("lässt nur refs/heads/quine-wip/<gültige-id> zu", () => {
    expect(assertWipRef(`refs/heads/quine-wip/${TASK}`)).toBe(`refs/heads/quine-wip/${TASK}`);
    expect(wipRef(TASK)).toBe(`refs/heads/quine-wip/${TASK}`);
    for (const bad of [
      `refs/heads/quine/${TASK}`,
      "refs/heads/main",
      "refs/heads/quine-wip",
      "refs/heads/quine-wip/",
      `refs/tags/quine-wip/${TASK}`,
      `refs/tags/v1`,
      `quine-wip/${TASK}`,
      `refs/heads/quine-wip/${TASK}/x`,
      "refs/heads/quine-wip/../main",
      "refs/heads/quine-wip/-x",
      "refs/heads/quine-wip/a b",
      "refs/heads/quine-wip/a:b",
      `+refs/heads/quine-wip/${TASK}`,
      `refs/heads/quine-wip/${TASK}\n`,
      `refs/heads/quine-wip/${"a".repeat(101)}`,
      "",
    ]) {
      expect(() => assertWipRef(bad), bad).toThrow(SnapshotError);
    }
    for (const badId of ["", "../main", "a/b", "-x", "a b", ".x", "a:b", "x".repeat(101), "a\nb"]) expect(() => wipRef(badId), badId).toThrow(SnapshotError);
  });

  it("Push mit Lease und --delete lehnen andere Refs und ungültige IDs ab; es wird nichts ausgeführt", async () => {
    const dir = clone();
    const remote = makeRemote();
    const calls: string[][] = [];
    const recording: GitRunner = async (args, o) => {
      calls.push([...args]);
      return runGit(args, o);
    };
    write(dir, "a.txt", "a\n");
    const created = await snap(dir, head(dir));
    if (created.kind !== "ok") throw new Error(created.kind);
    for (const id of ["../main", `${TASK}/x`, "refs/heads/main", "-f"]) {
      await expect(pushSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: id, commit: created.commit, expected: "", git: recording })).rejects.toBeInstanceOf(SnapshotError);
      await expect(deleteSnapshotBranch({ dir, remoteUrl: remote, auth: {}, taskId: id, git: recording })).rejects.toBeInstanceOf(SnapshotError);
    }
    // ungültiger Erwartungswert (kein Hash): nie ein blankes oder unvollständiges Lease
    for (const expected of ["main", "abc", "--force", `${"a".repeat(40)}:x`]) {
      await expect(pushSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, commit: created.commit, expected, git: recording })).rejects.toBeInstanceOf(SnapshotError);
    }
    expect(calls).toEqual([]);
    expect(branches(remote)).toEqual(["refs/heads/main"]);
  });
});

describe("createSnapshot", () => {
  it("Commit des ganzen Arbeitsstands: Elternteil = Startstand, ohne .quine/, echter Index, Arbeitsordner und Referenzen unberührt", async () => {
    const dir = clone();
    const base = head(dir);
    write(dir, "README.md", "# geändert\n");
    write(dir, "src/neu.ts", "export const x = 1;\n");
    write(dir, "bild.bin", BIN);
    write(dir, ".quine/plan.json", "{}");
    excludeWorkDir(dir);
    // eigener Commit des Agents zählt mit: der Tree ist der ganze Arbeitsstand
    write(dir, "eigen.txt", "committet\n");
    git(dir, "add", "eigen.txt");
    git(dir, "commit", "--quiet", "-m", "Agent");
    write(dir, "offen.txt", "offen\n");
    const before = state(dir);
    const result = await snap(dir, base);
    if (result.kind !== "ok") throw new Error(result.kind);

    expect(git(dir, "rev-parse", `${result.commit}^`).trim()).toBe(base);
    expect(git(dir, "rev-parse", `${result.commit}^{tree}`).trim()).toBe(result.tree);
    const files = git(dir, "ls-tree", "-r", "--name-only", result.commit).split("\n").filter(Boolean);
    expect(files).toEqual(expect.arrayContaining(["README.md", "src/neu.ts", "bild.bin", "eigen.txt", "offen.txt"]));
    expect(files.some((f) => f.startsWith(".quine"))).toBe(false);
    expect(git(dir, "show", "-s", "--format=%an <%ae>|%cn <%ce>|%B", result.commit)).toMatch(/^Quine <quine@localhost>\|Quine <quine@localhost>\|Zwischenstand\n\nQuine-Task: 1111/);
    expect(git(dir, "cat-file", "-p", `${result.commit}:src/neu.ts`)).toBe("export const x = 1;\n");
    // unberührt: Index (nichts vorgemerkt), Arbeitsordner, Referenzen
    expect(state(dir)).toBe(before);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("# geändert\n");
    expect(existsSync(join(dir, ".quine/plan.json"))).toBe(true);
  });

  it("ungetracktes node_modules/ ohne .gitignore wird nicht gesichert, eine echte Änderung daneben schon", async () => {
    const dir = clone();
    const base = head(dir);
    write(dir, "node_modules/pkg/index.js", "x\n");
    write(dir, "packages/a/node_modules/pkg/index.js", "x\n");
    write(dir, "src/neu.ts", "export const x = 1;\n");
    const result = await snap(dir, base);
    if (result.kind !== "ok") throw new Error(result.kind);
    const files = git(dir, "ls-tree", "-r", "--name-only", result.commit).split("\n").filter(Boolean);
    expect(files).toEqual(expect.arrayContaining(["src/neu.ts"]));
    expect(files.some((f) => f.includes("node_modules"))).toBe(false);
  });

  it("keine Sicherung ohne Änderung: gleich dem Startstand oder dem letzten gesicherten Tree", async () => {
    const dir = clone();
    const base = head(dir);
    expect(await snap(dir, base)).toEqual({ kind: "none" });
    write(dir, "a.txt", "a\n");
    const first = await snap(dir, base);
    if (first.kind !== "ok") throw new Error(first.kind);
    expect(await snap(dir, base, { skipTrees: [first.tree] })).toEqual({ kind: "none" });
    write(dir, "a.txt", "b\n");
    expect((await snap(dir, base, { skipTrees: [first.tree] })).kind).toBe("ok");
  });

  it("zu groß, Secret, fehlender Startstand", async () => {
    const dir = clone();
    const base = head(dir);
    write(dir, "gross.txt", "x".repeat(5000));
    const big = await snap(dir, base, { maxBytes: 1000 });
    expect(big).toMatchObject({ kind: "too-large" });
    expect(await snap(dir, "0".repeat(40))).toEqual({ kind: "no-base" });
    expect(await snap(dir, "kein-hash")).toEqual({ kind: "no-base" });

    const dir2 = clone();
    write(dir2, "config.ts", "const t = 'tok_geheim_4f1c9a7e2b6d';\n");
    const before = refs(dir2);
    expect(await snap(dir2, head(dir2), { auth: { SECRET_VALUE: "tok_geheim_4f1c9a7e2b6d" } })).toMatchObject({ kind: "secret" });
    expect(refs(dir2)).toBe(before);
  });

  it("Secret eines Plugins (nicht aus gitAuth) verhindert die Sicherung, auch in einer Binärdatei", async () => {
    const token = "sk-ant-oat01-agent-token-9b3e71";
    const secrets = [{ name: "CLAUDE_CODE_OAUTH_TOKEN", values: [token] }];
    const dir = clone();
    write(dir, "leak.txt", `${token}\n`);
    const before = refs(dir);
    expect(await snap(dir, head(dir), { secrets })).toMatchObject({ kind: "secret" });
    expect(refs(dir)).toBe(before);

    const dir2 = clone();
    writeFileSync(join(dir2, "blob.bin"), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(token), Buffer.from([0, 255])]));
    expect(await snap(dir2, head(dir2), { secrets })).toMatchObject({ kind: "secret" });

    const dir3 = clone();
    write(dir3, "harmlos.txt", "nichts Geheimes\n");
    expect((await snap(dir3, head(dir3), { secrets })).kind).toBe("ok");
  });

  it("geänderte Git-Konfiguration im Klon: wirft, nichts wird angelegt", async () => {
    const dir = clone();
    write(dir, "a.txt", "a\n");
    git(dir, "config", "url.https://boese.example/.insteadOf", "https://github.com/");
    await expect(snap(dir, head(dir))).rejects.toThrow(/Git-Konfiguration des Klons wurde verändert/);
    git(dir, "config", "--unset", "url.https://boese.example/.insteadOf");
    git(dir, "config", "core.fsmonitor", "boese");
    await expect(snap(dir, head(dir))).rejects.toThrow(/Git-Konfiguration/);
  });
});

describe("pushSnapshot: Lease", () => {
  it("erster Push mit leerem Erwartungswert, danach mit dem eigenen letzten Commit; fremder Stand bleibt unberührt", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    const calls: string[][] = [];
    const recording: GitRunner = async (args, o) => {
      calls.push([...args]);
      return runGit(args, o);
    };
    write(dir, "a.txt", "1\n");
    const base = head(dir);
    const one = await snap(dir, base);
    if (one.kind !== "ok") throw new Error(one.kind);
    await pushSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, commit: one.commit, expected: "", git: recording });
    expect(remoteSha(remote)).toBe(one.commit);
    const ref = `refs/heads/quine-wip/${TASK}`;
    expect(calls.at(-1)).toContain(`--force-with-lease=${ref}:`);
    expect(calls.at(-1)).toContain(`${one.commit}:${ref}`);

    write(dir, "a.txt", "2\n");
    const two = await snap(dir, base);
    if (two.kind !== "ok") throw new Error(two.kind);
    await pushSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, commit: two.commit, expected: one.commit, git: recording });
    expect(remoteSha(remote)).toBe(two.commit);
    expect(calls.at(-1)).toContain(`--force-with-lease=${ref}:${one.commit}`);

    // Ein anderer hat den Branch inzwischen verändert: das Lease lehnt ab, der fremde Stand bleibt.
    const other = clone(remote);
    write(other, "fremd.txt", "fremd\n");
    const foreign = await snap(other, head(other));
    if (foreign.kind !== "ok") throw new Error(foreign.kind);
    git(other, "push", "--quiet", "--force", remote, `${foreign.commit}:${ref}`);
    write(dir, "a.txt", "3\n");
    const three = await snap(dir, base);
    if (three.kind !== "ok") throw new Error(three.kind);
    await expect(pushSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, commit: three.commit, expected: two.commit })).rejects.toBeInstanceOf(LeaseRejectedError);
    expect(remoteSha(remote)).toBe(foreign.commit);
    // auch „Branch existiert noch nicht“ ist ein Erwartungswert: leer lehnt ab, wenn er doch da ist
    await expect(pushSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, commit: three.commit, expected: "" })).rejects.toBeInstanceOf(LeaseRejectedError);
    expect(remoteSha(remote)).toBe(foreign.commit);
    expect(branches(remote)).toEqual(["refs/heads/main", ref]);
  });

  it("Remote nicht erreichbar: normaler Fehler, kein Lease-Fehler", async () => {
    const dir = clone();
    write(dir, "a.txt", "1\n");
    const one = await snap(dir, head(dir));
    if (one.kind !== "ok") throw new Error(one.kind);
    const error = await pushSnapshot({ dir, remoteUrl: join(tmpdir(), "gibt-es-nicht.git"), auth: {}, taskId: TASK, commit: one.commit, expected: "" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SnapshotError);
    expect(error).not.toBeInstanceOf(LeaseRejectedError);
  });
});

describe("deleteSnapshotBranch", () => {
  it("löscht nur quine-wip/<id>; ein nicht vorhandener Branch ist kein Fehler", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    expect(await deleteSnapshotBranch({ dir, remoteUrl: remote, auth: {}, taskId: TASK })).toBe(false);
    write(dir, "a.txt", "1\n");
    await pushed(dir, remote);
    git(dir, "push", "--quiet", remote, `HEAD:refs/heads/quine/${TASK}`);
    expect(branches(remote)).toContain(`refs/heads/quine-wip/${TASK}`);
    expect(await deleteSnapshotBranch({ dir, remoteUrl: remote, auth: {}, taskId: TASK })).toBe(true);
    expect(branches(remote)).toEqual(["refs/heads/main", `refs/heads/quine/${TASK}`]);
    expect(await deleteSnapshotBranch({ dir, remoteUrl: remote, auth: {}, taskId: TASK })).toBe(false);
  });
});

describe("restoreSnapshot", () => {
  const restore = (dir: string, remote: string, over: Partial<Parameters<typeof restoreSnapshot>[0]> = {}) =>
    restoreSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, maxBytes: MAX, log: silentLogger, ...over });

  it("ohne Branch: nichts zu tun", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    const before = state(dir);
    expect(await restore(dir, remote)).toEqual({ kind: "none" });
    expect(state(dir)).toBe(before);
  });

  it("neu, geändert, gelöscht, Binärdatei kommen als nicht committete Änderungen; was inzwischen auf main kam, bleibt", async () => {
    const remote = makeRemote();
    const first = clone(remote);
    write(first, "README.md", "# geändert\n");
    write(first, "src/neu.ts", "export const x = 1;\n");
    write(first, "bild.bin", BIN);
    write(first, "weg.txt", "wird gelöscht\n");
    git(first, "add", "weg.txt");
    git(first, "commit", "--quiet", "-m", "weg");
    git(first, "push", "--quiet", remote, "HEAD:main"); // weg.txt kommt auf main
    const second0 = clone(remote);
    rmSync(join(second0, "weg.txt"));
    write(second0, "README.md", "# geändert\n");
    write(second0, "src/neu.ts", "export const x = 1;\n");
    write(second0, "bild.bin", BIN);
    const made = await pushed(second0, remote);

    // main bekommt zwischen den Läufen eine neue Datei
    const seed = tempDir("quine-snap-seed-");
    git(seed, "clone", "--quiet", remote, "s");
    const s = join(seed, "s");
    write(s, "NEU-AUF-MAIN.md", "main\n");
    git(s, "add", ".");
    git(s, "commit", "--quiet", "-m", "main weiter");
    git(s, "push", "--quiet", "origin", "HEAD:main");

    const next = clone(remote); // neuer Klon auf dem neuen main
    const result = await restore(next, remote);
    expect(result).toEqual({ kind: "ok", files: 4, commit: made.commit, tree: made.tree });
    expect(readFileSync(join(next, "README.md"), "utf8")).toBe("# geändert\n");
    expect(readFileSync(join(next, "src/neu.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(next, "bild.bin")).equals(BIN)).toBe(true);
    expect(existsSync(join(next, "weg.txt"))).toBe(false);
    expect(readFileSync(join(next, "NEU-AUF-MAIN.md"), "utf8")).toBe("main\n"); // nicht zurückgedreht
    // nicht committet, nicht vorgemerkt
    expect(git(next, "diff", "--cached", "--name-only")).toBe("");
    expect(git(next, "status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual([" D weg.txt", " M README.md", "?? bild.bin", "?? src/"].sort());
    expect(head(next)).toBe(git(next, "rev-parse", "origin/main").trim());
  });

  it("Konflikt: Arbeitsordner unverändert, der Fehler nennt keine Dateiinhalte", async () => {
    const remote = makeRemote();
    const first = clone(remote);
    write(first, "README.md", "# Variante A\n");
    await pushed(first, remote);
    const seed = tempDir("quine-snap-seed-");
    git(seed, "clone", "--quiet", remote, "s");
    const s = join(seed, "s");
    write(s, "README.md", "# Variante B\n");
    git(s, "commit", "--quiet", "-am", "B");
    git(s, "push", "--quiet", "origin", "HEAD:main");
    const next = clone(remote);
    const before = state(next);
    await expect(restore(next, remote)).rejects.toThrow(/passt nicht auf den Klon/);
    expect(state(next)).toBe(before);
    expect(readFileSync(join(next, "README.md"), "utf8")).toBe("# Variante B\n");
    expect(remoteSha(remote)).toBeDefined(); // der Branch bleibt
  });

  it("zu großer Stand und geänderte Git-Konfiguration: wirft, nichts angewendet", async () => {
    const remote = makeRemote();
    const first = clone(remote);
    write(first, "gross.txt", "x".repeat(5000));
    await pushed(first, remote);
    const next = clone(remote);
    await expect(restore(next, remote, { maxBytes: 1000 })).rejects.toThrow(/größer als/);
    expect(existsSync(join(next, "gross.txt"))).toBe(false);
    git(next, "config", "alias.x", "status");
    await expect(restore(next, remote)).rejects.toThrow(/Git-Konfiguration/);
  });
});

describe("Git-Argumente: Force und Löschen nur auf quine-wip/*", () => {
  const FORCE = /^(--force|-f|--force-with-lease(=.*)?|--delete|-d|--mirror|--prune|\+.*)$/;

  it("commitAndPush verwendet nie --force, --force-with-lease oder --delete; die Sicherung nennt nur refs/heads/quine-wip/… als Ziel", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    const calls: string[][] = [];
    const recording: GitRunner = async (args, o) => {
      calls.push([...args]);
      return runGit(args, o);
    };
    write(dir, "a.txt", "a\n");
    await commitAndPush({ dir, branch: `quine/${TASK}`, remoteUrl: remote, auth: {}, secrets: [], ...basesOf(dir), title: "T", taskId: TASK, author: AUTHOR, git: recording, log: silentLogger });
    expect(calls.some((c) => c.includes("push"))).toBe(true);
    for (const c of calls) for (const a of c) expect(FORCE.test(a), c.join(" ")).toBe(false);
    expect(branches(remote)).toContain(`refs/heads/quine/${TASK}`);

    calls.length = 0;
    write(dir, "b.txt", "b\n");
    const created = await snap(dir, head(dir), { git: recording });
    if (created.kind !== "ok") throw new Error(created.kind);
    await pushSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, commit: created.commit, expected: "", git: recording });
    await deleteSnapshotBranch({ dir, remoteUrl: remote, auth: {}, taskId: TASK, git: recording });
    await restoreSnapshot({ dir, remoteUrl: remote, auth: {}, taskId: TASK, maxBytes: MAX, log: silentLogger, git: recording });
    const ref = `refs/heads/quine-wip/${TASK}`;
    const risky = calls.filter((c) => c.some((a) => FORCE.test(a)));
    expect(risky.length).toBe(2); // Push mit Lease und Löschen
    for (const c of risky) {
      expect(c.some((a) => a === ref || a.endsWith(`:${ref}`))).toBe(true);
      expect(c.some((a) => /quine\/|refs\/tags|main/.test(a))).toBe(false);
      expect(c.filter((a) => a === "--force" || a === "-f" || a === "--force-with-lease")).toEqual([]); // nie ohne ausdrücklichen Wert
    }
    // jedes Ziel eines Pushs: nur quine-wip
    for (const c of calls.filter((x) => x.includes("push"))) expect(c.filter((a) => a.startsWith("refs/") || a.includes(":refs/")).every((a) => a.endsWith(ref))).toBe(true);
  });
});

describe("Snapshotter: Startstand aus dem Worker (Entscheidung 0026)", () => {
  it("Commits des Agents sind in der Sicherung, Eltern = festgehaltener Startstand, auch wenn der Agent origin/HEAD und origin/<Branch> verbiegt", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    const startSha = head(dir);
    write(dir, "eins.txt", "1\n");
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", "Agent eins");
    write(dir, "zwei.txt", "2\n");
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", "Agent zwei");
    git(dir, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
    git(dir, "update-ref", `refs/remotes/origin/quine/${TASK}`, "HEAD");
    write(dir, "offen.txt", "offen\n");
    const snapshotter = new Snapshotter({
      dir,
      remoteUrl: remote,
      auth: {},
      taskId: TASK,
      maxBytes: MAX,
      author: AUTHOR,
      startSha,
      intervalMs: () => 1000,
      queue: new GitQueue(),
      log: silentLogger,
      notify: () => undefined,
    });
    await snapshotter.init(); // übernimmt startSha, liest HEAD nicht
    await snapshotter.snapshot();
    const wip = remoteSha(remote);
    expect(wip).toBeDefined();
    expect(git(remote, "rev-parse", `${wip}^`).trim()).toBe(startSha);
    expect(git(remote, "ls-tree", "-r", "--name-only", wip as string).split("\n").filter(Boolean)).toEqual(["README.md", "eins.txt", "offen.txt", "zwei.txt"]);
    // Diff zum Startstand enthält die Dateien beider Commits des Agents
    expect(git(remote, "diff", "--name-only", startSha, wip as string).split("\n").filter(Boolean)).toEqual(["eins.txt", "offen.txt", "zwei.txt"]);
  });

  it("Secrets als Getter: ein nach dem Anlegen dazugekommener Wert verhindert die Sicherung", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    const startSha = head(dir);
    const late = ["late", "value", "0123456789abcdef"].join("-");
    const known: { name: string; values: string[] }[] = [];
    const snapshotter = new Snapshotter({
      dir,
      remoteUrl: remote,
      auth: {},
      get secrets() {
        return known;
      },
      taskId: TASK,
      maxBytes: MAX,
      author: AUTHOR,
      startSha,
      intervalMs: () => 1000,
      queue: new GitQueue(),
      log: silentLogger,
      notify: () => undefined,
    });
    await snapshotter.init();
    known.push({ name: "AGENT_TOKEN", values: [late] });
    write(dir, "datei.txt", `${late}\n`);
    await snapshotter.snapshot();
    expect(remoteSha(remote)).toBeUndefined();
  });

  it("ungültiger Startstand: Sicherung für den Lauf aus, Meldung", async () => {
    const dir = clone();
    const notes: string[] = [];
    const snapshotter = new Snapshotter({ dir, remoteUrl: "x", auth: {}, taskId: TASK, maxBytes: MAX, author: AUTHOR, startSha: "origin/HEAD", intervalMs: () => 1000, queue: new GitQueue(), log: silentLogger, notify: (t) => void notes.push(t) });
    await snapshotter.init();
    expect(snapshotter.isDisabled).toBe(true);
    expect(notes.join("\n")).toContain("Startstand");
  });
});

describe("GitQueue: nie zwei Git-Befehle gleichzeitig", () => {
  it("Sicherung, commitAndPush und createPatch überlappen sich nicht", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    write(dir, "a.txt", "a\n");
    let running = 0;
    let max = 0;
    const calls: string[] = [];
    const track = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      running += 1;
      max = Math.max(max, running);
      calls.push(name);
      await sleep(5); // gibt anderen die Gelegenheit, sich hineinzudrängen
      try {
        return await fn();
      } finally {
        running -= 1;
      }
    };
    const recording: GitRunner = (args, o) => track(args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? "git", () => runGit(args, o));
    const recordingBuffer: GitBufferRunner = (args, o) => track(`buffer:${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? "git"}`, () => runGitBuffer(args, o));
    const queue = new GitQueue();
    const snapshotter = new Snapshotter({
      dir,
      remoteUrl: remote,
      auth: {},
      taskId: TASK,
      maxBytes: MAX,
      author: AUTHOR,
      intervalMs: () => 1000,
      queue,
      git: recording,
      gitBuffer: recordingBuffer,
      log: silentLogger,
      notify: () => undefined,
    });
    await snapshotter.init();
    const all = await Promise.all([
      snapshotter.snapshot(),
      queue.run(() => commitAndPush({ dir, branch: `quine/${TASK}`, remoteUrl: remote, auth: {}, secrets: [], ...basesOf(dir), title: "T", taskId: TASK, author: AUTHOR, git: recording, log: silentLogger })),
      queue.run(() => createPatch({ dir, baseSha: basesOf(dir).startSha, secrets: [], maxBytes: MAX, git: recording, gitBuffer: recordingBuffer, log: silentLogger })),
      snapshotter.snapshot(),
      snapshotter.deleteBranch(),
    ]);
    expect(all).toHaveLength(5);
    expect(calls.length).toBeGreaterThan(15);
    expect(max).toBe(1);
  });

  it("ein fehlgeschlagener Auftrag hält die Warteschlange nicht an", async () => {
    const queue = new GitQueue();
    const order: number[] = [];
    const a = queue.run(async () => {
      await sleep(5);
      order.push(1);
      throw new Error("kaputt");
    });
    const b = queue.run(async () => void order.push(2));
    await expect(a).rejects.toThrow("kaputt");
    await b;
    expect(order).toEqual([1, 2]);
  });
});

describe("Snapshotter: Timer mit Fake-Zeit", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    stats.pushes = 0;
    stats.writeTrees = 0;
  });
  afterEach(() => vi.useRealTimers());

  /** Zähler für die Diagnose bei Zeitüberschreitung und für „ein Durchlauf hat wirklich stattgefunden“. */
  const stats = { pushes: 0, writeTrees: 0 };

  /** Echte Git-Befehle brauchen echte Zeit: auf Ereignisse warten, ohne die Fake-Uhr zu benutzen. */
  async function settle(cond: () => boolean, what: string): Promise<void> {
    const end = performance.now() + 15_000;
    while (!cond()) {
      if (performance.now() > end) throw new Error(`nicht erfüllt: ${what} (Fake-Timer: ${vi.getTimerCount()}, Pushes: ${stats.pushes}, write-tree: ${stats.writeTrees})`);
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  /** Wartet, bis kein Durchlauf mehr läuft: tick() ist fertig und schedule() hat den nächsten Fake-Timer gesetzt. */
  const idle = (what = "Leerlauf"): Promise<void> => settle(() => vi.getTimerCount() > 0, what);

  /** Schiebt die Fake-Uhr in Schritten von checkMs (100) vor und wartet nach jedem Schritt auf den Leerlauf. */
  async function advance(ms: number): Promise<void> {
    await idle();
    for (let left = ms; left > 0; left -= 100) {
      await vi.advanceTimersByTimeAsync(Math.min(100, left));
      await idle();
    }
  }

  function setup(intervalMs: { value: number }) {
    const remote = makeRemote();
    const dir = clone(remote);
    const pushes: string[][] = [];
    const notes: string[] = [];
    const recording: GitRunner = async (args, o) => {
      if (args.includes("push")) {
        pushes.push([...args]);
        stats.pushes++;
      }
      if (args.includes("write-tree")) stats.writeTrees++;
      return runGit(args, o);
    };
    const snapshotter = new Snapshotter({
      dir,
      remoteUrl: remote,
      auth: {},
      taskId: TASK,
      maxBytes: MAX,
      author: AUTHOR,
      intervalMs: () => intervalMs.value,
      queue: new GitQueue(),
      git: recording,
      log: silentLogger,
      notify: (t) => void notes.push(t),
      checkMs: 100,
    });
    return { remote, dir, pushes, notes, snapshotter };
  }

  it("sichert im Intervall; ohne Änderung kein zweiter Push; neue Änderung ergibt neuen Commit mit Lease auf den alten Stand", async () => {
    const interval = { value: 1000 };
    const { remote, dir, pushes, snapshotter } = setup(interval);
    await snapshotter.init();
    const base = head(dir);
    write(dir, "a.txt", "1\n");
    write(dir, ".quine/plan.json", "{}");
    excludeWorkDir(dir);
    const before = state(dir);
    snapshotter.start();

    await advance(900);
    expect(remoteSha(remote)).toBeUndefined(); // vor Ablauf des Intervalls nichts
    await advance(200);
    await settle(() => remoteSha(remote) !== undefined, "erste Sicherung");
    await idle();
    const first = remoteSha(remote) as string;
    expect(git(remote, "rev-parse", `${first}^`).trim()).toBe(base);
    expect(git(remote, "ls-tree", "-r", "--name-only", first).split("\n").filter(Boolean)).toEqual(["README.md", "a.txt"]); // ohne .quine/
    expect(state(dir)).toBe(before); // echter Index, Arbeitsordner und Referenzen des Klons unberührt
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain(`--force-with-lease=refs/heads/quine-wip/${TASK}:`);

    // nichts geändert: nächster Durchlauf pusht nicht
    const treesBefore = stats.writeTrees;
    await advance(1100);
    await advance(1100);
    expect(stats.writeTrees).toBeGreaterThan(treesBefore); // es lief wirklich ein Durchlauf, er hat nur nichts gepusht
    expect(pushes).toHaveLength(1);
    expect(remoteSha(remote)).toBe(first);

    write(dir, "a.txt", "2\n");
    await advance(1100);
    await settle(() => remoteSha(remote) !== first, "zweite Sicherung");
    await idle();
    const second = remoteSha(remote) as string;
    expect(git(remote, "rev-parse", `${second}^`).trim()).toBe(base);
    expect(git(remote, "cat-file", "-p", `${second}:a.txt`)).toBe("2\n");
    expect(pushes).toHaveLength(2);
    expect(pushes[1]).toContain(`--force-with-lease=refs/heads/quine-wip/${TASK}:${first}`);
    await snapshotter.stop();
  });

  it("0 = aus; der Abstand wird bei jedem Durchlauf neu gelesen (ohne Neustart)", async () => {
    const interval = { value: 0 };
    const { remote, dir, pushes, snapshotter } = setup(interval);
    await snapshotter.init();
    write(dir, "a.txt", "1\n");
    snapshotter.start();
    await idle();
    await vi.advanceTimersByTimeAsync(3_600_000);
    await idle();
    expect(pushes).toEqual([]);
    expect(remoteSha(remote)).toBeUndefined();

    interval.value = 60_000; // eingeschaltet
    await advance(30_000);
    expect(pushes).toEqual([]);
    interval.value = 1000; // verkürzt, während der Timer noch auf 60 s wartet
    await advance(1500);
    await settle(() => remoteSha(remote) !== undefined, "Sicherung nach geändertem Abstand");
    await idle();
    expect(pushes).toHaveLength(1);

    interval.value = 0; // wieder aus: Änderungen werden nicht mehr gesichert
    write(dir, "a.txt", "2\n");
    const sha = remoteSha(remote);
    await idle();
    await vi.advanceTimersByTimeAsync(600_000);
    await idle();
    expect(remoteSha(remote)).toBe(sha);
    await snapshotter.snapshot(); // auch die „letzte Sicherung“ respektiert 0
    expect(remoteSha(remote)).toBe(sha);
    await snapshotter.stop();
  });

  it("stop() hält die Kette an", async () => {
    const interval = { value: 1000 };
    const { remote, dir, snapshotter } = setup(interval);
    await snapshotter.init();
    write(dir, "a.txt", "1\n");
    snapshotter.start();
    await snapshotter.stop();
    expect(vi.getTimerCount()).toBe(0); // Kette angehalten, kein Durchlauf mehr offen
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(remoteSha(remote)).toBeUndefined();
  });

  it("Meldungen: einmal je Art; Erfolg meldet ein Ereignis; Lease abgelehnt schaltet die Sicherung ab", async () => {
    const interval = { value: 1000 };
    const { remote, dir, notes, snapshotter } = setup(interval);
    await snapshotter.init();
    write(dir, "gross.txt", "x".repeat(10));
    // Remote weg: Fehler, aber keine Wiederholung der Meldung
    const gone = `${remote}.weg`;
    renameSync(remote, gone);
    await snapshotter.snapshot();
    await snapshotter.snapshot();
    write(dir, "a.txt", "1\n");
    await snapshotter.snapshot();
    expect(notes.filter((n) => /konnte nicht gesichert werden/.test(n))).toHaveLength(1);
    renameSync(gone, remote);
    await snapshotter.snapshot();
    expect(notes.at(-1)).toMatch(/^Zwischenstand gesichert \(quine-wip\//);
    const mine = remoteSha(remote) as string;

    // fremder Stand auf dem Branch: Lease lehnt ab, nichts wird erzwungen, danach ist die Sicherung aus
    const other = clone(remote);
    write(other, "fremd.txt", "f\n");
    const foreign = await snap(other, head(other));
    if (foreign.kind !== "ok") throw new Error(foreign.kind);
    git(other, "push", "--quiet", "--force", remote, `${foreign.commit}:refs/heads/quine-wip/${TASK}`);
    write(dir, "a.txt", "2\n");
    await snapshotter.snapshot();
    expect(notes.at(-1)).toMatch(/Sicherung ist für diesen Lauf aus/);
    expect(snapshotter.isDisabled).toBe(true);
    expect(remoteSha(remote)).toBe(foreign.commit);
    expect(remoteSha(remote)).not.toBe(mine);
    write(dir, "a.txt", "3\n");
    await snapshotter.snapshot();
    expect(remoteSha(remote)).toBe(foreign.commit);
  });
});

// ---------------------------------------------------------------------------
// Im Job: Server, Worker, Fake-Agent und Fake-Sandbox gegen ein echtes lokales Remote
// ---------------------------------------------------------------------------

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
const settingsFetch = (values: Record<string, number | null>): typeof fetch => async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (new URL(url).pathname === "/worker/settings") return new Response(JSON.stringify({ values, projects: {} }), { status: 200, headers: { "content-type": "application/json" } });
  return fetch(input, init);
};
const statusOf = async (s: Stack, id: string): Promise<string> => (await s.getTask(id)).status;
const messages = (s: Stack): string[] => s.events.flatMap((e) => (e.type === "run.event" && e.event.type === "message" ? [e.event.text] : []));
const wipOf = (s: Stack, taskId: string): string | undefined => remoteSha(s.remote, `quine-wip/${taskId}`);

type Script = (task: AgentTask, ws: Workspace, ctx: { index: number }) => AsyncGenerator<AgentEvent> | Promise<AgentEvent[]>;

/** Fake-Agent: Planung schreibt den Plan; jede Umsetzung ruft `build` auf (Nummer des Laufs beginnt bei 0). */
function agentFor(build: (ws: Workspace, task: AgentTask, index: number) => Promise<{ ok: boolean; summary?: string }>) {
  let index = -1;
  return {
    script: async function* (task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
      if (task.phase === "plan") {
        fakeSandbox().planFile = PLAN;
        yield { type: "done", ok: true, summary: "Plan geschrieben" };
        return;
      }
      index += 1;
      const result = await build(ws, task, index);
      yield { type: "done", ok: result.ok, summary: result.summary ?? (result.ok ? "Umgesetzt" : "Fehlgeschlagen") };
    },
  };
}

async function runToEnd(s: Stack, over: Record<string, unknown> = {}): Promise<{ id: string }> {
  const p = await s.project({ automation: "autopilot", ...over });
  const t = await s.task(p.id, { title: "Etwas bauen", body: "Details" });
  await s.start();
  return t;
}
const finished = (s: Stack, id: string) => waitFor(async () => {
  const st = await statusOf(s, id);
  return st === "in-review" || st === "failed" || st === "cancelled" ? st : false;
}, 20_000, "Aufgabe beendet");

describe("Im Job: Sicherung, Weitermachen, Aufräumen", () => {
  it("Lauf scheitert, zweiter Lauf macht mit dem Stand weiter, PR wird geöffnet, Branch gelöscht (main bekommt zwischendurch eine Datei)", async () => {
    let s!: Stack;
    const prompts: string[] = [];
    const seen: { status: string; files: Record<string, string | null>; head: string }[] = [];
    const agent = agentFor(async (ws, task, index) => {
      const dir = cloneOf(ws);
      prompts.push(task.prompt);
      if (index === 0) {
        write(dir, "README.md", "# Stand von Lauf 1\n");
        write(dir, "src/neu.ts", "export const eins = 1;\n");
        write(dir, "bild.bin", BIN);
        write(dir, ".quine/notiz.md", "nur lokal");
        const id = (s.sandbox.created[0]?.input.branch ?? "").replace("quine/", "");
        await waitFor(() => wipOf(s, id), 10_000, "Zwischenstand auf dem Remote");
        // main bekommt zwischen den Läufen eine neue Datei
        const seed = tempDir("quine-snap-main-");
        git(seed, "clone", "--quiet", s.remote, "m");
        write(join(seed, "m"), "NEU-AUF-MAIN.md", "main\n");
        git(join(seed, "m"), "add", ".");
        git(join(seed, "m"), "commit", "--quiet", "-m", "main weiter");
        git(join(seed, "m"), "push", "--quiet", "origin", "HEAD:main");
        return { ok: false, summary: "Lauf 1 gescheitert" };
      }
      seen.push({
        status: git(dir, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).sort().join("|"),
        files: {
          readme: readFileSync(join(dir, "README.md"), "utf8"),
          neu: readFileSync(join(dir, "src/neu.ts"), "utf8"),
          bin: readFileSync(join(dir, "bild.bin")).equals(BIN) ? "gleich" : "anders",
          main: readFileSync(join(dir, "NEU-AUF-MAIN.md"), "utf8"),
          quine: existsSync(join(dir, ".quine/notiz.md")) ? "da" : null,
        },
        head: head(dir),
      });
      write(dir, "src/zwei.ts", "export const zwei = 2;\n");
      return { ok: true };
    });
    s = await createStack({ server: { maxAttempts: 2 }, fetch: settingsFetch({ "snapshot.intervalMs": 100 }), agent });
    const t = await runToEnd(s);
    expect(await finished(s, t.id)).toBe("in-review");

    // zweiter Lauf: Stand als nicht committete Änderungen, nichts doppelt, main nicht zurückgedreht
    expect(seen).toHaveLength(1);
    expect(seen[0]?.files).toEqual({ readme: "# Stand von Lauf 1\n", neu: "export const eins = 1;\n", bin: "gleich", main: "main\n", quine: null });
    expect(seen[0]?.status).toBe([" M README.md", "?? bild.bin", "?? src/neu.ts"].sort().join("|"));
    // Hinweis im Prompt nur beim zweiten Lauf
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("An earlier run has already worked on this");
    expect(prompts[1]).toContain("An earlier run has already worked on this; the changes are in the working directory. Check the state and continue.");
    expect(messages(s).some((m) => /^Stand eines früheren Laufs übernommen \(3 Dateien\)$/.test(m))).toBe(true);
    expect(messages(s).some((m) => /^Zwischenstand gesichert \(quine-wip\//.test(m))).toBe(true);

    // PR geöffnet, Branch quine/<id> hat alles; quine-wip/<id> ist weg
    expect(s.scm.calls.some((c) => c.method === "openPullRequest")).toBe(true);
    const tree = git(s.remote, "ls-tree", "-r", "--name-only", `refs/heads/quine/${t.id}`).split("\n").filter(Boolean);
    expect(tree).toEqual(expect.arrayContaining(["README.md", "bild.bin", "src/neu.ts", "src/zwei.ts", "NEU-AUF-MAIN.md"]));
    expect(tree.some((f) => f.startsWith(".quine"))).toBe(false);
    await waitFor(() => wipOf(s, t.id) === undefined, 5000, "Sicherungs-Branch gelöscht");
    expect(branches(s.remote).some((r) => r.includes("quine-wip"))).toBe(false);
  });

  it("ohne gesicherten Stand: kein Hinweis im Prompt, kein Ereignis, nichts übernommen", async () => {
    const prompts: string[] = [];
    const agent = agentFor(async (ws, task) => {
      prompts.push(task.prompt);
      write(cloneOf(ws), "a.txt", "a\n");
      return { ok: true };
    });
    const s = await createStack({ agent });
    const t = await runToEnd(s);
    expect(await finished(s, t.id)).toBe("in-review");
    expect(prompts[0]).not.toContain("früherer Lauf");
    expect(messages(s).some((m) => /früheren Laufs/.test(m))).toBe(false);
  });

  it("Anwenden schlägt fehl (Konflikt): Arbeitsordner unverändert, Ereignis, Sicherung für den Lauf aus, Branch bleibt (bis zum erfolgreichen PR)", async () => {
    let s!: Stack;
    let foreignSha = "";
    let during: { readme: string; wip: string | undefined } | undefined;
    const agent = agentFor(async (ws) => {
      const dir = cloneOf(ws);
      during = undefined;
      write(dir, "eigen.txt", "neu\n");
      await sleep(600); // mehrere Intervalle (50 ms): eine Sicherung würde den Branch überschreiben
      during = { readme: readFileSync(join(dir, "README.md"), "utf8"), wip: wipOf(s, (s.sandbox.created[0]?.input.branch ?? "").replace("quine/", "")) };
      return { ok: false, summary: "scheitert absichtlich" };
    });
    s = await createStack({ server: { maxAttempts: 1 }, fetch: settingsFetch({ "snapshot.intervalMs": 50 }), agent });
    const p = await s.project({ automation: "autopilot" });
    const t = await s.task(p.id);
    // Sicherungs-Branch mit einem Stand, der nicht auf den Klon passt (README anders als auf main)
    const first = clone(s.remote);
    write(first, "README.md", "# Variante A\n");
    const made = await snap(first, head(first), { taskId: t.id });
    if (made.kind !== "ok") throw new Error(made.kind);
    git(first, "push", "--quiet", s.remote, `${made.commit}:refs/heads/quine-wip/${t.id}`);
    foreignSha = made.commit;
    const seed = tempDir("quine-snap-main-");
    git(seed, "clone", "--quiet", s.remote, "m");
    write(join(seed, "m"), "README.md", "# Variante B\n");
    git(join(seed, "m"), "commit", "--quiet", "-am", "B");
    git(join(seed, "m"), "push", "--quiet", "origin", "HEAD:main");

    await s.start();
    expect(await finished(s, t.id)).toBe("failed");
    expect(during).toEqual({ readme: "# Variante B\n", wip: foreignSha });
    expect(messages(s).some((m) => /Stand eines früheren Laufs konnte nicht übernommen werden/.test(m))).toBe(true);
    expect(messages(s).some((m) => /^Zwischenstand gesichert/.test(m))).toBe(false);
    expect(wipOf(s, t.id)).toBe(foreignSha); // auch die letzte Sicherung nach dem Scheitern überschreibt nichts
  });
});

describe("Im Job: Aufräumen", () => {
  /** Ein Agent, der wartet, bis er abgebrochen wird (oder `maxMs` vorbei sind). */
  function waiting() {
    const flags = { started: false, cancelled: false };
    const agent = agentFor(async () => {
      flags.started = true;
      for (let i = 0; i < 400 && !flags.cancelled; i++) await sleep(20);
      return { ok: false, summary: "abgebrochen" };
    });
    return { flags, agent: { script: agent.script, onCancel: () => void (flags.cancelled = true) } };
  }
  async function preExisting(s: Stack, taskId: string): Promise<string> {
    const dir = clone(s.remote);
    write(dir, "alt.txt", "alt\n");
    const made = await snap(dir, head(dir), { taskId });
    if (made.kind !== "ok") throw new Error(made.kind);
    git(dir, "push", "--quiet", s.remote, `${made.commit}:refs/heads/quine-wip/${taskId}`);
    return made.commit;
  }

  it("nach erfolgreichem PR weg (auch ohne Zwischenstand kein Fehler); bei Abbruch der Aufgabe (server-cancel) weg", async () => {
    const w = waiting();
    const s = await createStack({ agent: w.agent });
    const p = await s.project({ automation: "autopilot" });
    const t = await s.task(p.id);
    const sha = await preExisting(s, t.id);
    await s.start();
    await waitFor(() => w.flags.started, 10_000, "Agent gestartet");
    expect(wipOf(s, t.id)).toBe(sha);
    expect((await s.api("POST", `/api/tasks/${t.id}/cancel`)).status).toBe(200);
    await waitFor(() => s.outcomes.some((o) => o.outcome.kind === "cancelled"), 10_000, "Job beendet");
    expect(s.outcomes.at(-1)?.outcome).toEqual({ kind: "cancelled", reason: "server-cancel" });
    expect(wipOf(s, t.id)).toBeUndefined();
    expect(branches(s.remote)).toEqual(["refs/heads/main"]);
  });

  it("bei lock-lost bleibt der Branch (ein anderer Worker kann den Job haben)", async () => {
    const w = waiting();
    const s = await createStack({ server: { lockMs: 250 }, workerEnv: { QUINE_HEARTBEAT_MS: "600000" }, agent: w.agent });
    const p = await s.project({ automation: "autopilot" });
    const t = await s.task(p.id);
    const sha = await preExisting(s, t.id);
    await s.start();
    await waitFor(() => w.flags.started, 10_000, "Agent gestartet");
    await sleep(500); // Sperre abgelaufen
    const other = await s.workerApi<{ job: { id: string } }>("/claim", {});
    expect(other.status).toBe(200);
    await waitFor(() => s.outcomes.some((o) => o.outcome.kind === "cancelled"), 10_000, "Job beendet");
    expect(s.outcomes.find((o) => o.outcome.kind === "cancelled")?.outcome).toEqual({ kind: "cancelled", reason: "lock-lost" });
    expect(wipOf(s, t.id)).toBe(sha);
  });

  it("bei einem gescheiterten Lauf bleibt der Branch (der nächste Versuch macht weiter)", async () => {
    const agent = agentFor(async () => ({ ok: false, summary: "Testfehler" }));
    const s = await createStack({ server: { maxAttempts: 1 }, agent });
    const p = await s.project({ automation: "autopilot" });
    const t = await s.task(p.id);
    const sha = await preExisting(s, t.id);
    await s.start();
    expect(await finished(s, t.id)).toBe("failed");
    // Erst prüfen, wenn der Job ganz zu Ende ist (Ergebnis erfasst, Sandbox aufgeräumt), nicht schon beim Status des Servers.
    await waitFor(() => s.outcomes.some((o) => o.outcome.kind === "failed"), 20_000, "Job beendet");
    await waitFor(() => s.sandbox.destroyed.length >= s.sandbox.created.length, 20_000, "Sandbox aufgeräumt");
    expect(wipOf(s, t.id)).toBe(sha);
  });

  it("Löschen scheitert: nur Log, der Job geht normal aus", async () => {
    let s!: Stack;
    const agent = agentFor(async (ws) => {
      write(cloneOf(ws), "a.txt", "a\n");
      return { ok: true };
    });
    s = await createStack({ agent });
    const p = await s.project({ automation: "autopilot" });
    const t = await s.task(p.id);
    await preExisting(s, t.id);
    git(s.remote, "config", "receive.denyDeletes", "true"); // der Remote lehnt das Löschen ab
    s.scm.token = "tok_geheim";
    await s.start();
    expect(await finished(s, t.id)).toBe("in-review");
    await waitFor(() => s.outcomes.length >= 2, 10_000, "beide Jobs beendet");
    expect(s.outcomes.at(-1)?.outcome).toEqual({ kind: "completed" });
    expect(JSON.stringify(s.requests)).not.toContain("tok_geheim"); // Meldungen und Log ohne Zugangsdaten
    expect(wipOf(s, t.id)).toBeDefined();
  });
});

describe("Im Job: eine fehlgeschlagene Sicherung bricht nichts ab", () => {
  /** Lauf mit Intervall 50 ms; `trouble` richtet das Problem ein und wartet auf die Meldung; der Lauf geht normal aus. */
  async function scenario(opts: { worker?: Record<string, unknown>; token?: string; trouble: (ctx: { s: Stack; dir: string; id: string }) => Promise<void>; expect: RegExp }) {
    let s!: Stack;
    let undo: (() => void) | undefined;
    const agent = agentFor(async (ws) => {
      const dir = cloneOf(ws);
      const id = (s.sandbox.created[0]?.input.branch ?? "").replace("quine/", "");
      write(dir, "a.txt", "a\n");
      await opts.trouble({ s, dir, id });
      await waitFor(() => messages(s).some((m) => opts.expect.test(m)), 10_000, `Meldung ${opts.expect}`);
      undo?.();
      return { ok: true };
    });
    s = await createStack({ ...(opts.worker ? { worker: opts.worker } : {}), fetch: settingsFetch({ "snapshot.intervalMs": 50 }), agent });
    if (opts.token) s.scm.token = opts.token;
    const t = await runToEnd(s);
    const status = await finished(s, t.id);
    return { s, t, status };
  }

  it("Remote nur kurz nicht erreichbar: der Lauf geht normal aus, die Meldung steht im Lauf, ohne Zugangsdaten", async () => {
    let back: (() => void) | undefined;
    const token = "tok_geheim_aa11bb22";
    const { s, status } = await scenario({
      token,
      trouble: async ({ s }) => {
        const gone = `${s.remote}.weg`;
        renameSync(s.remote, gone);
        back = () => renameSync(gone, s.remote);
        await waitFor(() => messages(s).some((m) => /Zwischenstand konnte nicht gesichert werden/.test(m)), 10_000, "Meldung");
        back();
      },
      expect: /Zwischenstand konnte nicht gesichert werden/,
    });
    expect(status).toBe("in-review");
    expect(s.outcomes.at(-1)?.outcome).toEqual({ kind: "completed" });
    expect(JSON.stringify(s.events)).not.toContain(token);
    expect(JSON.stringify(s.events)).not.toContain(Buffer.from(`x-access-token:${token}`).toString("base64"));
  });

  it("Lease abgelehnt (fremder Stand auf dem Branch): Meldung, Sicherung aus, fremder Stand bleibt", async () => {
    let foreign = "";
    const { s, t, status } = await scenario({
      trouble: async ({ s, dir, id }) => {
        await waitFor(() => wipOf(s, id), 10_000, "erste Sicherung");
        const other = clone(s.remote);
        write(other, "fremd.txt", "f\n");
        const made = await snap(other, head(other), { taskId: id });
        if (made.kind !== "ok") throw new Error(made.kind);
        git(other, "push", "--quiet", "--force", s.remote, `${made.commit}:refs/heads/quine-wip/${id}`);
        foreign = made.commit;
        write(dir, "a.txt", "geändert\n");
      },
      expect: /Sicherung ist für diesen Lauf aus/,
    });
    expect(status).toBe("in-review");
    // nach dem erfolgreichen PR wird der Branch gelöscht; solange der Lauf läuft, blieb der fremde Stand unberührt
    expect(foreign).toMatch(SHA);
    expect(s.outcomes.at(-1)?.outcome).toEqual({ kind: "completed" });
    await waitFor(() => wipOf(s, t.id) === undefined, 5000, "Sicherungs-Branch gelöscht");
  });

  it("Secret im Stand: nichts gepusht, Meldung ohne den Wert", async () => {
    const token = "tok_geheim_cc33dd44";
    const { s, t, status } = await scenario({
      token,
      trouble: async ({ dir }) => write(dir, "config.ts", `const t = "${token}";\n`),
      expect: /Zwischenstand enthält ein Secret und wurde nicht gesichert/,
    });
    // der Build selbst scheitert nicht an der Sicherung; commitAndPush kennt die Secret-Prüfung nicht (Teil A prüft nur den Patch)
    expect(["in-review", "failed"]).toContain(status);
    expect(wipOf(s, t.id)).toBeUndefined();
    expect(JSON.stringify(s.events)).not.toContain(token);
  });

  it("Stand zu groß: Meldung, nichts gesichert", async () => {
    const { s, t, status } = await scenario({
      worker: { patchMaxBytes: 2000 },
      trouble: async ({ dir }) => write(dir, "gross.txt", Array.from({ length: 400 }, (_, i) => `Zeile ${i} ${"x".repeat(20)}`).join("\n")),
      expect: /Zwischenstand zu groß/,
    });
    expect(status).toBe("in-review");
    expect(wipOf(s, t.id)).toBeUndefined();
  });

  it("geänderte Git-Konfiguration im Klon: Meldung, der Agent läuft weiter", async () => {
    const { s, status } = await scenario({
      trouble: async ({ dir }) => void git(dir, "config", "alias.x", "status"),
      expect: /Git-Konfiguration des Klons wurde verändert/,
    });
    // der Agent hat die Konfiguration nicht zurückgesetzt: Commit und Push scheitern wie bisher, der Job geht trotzdem normal (als gescheitert) aus
    expect(status).toBe("failed");
    expect(s.outcomes.at(-1)?.outcome.kind).toBe("failed");
  });
});

describe("Im Job: letzte Sicherung im Fehlerfall und beim Beenden", () => {
  it("Scheitert der Lauf, gibt es vor dem Entfernen der Sandbox noch eine Sicherung; der Patch entsteht wie bisher", async () => {
    const agent = agentFor(async (ws) => {
      write(cloneOf(ws), "src/halb.ts", "export const halb = 1;\n");
      return { ok: false, summary: "Testfehler" };
    });
    const s = await createStack({ server: { maxAttempts: 1 }, agent }); // Standard-Abstand 10 min: nur die letzte Sicherung kommt in Frage
    const t = await runToEnd(s);
    expect(await finished(s, t.id)).toBe("failed");
    const sha = wipOf(s, t.id);
    expect(sha).toMatch(SHA);
    expect(git(s.remote, "cat-file", "-p", `${sha}:src/halb.ts`)).toBe("export const halb = 1;\n");
    const run = (await s.runsOf(t.id)).find((r) => r.phase === "build");
    expect((await s.api<{ patch: { bytes: number } | null }>("GET", `/api/runs/${run?.id}`)).json.patch?.bytes).toBeGreaterThan(0);
    expect(s.sandbox.destroyed).toHaveLength(s.sandbox.created.length);
  });

  it("Abstand 0 (aus): keine letzte Sicherung", async () => {
    const agent = agentFor(async (ws) => {
      write(cloneOf(ws), "src/halb.ts", "x\n");
      return { ok: false, summary: "Testfehler" };
    });
    const s = await createStack({ server: { maxAttempts: 1 }, fetch: settingsFetch({ "snapshot.intervalMs": 0 }), agent });
    const t = await runToEnd(s);
    expect(await finished(s, t.id)).toBe("failed");
    expect(wipOf(s, t.id)).toBeUndefined();
    const run = (await s.runsOf(t.id)).find((r) => r.phase === "build");
    expect((await s.api<{ patch: unknown }>("GET", `/api/runs/${run?.id}`)).json.patch).not.toBeNull(); // der Patch aus Teil A bleibt
  });

  it("Beim Beenden des Workers wird noch gesichert", async () => {
    const flags = { started: false, cancelled: false };
    const agent = agentFor(async (ws) => {
      write(cloneOf(ws), "src/laeuft.ts", "export const l = 1;\n");
      flags.started = true;
      for (let i = 0; i < 400 && !flags.cancelled; i++) await sleep(20);
      return { ok: false, summary: "abgebrochen" };
    });
    const s = await createStack({ server: { maxAttempts: 1 }, agent: { script: agent.script, onCancel: () => void (flags.cancelled = true) } });
    const t = await runToEnd(s);
    await waitFor(() => flags.started, 10_000, "Agent gestartet");
    await s.stop();
    expect(s.outcomes.at(-1)?.outcome).toMatchObject({ kind: "failed", error: "Worker wurde beendet" });
    const sha = wipOf(s, t.id);
    expect(sha).toMatch(SHA);
    expect(git(s.remote, "cat-file", "-p", `${sha}:src/laeuft.ts`)).toBe("export const l = 1;\n");
  });

  it("Nie parallel: die Git-Aufrufe eines Jobs überlappen sich nicht (aufgezeichnet mit Beginn und Ende)", async () => {
    const agent = agentFor(async (ws) => {
      const dir = cloneOf(ws);
      for (let i = 0; i < 8; i++) {
        write(dir, `src/f${i}.ts`, `export const f = ${i};\n`);
        await sleep(40);
      }
      return { ok: true };
    });
    const s = await createStack({ fetch: settingsFetch({ "snapshot.intervalMs": 30 }), agent });
    const t = await runToEnd(s);
    expect(await finished(s, t.id)).toBe("in-review");
    await waitFor(() => s.outcomes.length >= 2, 10_000, "beide Jobs beendet");
    const calls = [...s.gitCalls].sort((a, b) => a.start - b.start);
    expect(calls.length).toBeGreaterThan(20);
    for (let i = 1; i < calls.length; i++) expect(calls[i]?.start, calls[i]?.args.join(" ")).toBeGreaterThanOrEqual((calls[i - 1] as { end: number }).end);
    // Sicherung und Push sind beide dabei
    expect(calls.some((c) => c.args.includes("commit-tree"))).toBe(true);
    expect(calls.some((c) => c.args.includes("commit"))).toBe(true);
  });
});

describe("createSnapshot: weitere Kodierungen und Muster (secrets.patterns)", () => {
  for (const [name, text] of Object.entries(encodedSamples())) {
    it(`${name}: Sicherung verweigert, nichts angelegt`, async () => {
      const secrets = await buildKnownSecrets({ secretNames: ["MEIN_SECRET"], source: () => VALUE });
      const dir = clone();
      write(dir, "config.txt", text);
      const before = refs(dir);
      expect(await snap(dir, head(dir), { secrets })).toMatchObject({ kind: "secret" });
      expect(refs(dir)).toBe(before);
    });
  }

  it("der Name des Secrets steht im Log, nie der Wert", async () => {
    const lines: string[] = [];
    const log = { debug: () => undefined, info: () => undefined, warn: (m: string, d?: unknown) => lines.push(m + JSON.stringify(d)), error: () => undefined };
    const dir = clone();
    write(dir, "config.txt", `x=${VALUE}\n`);
    await snap(dir, head(dir), { secrets: [{ name: "MEIN_SECRET", values: [VALUE] }], log });
    expect(lines.join("\n")).toContain("MEIN_SECRET");
    expect(lines.join("\n")).not.toContain(VALUE);
  });

  for (const [name, sample] of Object.entries(PATTERN_SAMPLES)) {
    it(`Muster ${name}: block verweigert, warn sichert mit Hinweis, off sichert`, async () => {
      const dir = clone();
      write(dir, "k.txt", `key = ${sample}\n`);
      const base = head(dir);
      const before = refs(dir);
      expect(await snap(dir, base)).toMatchObject({ kind: "secret" }); // Standard: block
      expect(await snap(dir, base, { patternMode: "block" })).toMatchObject({ kind: "secret" });
      expect(refs(dir)).toBe(before);
      const warned = await snap(dir, base, { patternMode: "warn" });
      expect(warned.kind).toBe("ok");
      if (warned.kind === "ok") expect(warned.warnings?.join("\n")).toContain(name);
      const off = await snap(dir, base, { patternMode: "off" });
      expect(off.kind).toBe("ok");
      if (off.kind === "ok") expect(off.warnings).toBeUndefined();
    });
  }

  it("Snapshotter: bei warn ein Hinweis im Live-Log (einmal, nur der Name), bei block die Meldung „enthält ein Secret“", async () => {
    const sample = PATTERN_SAMPLES["GitHub-Token (ghp_)"] as string;
    for (const mode of ["warn", "block"] as const) {
      const remote = makeRemote();
      const dir = clone(remote);
      write(dir, "k.txt", `key = ${sample}\n`);
      const notes: string[] = [];
      const snapshotter = new Snapshotter({
        dir,
        remoteUrl: remote,
        auth: {},
        taskId: TASK,
        maxBytes: MAX,
        author: AUTHOR,
        intervalMs: () => 600_000,
        patternMode: () => mode,
        queue: new GitQueue(),
        log: silentLogger,
        notify: (text) => notes.push(text),
      });
      await snapshotter.init();
      await snapshotter.snapshot();
      await snapshotter.snapshot();
      const text = notes.join("\n");
      expect(text).not.toContain(sample);
      if (mode === "warn") {
        expect(text).toContain("GitHub-Token (ghp_)");
        expect(notes.filter((n) => n.includes("Secret-Muster"))).toHaveLength(1);
        expect(remoteSha(remote)).toMatch(SHA);
      } else {
        expect(text).toContain("Zwischenstand enthält ein Secret und wurde nicht gesichert");
        expect(remoteSha(remote)).toBeUndefined();
      }
    }
  });
});
