import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFilePrefixes, mainRepoId, repoSchema, ReposStore, validateRepos, type ProjectRepo } from "../src/project-repos.js";
import { setup, tempDir } from "./helpers.js";

const log = { debug() {}, info() {}, warn() {}, error() {} };
const MAIN = { id: "p1", repoUrl: "https://example.test/acme/web-app.git" };
const repo = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ id, repoUrl: `https://example.test/acme/${id}-x.git`, scmPlugin: "@quine/plugin-scm-fake", ...over });

describe("project-repos", () => {
  it("leitet die Haupt-Repo-ID aus der URL ab", () => {
    expect(mainRepoId("https://example.test/acme/Web_App.git")).toBe("web-app");
    expect(mainRepoId("git@host:acme/api.git")).toBe("api");
    expect(mainRepoId("https://example.test/")).toBe("example-test");
    expect(mainRepoId("")).toBe("main");
  });

  it("Schema: Standardwerte, strikt, ID-Muster", async () => {
    const store = new ReposStore({ dataDir: tempDir(), log });
    const saved = await store.replace(MAIN, [repo("api", { mergeOrder: 2, checks: { command: "pnpm test" } })]);
    expect(saved[0]).toMatchObject({ id: "api", base: "", description: "", setupCommand: "", mergeOrder: 2, checks: { command: "pnpm test" } });
    for (const bad of ["API", "a b", "", "x".repeat(21)]) await expect(store.replace(MAIN, [repo(bad)])).rejects.toThrow();
    await expect(store.replace(MAIN, [{ ...repo("api"), extra: 1 }])).rejects.toThrow();
  });

  it("Limit 5, ID eindeutig, Kollision mit Haupt-Repo, reservierte IDs, doppelte URL, Zugangsdaten", async () => {
    const store = new ReposStore({ dataDir: tempDir(), log });
    const six = ["a", "b", "c", "d", "e", "f"].map((i) => repo(i));
    await expect(store.replace(MAIN, six)).rejects.toThrow();
    expect(await store.replace(MAIN, six.slice(0, 5))).toHaveLength(5);
    const problems = (list: Record<string, unknown>[]): string[] => validateRepos(list.map((r) => repoSchema.parse(r)) as ProjectRepo[], MAIN);
    expect(problems([repo("a"), repo("a", { repoUrl: "https://example.test/o/other.git" })]).join()).toContain("doppelt");
    expect(problems([repo("web-app")]).join()).toContain("Haupt-Repo");
    expect(problems([repo("quine")]).join()).toContain("reserviert");
    expect(problems([repo("x", { repoUrl: "https://example.test/acme/web-app" })]).join()).toContain("repoUrl doppelt");
    expect(problems([repo("x", { repoUrl: "https://user:pw@example.test/a/b.git" })]).join()).toContain("Zugangsdaten");
    expect(problems([repo("x", { setupCommand: "echo ghp_abcdefghijklmnopqrstuvwxyz0123" })]).join()).toContain("Zugangsdatum");
  });

  it("fehlende Datei = keine weiteren Repos; atomares Schreiben ohne Reste; leere Liste; beschädigte Datei", async () => {
    const dir = tempDir();
    const store = new ReposStore({ dataDir: dir, log });
    expect(await store.list("p1")).toEqual([]);
    expect(await store.claimRepos({ ...MAIN, scmPlugin: "s" })).toEqual([]);
    await store.replace(MAIN, [repo("api")]);
    expect(readdirSync(join(dir, "projects", "p1"))).toEqual(["repos.json"]);
    expect(JSON.parse(readFileSync(join(dir, "projects", "p1", "repos.json"), "utf8"))).toMatchObject({ version: 1, repos: [{ id: "api" }] });
    const claim = await store.claimRepos({ ...MAIN, scmPlugin: "s" });
    expect(claim.map((r) => [r.id, r.main])).toEqual([["web-app", true], ["api", false]]);
    await store.replace(MAIN, []);
    expect(await store.list("p1")).toEqual([]);
    await expect(store.list("../x")).rejects.toThrow();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "projects", "p1", "repos.json"), "{kaputt");
    expect(await store.list("p1")).toEqual([]);
  });

  it("Präfix-Prüfung der Dateien", () => {
    expect(checkFilePrefixes(["src/a.ts"], [])).toEqual([]);
    expect(checkFilePrefixes(["web:src/a.ts", "api:b.ts"], ["web", "api"])).toEqual([]);
    expect(checkFilePrefixes(["src/a.ts"], ["web", "api"])).toHaveLength(1);
    expect(checkFilePrefixes(["zzz:a.ts"], ["web", "api"])[0]).toContain("unbekanntes Repo");
  });

  it("API: GET/PUT /projects/:id/repos, Fehler 400 mit Problemen, 404", async () => {
    const h = await setup();
    const p = await h.project({ repoUrl: "https://example.test/acme/web.git" });
    const get = await h.api<{ repos: unknown[]; mainRepoId: string; limit: number }>("GET", `/api/projects/${p.id}/repos`);
    expect(get.json).toMatchObject({ repos: [], mainRepoId: "web", limit: 5 });
    const put = await h.api("PUT", `/api/projects/${p.id}/repos`, { repos: [repo("api")] });
    expect(put.status).toBe(200);
    expect(existsSync(join(h.dataDir, "projects", p.id, "repos.json"))).toBe(true);
    const bad = await h.api<{ error: { details?: { problems: string[] } } }>("PUT", `/api/projects/${p.id}/repos`, { repos: [repo("web")] });
    expect(bad.status).toBe(400);
    expect(bad.json.error.details?.problems.join()).toContain("Haupt-Repo");
    expect((await h.api("GET", "/api/projects/nix/repos")).status).toBe(404);
  });
});

describe("Plan-Kommentar bei mehreren Repos", () => {
  const plan = { id: "p1", taskId: "t1", summary: "S", steps: ["[web, api] Endpunkt und Aufruf", "[api] Test"], files: ["web:src/app.tsx", "api:src/x.ts", "lose.txt"], tests: [], risks: [], evidenceIds: [], author: { agent: "a" } };

  it("zeigt Dateien und Schritte je Repo als Abschnitte", async () => {
    const { planComment, stepRepos } = await import("../src/ticket-comment.js");
    expect(stepRepos("[web, api] Text")).toEqual(["web", "api"]);
    expect(stepRepos("Text [web]")).toEqual([]);
    const text = planComment(plan, { id: "t1" }, "https://q.test", false, "", false, "", ["web", "api"]);
    expect(text).toContain("#### Repo `web`\n\nSchritte: 1\n\nDateien:\n- src/app.tsx");
    expect(text).toContain("#### Repo `api`\n\nSchritte: 1, 2\n\nDateien:\n- src/x.ts");
    expect(text).toContain("#### Sonstige\n\n- lose.txt");
    // Ein-Repo-Projekt: wie bisher
    expect(planComment(plan, { id: "t1" }, "https://q.test")).toContain("### Betroffene Dateien\n\n- web:src/app.tsx\n- api:src/x.ts\n- lose.txt");
  });
});
