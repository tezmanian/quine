import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { DEFAULT_SKILLS, fixedSettings, parseSkillRule, parseSkills } from "../src/settings.js";
import { SKILLS_REF, resolveSkills, skillNamesFromLsTree, skillSources } from "../src/skills.js";
import { parseSkillPaths } from "../src/settings.js";
import { cloneOf, createStack, fakeSandbox, git, tempDir, waitFor, type Stack } from "./stack.js";

describe("parseSkillRule / parseSkills", () => {
  it("nicht gesetzt und all: Standard all", () => {
    expect(parseSkillRule(undefined)).toEqual({ mode: "all", names: [] });
    expect(parseSkillRule("all")).toEqual({ mode: "all", names: [] });
    expect(parseSkillRule(" all ")).toEqual({ mode: "all", names: [] });
    expect(parseSkills({})).toEqual(DEFAULT_SKILLS);
    expect(fixedSettings(1).skills("p")).toEqual(DEFAULT_SKILLS);
  });
  it("none", () => expect(parseSkillRule("none")).toEqual({ mode: "none", names: [] }));
  it("Liste: Leerraum getrimmt, Duplikate und leere Teile entfernt, Reihenfolge bleibt", () => {
    expect(parseSkillRule(" b , a,b,, c.d ")).toEqual({ mode: "list", names: ["b", "a", "c.d"] });
    expect(parseSkillRule("a")).toEqual({ mode: "list", names: ["a"] });
  });
  it("Ungültiges wird zu none mit invalid (fail closed)", () => {
    for (const v of [5, null, ["a"], "", " , ", "all,a", "a,none", "../x", "a/b", ".x", "x".repeat(65), "a".repeat(1001)]) {
      expect(parseSkillRule(v), JSON.stringify(v)).toEqual({ mode: "none", names: [], invalid: true });
    }
  });
  it("parseSkills liest je Rolle", () => {
    expect(parseSkills({ "skills.planner": "none", "skills.reviewer": "a,b" })).toEqual({
      planner: { mode: "none", names: [] },
      "plan-critic": { mode: "all", names: [] },
      implementer: { mode: "all", names: [] },
      reviewer: { mode: "list", names: ["a", "b"] },
    });
  });
});

describe("skillNamesFromLsTree / resolveSkills", () => {
  const entry = (mode: string, path: string, type = "blob"): string => `${mode} ${type} ${"a".repeat(40)}\t${path}`;
  it("nur Ordner mit SKILL.md direkt darin, gültiger Name, keine Symlinks", () => {
    const out = [
      entry("100644", ".claude/skills/b/SKILL.md"),
      entry("100644", ".claude/skills/a/SKILL.md"),
      entry("100644", ".claude/skills/a/scripts/run.sh"),
      entry("100644", ".claude/skills/ohne/README.md"),
      entry("120000", ".claude/skills/link/SKILL.md"),
      entry("100644", ".claude/skills/a/deep/SKILL.md"),
      entry("100644", ".claude/skills/.hidden/SKILL.md"),
      entry("100644", ".claude/skills/SKILL.md"),
    ].join("\0");
    expect(skillNamesFromLsTree(out)).toEqual(["a", "b"]);
    expect(skillNamesFromLsTree("")).toEqual([]);
  });
  it("Schnittmenge, fehlende Namen als Hinweis, leer = none", () => {
    expect(resolveSkills("planner", { mode: "all", names: [] }, ["a", "b"]).task).toEqual({ mode: "all" });
    expect(resolveSkills("planner", { mode: "all", names: [] }, []).task).toEqual({ mode: "none" });
    expect(resolveSkills("planner", { mode: "none", names: [] }, ["a"]).task).toEqual({ mode: "none" });
    expect(resolveSkills("planner", { mode: "none", names: [], invalid: true }, ["a"]).notes[0]).toContain("nicht lesbar");
    const r = resolveSkills("implementer", { mode: "list", names: ["b", "x", "a"] }, ["a", "b"]);
    expect(r.task).toEqual({ mode: "list", names: ["b", "a"] });
    expect(r.notes.join("\n")).toContain("x (skills.implementer) fehlen im Standard-Branch");
    expect(resolveSkills("reviewer", { mode: "list", names: ["x"] }, ["a"]).task).toEqual({ mode: "none" });
  });
});

