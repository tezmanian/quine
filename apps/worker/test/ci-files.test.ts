import { rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CI_PROPOSAL_MAX_CHARS, buildCiHold, clipDiff, isCiPath, mergeCiHolds } from "../src/ci-files.js";
import { PushError, commitAndPush } from "../src/index.js";
import { silentLogger } from "../src/log.js";
import { PATTERN_SAMPLES } from "./secret-samples.js";
import { basesOf, git, makeRemote, tempDir } from "./stack.js";

const QUINE = { name: "Quine", email: "quine@localhost" };
const write = (dir: string, rel: string, content: string): void => {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};

describe("isCiPath", () => {
  it.each([
    ".github/workflows/ci.yml",
    ".github/workflows/sub/deploy.yaml",
    ".github/workflows",
    ".gitlab-ci.yml",
    ".gitlab/ci/build.yml",
    ".gitlab/ci/a/b.yml",
    ".GitHub/Workflows/ci.yml",
    "./.github/workflows/ci.yml",
    ".github",
  ])("%s ist eine CI-Datei", (path) => expect(isCiPath(path)).toBe(true));

  it.each([
    ".github/workflows-x/ci.yml",
    ".github/actions/a/action.yml",
    ".github/dependabot.yml",
    ".gitlab-ci.yml.bak",
    ".gitlab/issue_templates/a.md",
    "docs/.github/workflows/ci.yml",
    "src/.gitlab-ci.yml",
    ".gitlab/ci-x/a.yml",
    "github/workflows/ci.yml",
  ])("%s nicht", (path) => expect(isCiPath(path)).toBe(false));
});

describe("Vorschlag: Kürzung und Secret-Prüfung", () => {
  it("kürzt an einer Zeilengrenze auf 20 KB und meldet das", () => {
    const line = `+${"x".repeat(99)}\n`;
    const diff = line.repeat(400);
    const hold = buildCiHold({ files: ["a"], diff, secrets: [], mode: "block" });
    expect(hold.proposal.truncated).toBe(true);
    expect(hold.proposal.diff.length).toBeLessThanOrEqual(CI_PROPOSAL_MAX_CHARS);
    expect(hold.proposal.diff.endsWith("\n")).toBe(true);
    expect(hold.fullDiff).toBe(diff);
    expect(clipDiff("kurz").truncated).toBe(false);
  });

  it("Treffer eines Musters: kein Diff, nur Hinweis mit dem Namen; Beispiel-Token nur zur Laufzeit zusammengesetzt", () => {
    const token = PATTERN_SAMPLES["GitHub-Token (ghp_)"] as string;
    const hold = buildCiHold({ files: [".github/workflows/ci.yml"], diff: `+env: ${token}\n`, secrets: [], mode: "block" });
    expect(hold.proposal.diff).toBe("");
    expect(hold.fullDiff).toBe("");
    expect(hold.proposal.note).toContain("Secret-Muster");
    expect(JSON.stringify(hold)).not.toContain(token);
  });

  it("bekanntes Secret: kein Diff, Name statt Wert", () => {
    const value = ["bekannt", "es", "geheimnis", "1234"].join("-");
    const hold = buildCiHold({ files: ["a"], diff: `+x ${value}\n`, secrets: [{ name: "MEIN_SECRET", values: [value] }], mode: "off" });
    expect(hold.proposal.diff).toBe("");
    expect(hold.proposal.note).toContain("MEIN_SECRET");
    expect(JSON.stringify(hold)).not.toContain(value);
  });

  it("mergeCiHolds fasst mehrere Repos zusammen", () => {
    const a = buildCiHold({ files: ["a"], diff: "+a\n", secrets: [], mode: "block" });
    const b = buildCiHold({ files: ["b"], diff: "+b\n", secrets: [], mode: "block" });
    expect(mergeCiHolds([])).toBeUndefined();
    expect(mergeCiHolds([a, b])?.proposal).toMatchObject({ files: ["a", "b"], diff: "+a\n+b\n", truncated: false });
  });
});

