import { describe, expect, it } from "vitest";
import { checkUnits, isMultiRepo, repoPath, reposOfFiles, reposToPrepare, setupUnits, splitRepoPath, type RepoInfo } from "../src/workspace-repos.js";

const repo = (id: string, over: Partial<RepoInfo> = {}): RepoInfo => ({ id, main: false, repoUrl: `https://example.test/${id}.git`, scmPlugin: "s", base: "", description: "", setupCommand: "", checks: { command: "" }, mergeOrder: 0, ...over });
const repos = [repo("web", { main: true }), repo("api"), repo("shared", { checks: { command: "pnpm -C shared test" }, setupCommand: "npm ci" })];

describe("workspace-repos", () => {
  it("Pfade: /workspace bei einem Repo, /workspace/<id> bei mehreren", () => {
    expect(isMultiRepo(undefined)).toBe(false);
    expect(isMultiRepo([repo("web", { main: true })])).toBe(false);
    expect(repoPath(undefined, "web")).toBe("/workspace");
    expect(repoPath([repo("web", { main: true })], "web")).toBe("/workspace");
    expect(repoPath(repos, "api")).toBe("/workspace/api");
    expect(repoPath(repos, undefined)).toBe("/workspace");
  });

  it("zerlegt Dateipfade mit Präfix; unbekannter Präfix und Pfade mit Doppelpunkt bleiben ganz", () => {
    expect(splitRepoPath("api:src/a.ts", repos)).toEqual({ repo: "api", path: "src/a.ts" });
    expect(splitRepoPath("zzz:src/a.ts", repos)).toEqual({ repo: undefined, path: "zzz:src/a.ts" });
    expect(splitRepoPath("src/a.ts", repos)).toEqual({ repo: undefined, path: "src/a.ts" });
    expect(splitRepoPath("api:src/a.ts", undefined)).toEqual({ repo: undefined, path: "api:src/a.ts" });
  });

  it("ermittelt Repos aus den Dateien des Plans, in Reihenfolge der Repos", () => {
    expect(reposOfFiles(["shared:x", "web:y", "shared:z", "nix:q"], repos).map((r) => r.id)).toEqual(["web", "shared"]);
    expect(reposToPrepare(["api:x"], repos).map((r) => r.id)).toEqual(["api"]);
    expect(reposToPrepare([], repos).map((r) => r.id)).toEqual(["web", "api", "shared"]); // noch kein Plan: alle
    expect(reposToPrepare(["a"], [repo("web", { main: true })])).toEqual([]);
  });

  it("Vorbereitung: Befehl des Repos, sonst Projektbefehl; leere entfallen", () => {
    const units = setupUnits(repos, repos, "pnpm install");
    expect(units.map((u) => [u.repo, u.cwd, u.command])).toEqual([["web", "/workspace/web", "pnpm install"], ["api", "/workspace/api", "pnpm install"], ["shared", "/workspace/shared", "npm ci"]]);
    expect(setupUnits(repos, repos, "").map((u) => u.repo)).toEqual(["shared"]);
  });

  it("Prüfungen: eigener Befehl im Repo-Ordner, Projektbefehl einmal im Wurzelordner für alle ohne eigenen", () => {
    expect(checkUnits([repos[1] as RepoInfo, repos[2] as RepoInfo], repos, "pnpm test")).toEqual([
      { repo: "shared", cwd: "/workspace/shared", command: "pnpm -C shared test" },
      { repo: undefined, cwd: undefined, command: "pnpm test" },
    ]);
    expect(checkUnits([repos[2] as RepoInfo], repos, "pnpm test")).toHaveLength(1);
    expect(checkUnits([repos[1] as RepoInfo], repos, "")).toEqual([]);
    expect(checkUnits([], repos, "pnpm test")).toEqual([]);
  });
});