// ---- Ende zu Ende mit echtem Git ------------------------------------------------------------------------------------

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
const REVIEW = JSON.stringify({ findings: [] });
const messages = (s: Stack): string[] => s.calls("/events").flatMap((r) => (r.body as AgentEvent[]).flatMap((e) => (e.type === "message" ? [e.text] : [])));
const skill = (name: string): Record<string, string> => ({ [`.claude/skills/${name}/SKILL.md`]: `---\nname: ${name}\n---\n${name}\n` });

function commitToRemote(remote: string, branch: string, files: Record<string, string>, create = false): void {
  const dir = join(tempDir("quine-skills-"), "w");
  git(tempDir("quine-skills-"), "clone", "--quiet", remote, dir);
  if (create) git(dir, "checkout", "--quiet", "-b", branch);
  else git(dir, "checkout", "--quiet", branch);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "-f", ".");
  git(dir, "commit", "--quiet", "-m", "Skills");
  git(dir, "push", "--quiet", "origin", branch);
}

interface Seen {
  skills: Record<string, AgentTask["skills"]>;
  builds: (AgentTask["skills"])[];
  refAtRun: string[];
}

async function run(opts: { main?: Record<string, string>; branch?: Record<string, string>; settings?: Record<string, unknown>; noHostPath?: boolean; untilBuild?: boolean; enforce?: boolean; skillsStatus?: number }) {
  const seen: Seen = { skills: {}, builds: [], refAtRun: [] };
  const s = await createStack({
    server: { maxAttempts: 1 },
    ...(opts.skillsStatus === undefined ? {} : { fetch: (async (input, init) => (String(input instanceof Request ? input.url : input).endsWith("/skills") ? new Response(JSON.stringify({ error: { code: "x", message: "kaputt" } }), { status: opts.skillsStatus }) : fetch(input, init))) as typeof fetch }),
    agent: {
      script: async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
        seen.skills[t.phase] = t.skills;
        if (t.phase === "plan") {
          fakeSandbox().planFile = PLAN;
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
          return;
        }
        if (t.phase === "review") {
          delete fakeSandbox().planFile;
          mkdirSync(join(cloneOf(ws), ".quine"), { recursive: true });
          writeFileSync(join(cloneOf(ws), ".quine/review.json"), REVIEW);
          yield { type: "done", ok: true, summary: "Geprüft" };
          return;
        }
        seen.builds.push(t.skills);
        if (ws.hostPath) seen.refAtRun.push(git(ws.hostPath, "rev-parse", SKILLS_REF).trim());
        mkdirSync(join(cloneOf(ws), "src"), { recursive: true });
        writeFileSync(join(cloneOf(ws), "src/a.ts"), `export const a = ${seen.builds.length};\n`);
        // Der Agent versucht, die Referenzen im Klon auf den PR-Branch zu biegen; der nächste Lauf setzt sie neu.
        if (ws.hostPath) git(ws.hostPath, "update-ref", SKILLS_REF, "HEAD");
        yield { type: "done", ok: true, summary: "Umgesetzt" };
      },
    },
    sandbox: { gitStatus: " M src/a.ts\0", ...(opts.noHostPath ? { noHostPath: true } : {}) },
  });
  if (opts.enforce) {
    let n = 0;
    fakeSandbox().checks = () => (++n === 1 ? { lines: ["FAIL"], code: 1 } : { code: 0 });
  }
  const p = await s.project({ automation: "autopilot" });
  const settings = { "review.agent": "advise", ...(opts.enforce ? { "checks.mode": "enforce", "checks.command": "pnpm test" } : {}), ...(opts.settings ?? {}) };
  expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, settings)).status).toBe(200);
  const t = await s.task(p.id, { title: "Login bauen", body: "" });
  if (opts.main) commitToRemote(s.remote, "main", opts.main);
  if (opts.branch) commitToRemote(s.remote, `quine/${t.id}`, opts.branch, true);
  await s.start();
  await waitFor(() => seen.skills["review"] !== undefined || ((opts.noHostPath || opts.untilBuild) && seen.skills["build"] !== undefined), 30_000, "Review-Agent");
  return { s, t, seen, main: git(s.remote, "rev-parse", "main").trim() };
}