describe("commitAndPush: CI-Dateien zurückhalten (Entscheidung 0045)", () => {
  const WORKFLOW = "name: ci\non: push\n";

  /** Remote mit `main`, das `.github/workflows/ci.yml`, `.gitlab-ci.yml` und `README.md` enthält; Klon auf `quine/t1` */
  function setup(): { remote: string; dir: string } {
    const remote = makeRemote();
    const seed = join(tempDir("quine-ci-seed-"), "seed");
    git(".", "clone", "--quiet", remote, seed);
    write(seed, ".github/workflows/ci.yml", WORKFLOW);
    write(seed, ".gitlab-ci.yml", "stages: [a]\n");
    write(seed, "README.md", "# r\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Basis");
    git(seed, "push", "--quiet", "origin", "main");
    const dir = join(tempDir("quine-ci-clone-"), "klon");
    git(".", "clone", "--quiet", "--config", "core.autocrlf=false", "--config", "core.eol=lf", remote, dir);
    git(dir, "checkout", "--quiet", "-b", "quine/t1");
    return { remote, dir };
  }
  const push = (s: { remote: string; dir: string }, over: Partial<Parameters<typeof commitAndPush>[0]> = {}) =>
    commitAndPush({ dir: s.dir, branch: "quine/t1", remoteUrl: s.remote, auth: {}, secrets: [], ...basesOf(s.dir), title: "Titel", taskId: "t1", author: QUINE, log: silentLogger, ...over });
  const pushed = (s: { remote: string }, path: string): string | undefined => {
    try {
      return git(s.remote, "show", `quine/t1:${path}`);
    } catch {
      return undefined;
    }
  };
  const commitAll = (dir: string, msg: string): void => {
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=A", "-c", "user.email=a@example.test", "commit", "--quiet", "-m", msg);
  };

  it("off (Standard, auch ohne Angabe): neue, geänderte und gelöschte CI-Dateien kommen nicht in den Commit; Vorschlag mit Diff", async () => {
    const s = setup();
    write(s.dir, "src/a.ts", "export const a = 1;\n");
    write(s.dir, ".github/workflows/ci.yml", `${WORKFLOW}# eigene Änderung\n`);
    write(s.dir, ".github/workflows/neu.yml", "name: neu\n");
    write(s.dir, ".gitlab/ci/job.yml", "job: {}\n");
    rmSync(join(s.dir, ".gitlab-ci.yml"));
    const result = await push(s);
    expect(result.files).toEqual(["src/a.ts"]);
    expect(pushed(s, "src/a.ts")).toBe("export const a = 1;\n");
    expect(pushed(s, ".github/workflows/ci.yml")).toBe(WORKFLOW);
    expect(pushed(s, ".github/workflows/neu.yml")).toBeUndefined();
    expect(pushed(s, ".gitlab/ci/job.yml")).toBeUndefined();
    expect(pushed(s, ".gitlab-ci.yml")).toBe("stages: [a]\n");
    // Arbeitsbaum auf dem Stand der Basis
    expect(readFileSync(join(s.dir, ".github/workflows/ci.yml"), "utf8")).toBe(WORKFLOW);
    expect(existsSync(join(s.dir, ".github/workflows/neu.yml"))).toBe(false);
    expect(existsSync(join(s.dir, ".gitlab-ci.yml"))).toBe(true);
    expect(result.ciHeld?.proposal.files).toEqual([".github/workflows/ci.yml", ".github/workflows/neu.yml", ".gitlab-ci.yml", ".gitlab/ci/job.yml"]);
    expect(result.ciHeld?.proposal.diff).toContain("+# eigene Änderung");
    expect(result.ciHeld?.proposal.diff).toContain("+name: neu");
    expect(result.ciHeld?.proposal.diff).toContain("-stages: [a]");
  });

  it("off: Änderungen in eigenen Commits des Agents werden durch einen weiteren Commit zurückgenommen (Verlauf bleibt)", async () => {
    const s = setup();
    write(s.dir, ".github/workflows/ci.yml", `${WORKFLOW}# agent\n`);
    write(s.dir, "src/a.ts", "a\n");
    commitAll(s.dir, "Agent");
    const agentCommit = git(s.dir, "rev-parse", "HEAD").trim();
    const result = await push(s);
    expect(pushed(s, ".github/workflows/ci.yml")).toBe(WORKFLOW);
    expect(pushed(s, "src/a.ts")).toBe("a\n");
    expect(git(s.remote, "rev-list", `${agentCommit}..quine/t1`).trim().split("\n").filter(Boolean)).toHaveLength(1); // der Commit des Agents ist Vorfahre
    expect(result.files).toEqual(["src/a.ts"]);
    expect(result.ciHeld?.proposal.diff).toContain("+# agent");
  });

  it("off: nur CI-Dateien geändert → PushError mit Vorschlag, nichts gepusht, Arbeitsbaum zurückgestellt", async () => {
    const s = setup();
    write(s.dir, ".github/workflows/ci.yml", `${WORKFLOW}# nur ci\n`);
    const error = await push(s).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushError);
    expect((error as PushError).message).toBe("Der Build hat keine Dateien geändert");
    expect((error as PushError).ciHeld?.proposal.files).toEqual([".github/workflows/ci.yml"]);
    expect(git(s.remote, "branch", "--list", "quine/t1").trim()).toBe("");
    expect(readFileSync(join(s.dir, ".github/workflows/ci.yml"), "utf8")).toBe(WORKFLOW);
  });

  it("off: Secret im CI-Diff → Diff nicht im Vorschlag, aber der Rest wird gepusht", async () => {
    const s = setup();
    const token = PATTERN_SAMPLES["GitHub-Token (ghp_)"] as string;
    write(s.dir, ".github/workflows/ci.yml", `${WORKFLOW}# ${token}\n`);
    write(s.dir, "src/a.ts", "a\n");
    const result = await push(s);
    expect(pushed(s, "src/a.ts")).toBe("a\n");
    expect(result.ciHeld?.proposal.diff).toBe("");
    expect(result.ciHeld?.proposal.note).toContain("Secret-Muster");
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("on: CI-Dateien werden wie anderer Code committet, kein Vorschlag", async () => {
    const s = setup();
    write(s.dir, ".github/workflows/ci.yml", `${WORKFLOW}# eigene Änderung\n`);
    write(s.dir, "src/a.ts", "a\n");
    const result = await push(s, { allowCiChanges: true });
    expect(pushed(s, ".github/workflows/ci.yml")).toContain("# eigene Änderung");
    expect(result.ciHeld).toBeUndefined();
    expect([...(result.files ?? [])].sort()).toEqual([".github/workflows/ci.yml", "src/a.ts"]);
  });

  it("off ohne CI-Änderung: Verhalten wie bisher, kein Vorschlag", async () => {
    const s = setup();
    write(s.dir, "src/a.ts", "a\n");
    const result = await push(s);
    expect(result.ciHeld).toBeUndefined();
    expect(result.files).toEqual(["src/a.ts"]);
  });

  describe("Merge", () => {
    interface M { remote: string; dir: string; startSha: string; defaultSha: string; targetSha: string }
    /** Branch `quine/t1` mit Konfliktdatei; `main` ändert danach `mainFiles` (und die Konfliktdatei) */
    function mergeSetup(mainFiles: Record<string, string>, branchFiles: Record<string, string> = {}): M {
      const remote = makeRemote();
      const seed = join(tempDir("quine-ci-mseed-"), "seed");
      git(".", "clone", "--quiet", remote, seed);
      write(seed, "konflikt.txt", "a\nb\nc\n");
      write(seed, ".github/workflows/ci.yml", WORKFLOW);
      git(seed, "add", ".");
      git(seed, "commit", "--quiet", "-m", "Basis");
      git(seed, "push", "--quiet", "origin", "main");
      const dir = join(tempDir("quine-ci-mclone-"), "klon");
      git(".", "clone", "--quiet", "--config", "core.autocrlf=false", "--config", "core.eol=lf", remote, dir);
      git(dir, "checkout", "--quiet", "-b", "quine/t1");
      const defaultSha = git(dir, "rev-parse", "refs/remotes/origin/HEAD").trim();
      write(dir, "konflikt.txt", "a\nBRANCH\nc\n");
      for (const [n, c] of Object.entries(branchFiles)) write(dir, n, c);
      commitAll(dir, "Branch");
      const startSha = git(dir, "rev-parse", "HEAD").trim();
      write(seed, "konflikt.txt", "a\nMAIN\nc\n");
      for (const [n, c] of Object.entries(mainFiles)) write(seed, n, c);
      git(seed, "add", ".");
      git(seed, "commit", "--quiet", "-m", "Haupt");
      git(seed, "push", "--quiet", "origin", "main");
      git(dir, "fetch", "--quiet", "origin");
      return { remote, dir, startSha, defaultSha, targetSha: git(dir, "rev-parse", "refs/remotes/origin/main").trim() };
    }
    const mergePush = (m: M) =>
      commitAndPush({ dir: m.dir, branch: "quine/t1", remoteUrl: m.remote, auth: {}, secrets: [], startSha: m.startSha, defaultSha: m.defaultSha, allowedMerge: { targetSha: m.targetSha }, title: "Titel", taskId: "t1", author: QUINE, log: silentLogger });
    function merge(m: M, resolution: string, extra: Record<string, string> = {}): void {
      try {
        git(m.dir, "merge", "--no-ff", "--no-commit", m.targetSha);
      } catch {
        // Konflikt erwartet
      }
      write(m.dir, "konflikt.txt", resolution);
      for (const [n, c] of Object.entries(extra)) write(m.dir, n, c);
      git(m.dir, "add", "-A");
      git(m.dir, "commit", "--quiet", "--no-edit");
    }

    it("unverändert aus main kommende CI-Dateien blockieren nichts und werden nicht gemeldet", async () => {
      const m = mergeSetup({ ".github/workflows/ci.yml": `${WORKFLOW}# von main\n`, ".gitlab-ci.yml": "from: main\n" });
      merge(m, "a\nx\nc\n");
      const result = await mergePush(m);
      expect(result.ciHeld).toBeUndefined();
      expect(git(m.remote, "show", "quine/t1:.github/workflows/ci.yml")).toContain("# von main");
      expect(git(m.remote, "show", "quine/t1:.gitlab-ci.yml")).toBe("from: main\n");
    });

    it("eigene Änderung des Agenten an einer CI-Datei im Merge: main gilt, Auflösung nur als Vorschlag", async () => {
      const m = mergeSetup({ ".github/workflows/ci.yml": `${WORKFLOW}# von main\n` });
      merge(m, "a\nx\nc\n", { ".github/workflows/ci.yml": `${WORKFLOW}# aufgelöst vom Agent\n` });
      const result = await mergePush(m);
      expect(git(m.remote, "show", "quine/t1:.github/workflows/ci.yml")).toContain("# von main");
      expect(git(m.remote, "show", "quine/t1:.github/workflows/ci.yml")).not.toContain("Agent");
      expect(result.ciHeld?.proposal.files).toEqual([".github/workflows/ci.yml"]);
      expect(result.ciHeld?.proposal.diff).toContain("+# aufgelöst vom Agent");
    });

    it("CI-Datei, die schon auf dem Branch stand (Startstand) und der Merge nicht anfasst, bleibt", async () => {
      const m = mergeSetup({}, { ".gitlab-ci.yml": "vom: branch\n" });
      merge(m, "a\nx\nc\n");
      const result = await mergePush(m);
      expect(result.ciHeld).toBeUndefined();
      expect(git(m.remote, "show", "quine/t1:.gitlab-ci.yml")).toBe("vom: branch\n");
    });
  });
});