describe("Skills im Worker (Ende zu Ende)", () => {
  it("Standard: all für jede Rolle, Hinweis mit den Namen aus dem Standard-Branch (nicht aus dem PR-Branch)", async () => {
    const { s, seen } = await run({ main: { ...skill("lint"), ...skill("test") }, branch: skill("evil") });
    for (const phase of ["plan", "build", "review"]) expect(seen.skills[phase], phase).toEqual({ mode: "all" });
    const m = messages(s).filter((x) => x.startsWith("Skills:"));
    expect(m).toContain("Skills: lint, test (skills.planner = all)");
    expect(m).toContain("Skills: lint, test (skills.implementer = all)");
    expect(m).toContain("Skills: lint, test (skills.reviewer = all)");
    expect(m.join("\n")).not.toContain("evil");
  });

  it("je Rolle eigene Einstellung: planner none, implementer Liste (mit fehlendem Namen), reviewer Liste nur im PR-Branch vorhanden", async () => {
    const { s, seen } = await run({
      main: { ...skill("lint"), ...skill("test") },
      branch: skill("nur-im-pr"),
      settings: { "skills.planner": "none", "skills.implementer": " test , fehlt,test", "skills.reviewer": "nur-im-pr" },
    });
    expect(seen.skills["plan"]).toEqual({ mode: "none" });
    expect(seen.skills["build"]).toEqual({ mode: "list", names: ["test"] });
    expect(seen.skills["review"]).toEqual({ mode: "none" });
    const m = messages(s);
    expect(m).toContain("Skills: keine; skills.planner = none");
    expect(m).toContain("Skills: test (skills.implementer)");
    expect(m).toContain("Skills: fehlt (skills.implementer) fehlen im Standard-Branch und werden übergangen");
    expect(m).toContain("Skills: nur-im-pr (skills.reviewer) fehlen im Standard-Branch und werden übergangen");
  });

  it("ohne Skills im Standard-Branch: none mit Hinweis", async () => {
    const { s, seen } = await run({ untilBuild: true });
    expect(seen.skills["build"]).toEqual({ mode: "none" });
    expect(messages(s).some((x) => x.startsWith("Skills: im Standard-Branch gibt es keine Skills"))).toBe(true);
  });

  it("ohne Klon auf dem Host: none mit Hinweis (fail closed)", async () => {
    const { s, seen } = await run({ main: skill("lint"), noHostPath: true });
    for (const phase of ["plan", "build"]) expect(seen.skills[phase], phase).toEqual({ mode: "none" });
    expect(messages(s)).toContain("Skills: keine; kein Klon auf dem Host, der Standard-Branch ist nicht lesbar");
  });

  it("SKILLS_REF zeigt bei jedem Lauf auf den Standard-Branch, auch nach der Nachbesserung (der Agent hat die Referenz verbogen)", async () => {
    const { seen, main } = await run({ main: skill("lint"), enforce: true });
    await waitFor(() => seen.builds.length >= 2, 30_000, "Nachbesserung");
    expect(seen.builds).toEqual([{ mode: "all" }, { mode: "all" }]);
    expect(seen.refAtRun).toEqual([main, main]);
  });

  it("liest im Klon auf dem Host mit sicheren Git-Argumenten, nie über den Arbeitsbaum", async () => {
    const { s } = await run({ main: skill("lint") });
    const reads = s.gitCalls.filter((c) => c.args.includes("ls-tree"));
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const c of reads) expect(c.args).toEqual(expect.arrayContaining(["-r", "-z", "--"]));
    for (const c of reads) expect([".claude/skills", ".agents/skills"]).toContain(c.args.at(-1));
  });
});

describe("Skills melden (Abgleich je Projekt)", () => {
  const reports = (s: Stack) => s.calls("/skills").map((r) => r.body as { names: string[]; paths: string[]; sha?: string });
  it("meldet die im Standard-Branch gefundenen Namen, Ordner und den Stand (nie die aus dem PR-Branch)", async () => {
    const { s, main } = await run({ main: { ...skill("lint"), ...skill("test") }, branch: skill("evil") });
    const r = reports(s);
    expect(r.length).toBeGreaterThan(0);
    expect(r[0]).toMatchObject({ names: ["lint", "test"], paths: [".claude/skills", ".agents/skills"], sha: main });
    const seen = await s.quine.projectSkills.get((await s.api<{ id: string }[]>("GET", "/api/projects")).json[0]?.id as string);
    expect(seen?.names).toEqual(["lint", "test"]);
  });
  it.each([404, 500])("Fehler %i beim Melden bricht den Job nicht ab", async (status) => {
    const { s, seen } = await run({ main: skill("lint"), skillsStatus: status });
    expect(seen.skills["review"]).toEqual({ mode: "all" });
    const m = messages(s).filter((x) => x.includes("Meldung an den Server"));
    expect(m.length > 0).toBe(status !== 404);
  });
});

describe("skills.paths: mehrere Ordner", () => {
  const entry = (dir: string, name: string) => `100644 blob abc\t${dir}/${name}/SKILL.md\0`;
  const paths = [".claude/skills", ".agents/skills"];

  it("liest Namen je Ordner", () => {
    expect(skillNamesFromLsTree(entry(".agents/skills", "x") + entry(".claude/skills", "y"), ".agents/skills")).toEqual(["x"]);
  });

  it("der erste Ordner gewinnt bei gleichem Namen, mit Hinweis", () => {
    const r = skillSources(paths, { ".claude/skills": entry(".claude/skills", "a") + entry(".claude/skills", "b"), ".agents/skills": entry(".agents/skills", "a") });
    expect(r.sources).toEqual({ a: ".claude/skills", b: ".claude/skills" });
    expect(r.available).toEqual(["a", "b"]);
    expect(r.notes).toEqual(["a gibt es in .claude/skills und .agents/skills; es gilt .claude/skills"]);
  });

  it("Skills aus Ordnern, die das Plugin nicht bereitstellt, werden gemeldet und übergangen", () => {
    const r = skillSources(paths, { ".claude/skills": entry(".claude/skills", "a"), ".agents/skills": entry(".agents/skills", "c") });
    expect(r.available).toEqual(["a"]);
    expect(r.notes.join()).toContain("c: Das Agent-Plugin stellt Skills nur aus .claude/skills bereit");
  });

  it("geht die Reihenfolge andersherum, verdeckt .agents den gleichnamigen Skill aus .claude", () => {
    const r = skillSources([".agents/skills", ".claude/skills"], { ".claude/skills": entry(".claude/skills", "a"), ".agents/skills": entry(".agents/skills", "a") });
    expect(r.sources.a).toBe(".agents/skills");
    expect(r.available).toEqual([]);
  });

  it("fehlende Skills werden wie bisher übergangen", () => {
    const r = skillSources(paths, { ".claude/skills": entry(".claude/skills", "a") });
    expect(resolveSkills("planner", { mode: "list", names: ["a", "fehlt"] }, r.available)).toMatchObject({ task: { mode: "list", names: ["a"] } });
  });

  it("parseSkillPaths: Standard, gültige Listen, ungültig = leer (fail closed)", () => {
    expect(parseSkillPaths(undefined)).toEqual([".claude/skills", ".agents/skills"]);
    expect(parseSkillPaths(" a/b , c ,a/b")).toEqual(["a/b", "c"]);
    for (const bad of ["", "a,,b", "../x", "a/../b", "/abs", "a b", 5, "a,b,c,d,e,f"]) expect(parseSkillPaths(bad), String(bad)).toEqual([]);
  });
});
