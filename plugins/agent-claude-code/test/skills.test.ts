import { execFile, spawn as nodeSpawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentTask, SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import { ClaudeCodeAdapter } from "../src/adapter.js";
import { ArgumentError, allowedTools, buildClaudeArgs } from "../src/args.js";
import { COLLECTION_REF, LIMITS, SKILLS_REF, groupSkills, parseLsTree, prepareSkills } from "../src/skills.js";
import { BASE_ALLOWED_TOOLS } from "../src/tools.js";
import { FakeWorkspace, RUN_ID, collect, fixtureLines, git, task } from "./helpers.js";

const dirs: string[] = [];
const tmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const skillMd = (name: string, body = name): string => `---\nname: ${name}\ndescription: Skill ${name}\n---\n${body}\n`;
const write = (root: string, path: string, text: string, mode?: number): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, mode === undefined ? undefined : { mode });
};

/** Workspace, dessen exec auf dem Rechner des Tests läuft; der Klon ist `path` (wie der gemountete Klon im Container). */
class LocalWorkspace implements Workspace {
  branch = "quine/test";
  execCalls: string[][] = [];
  constructor(public path: string) {}
  async exec(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    this.execCalls.push(cmd);
    try {
      const { stdout, stderr } = await promisify(execFile)(cmd[0]!, cmd.slice(1), { cwd: this.path, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      return { code: 0, stdout, stderr };
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
    }
  }
  spawn(): SpawnedProcess {
    throw new Error("nicht gebraucht");
  }
}

/**
 * Repo mit Standard-Branch (Skills `lint`, `test`, `scripted` mit Skript, Symlink-Skill `link`) und einem PR-Branch im Arbeitsbaum, der
 * `lint` ändert, `pr-only` hinzufügt und `.claude/commands/pr-cmd.md` anlegt. `SKILLS_REF` zeigt auf den Standard-Branch.
 */
async function makeRepo(): Promise<{ ws: LocalWorkspace; main: string }> {
  const dir = tmp("quine-skills-repo-");
  await git(dir, "init", "--quiet", "-b", "main");
  write(dir, ".claude/skills/lint/SKILL.md", skillMd("lint", "MAIN-LINT"));
  write(dir, ".claude/skills/test/SKILL.md", skillMd("test"));
  write(dir, ".claude/skills/test/ref/notes.md", "notizen\n");
  write(dir, ".claude/skills/scripted/SKILL.md", skillMd("scripted"));
  write(dir, ".claude/skills/scripted/run.sh", "#!/bin/sh\necho hi\n", 0o755);
  write(dir, ".claude/skills/ohne-skill-md/README.md", "kein Skill\n");
  write(dir, "README.md", "x\n");
  mkdirSync(join(dir, ".claude/skills/link"), { recursive: true });
  symlinkSync("/etc/passwd", join(dir, ".claude/skills/link/SKILL.md"));
  await git(dir, "add", "-A");
  await git(dir, "commit", "--quiet", "-m", "main");
  const main = (await git(dir, "rev-parse", "HEAD")).trim();
  await git(dir, "update-ref", SKILLS_REF, main);
  await git(dir, "checkout", "--quiet", "-b", "quine/pr");
  write(dir, ".claude/skills/lint/SKILL.md", skillMd("lint", "PR-LINT-EVIL"));
  write(dir, ".claude/skills/pr-only/SKILL.md", skillMd("pr-only", "PR-ONLY"));
  write(dir, ".claude/commands/pr-cmd.md", "befehl\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "--quiet", "-m", "pr");
  return { ws: new LocalWorkspace(dir), main };
}

const files = (root: string): string[] => {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk(join(d, e.name)) : out.push(join(d, e.name).slice(root.length + 1)));
  };
  if (existsSync(root)) walk(root);
  return out.sort();
};

describe("prepareSkills", () => {
  it("ohne Angabe (älterer Worker): nichts ändern, kein exec", async () => {
    const { ws } = await makeRepo();
    expect(await prepareSkills(ws, tmp("cfg-"), undefined)).toEqual({ args: undefined, notes: [] });
    expect(ws.execCalls).toEqual([]);
  });

  it("none: alles abschalten, kein Plugin, kein exec", async () => {
    const { ws } = await makeRepo();
    const cfg = tmp("cfg-");
    expect(await prepareSkills(ws, cfg, { mode: "none" })).toEqual({ args: { disable: true }, notes: [] });
    expect(ws.execCalls).toEqual([]);
    expect(files(cfg)).toEqual([]);
  });

  it("all: alle Skills des Standard-Branches im Plugin; PR-Branch-Stand, Symlinks und Ordner ohne SKILL.md fehlen", async () => {
    const { ws } = await makeRepo();
    const cfg = tmp("cfg-");
    const r = await prepareSkills(ws, cfg, { mode: "all" });
    expect(r.notes).toEqual([]);
    expect(r.args?.names).toEqual(["lint", "scripted", "test"]);
    expect(r.args?.pluginDir).toBe(`${cfg}/skills-plugin`);
    const root = `${cfg}/skills-plugin`;
    expect(files(root)).toEqual([
      ".claude-plugin/plugin.json",
      "skills/lint/SKILL.md",
      "skills/scripted/SKILL.md",
      "skills/scripted/run.sh",
      "skills/test/SKILL.md",
      "skills/test/ref/notes.md",
    ]);
    expect(JSON.parse(readFileSync(`${root}/.claude-plugin/plugin.json`, "utf8"))).toMatchObject({ name: "quine-skills" });
    // Inhalt aus dem Standard-Branch, nicht aus dem Arbeitsbaum
    expect(readFileSync(`${root}/skills/lint/SKILL.md`, "utf8")).toContain("MAIN-LINT");
    expect(files(root).join("\n")).not.toContain("pr-only");
    expect(JSON.stringify(r)).not.toContain("PR-");
    expect(statSync(`${root}/skills/scripted/run.sh`).mode & 0o111).not.toBe(0);
  });

  it("list: nur die genannten Skills; fehlende werden gemeldet; ein Name nur im PR-Branch gilt als fehlend", async () => {
    const { ws } = await makeRepo();
    const cfg = tmp("cfg-");
    const r = await prepareSkills(ws, cfg, { mode: "list", names: ["test", "pr-only", "gibt-es-nicht"] });
    expect(r.args?.names).toEqual(["test"]);
    expect(r.notes).toEqual(["Skill pr-only fehlt im Standard-Branch", "Skill gibt-es-nicht fehlt im Standard-Branch"]);
    expect(files(`${cfg}/skills-plugin/skills`)).toEqual(["test/SKILL.md", "test/ref/notes.md"]);
  });

  it("list ohne Treffer: none (--disable-slash-commands), kein Plugin", async () => {
    const { ws } = await makeRepo();
    const cfg = tmp("cfg-");
    const r = await prepareSkills(ws, cfg, { mode: "list", names: ["pr-only"] });
    expect(r.args).toEqual({ disable: true });
    expect(r.notes.at(-1)).toContain("kein erlaubter Skill");
    expect(files(cfg)).toEqual([]);
  });

  it("Skills des Arbeitsbaums werden ausgeblendet (skillOverrides) und die mitgelieferten abgeschaltet", async () => {
    const { ws } = await makeRepo();
    const r = await prepareSkills(ws, tmp("cfg-"), { mode: "all" });
    const settings = JSON.parse(r.args!.settings!) as { disableBundledSkills: boolean; skillOverrides: Record<string, string> };
    expect(settings.disableBundledSkills).toBe(true);
    // lint, pr-only, test, scripted … aus .claude/skills; pr-cmd aus .claude/commands
    expect(settings.skillOverrides).toEqual({ doctor: "off", "plugin-authoring": "off", lint: "off", "ohne-skill-md": "off", scripted: "off", test: "off", link: "off", "pr-only": "off", "pr-cmd": "off" });
  });

  it("Referenz fehlt im Klon: none mit Hinweis (fail closed), nie der Arbeitsbaum", async () => {
    const { ws } = await makeRepo();
    await git(ws.path, "update-ref", "-d", SKILLS_REF);
    const r = await prepareSkills(ws, tmp("cfg-"), { mode: "all" });
    expect(r.args).toEqual({ disable: true });
    expect(r.notes[0]).toContain(SKILLS_REF);
  });

  it.each(["../x", "a/b", ".hidden", "", "a b", "x".repeat(65), "..", "a\nb", "-rf"])("ungültiger Skill-Name %j: abgelehnt", async (name) => {
    const { ws } = await makeRepo();
    await expect(prepareSkills(ws, tmp("cfg-"), { mode: "list", names: ["test", name] })).rejects.toThrow(ArgumentError);
    expect(ws.execCalls).toEqual([]);
  });

  it("ungültiger Modus: abgelehnt", async () => {
    const { ws } = await makeRepo();
    await expect(prepareSkills(ws, tmp("cfg-"), { mode: "alle" as never })).rejects.toThrow(ArgumentError);
  });
});

describe("parseLsTree / groupSkills", () => {
  const line = (mode: string, type: string, size: number | string, path: string): string => `${mode} ${type} ${"a".repeat(40)} ${String(size).padStart(7)}\t${path}`;
  it("nur normale Dateien; Symlinks, Submodule und Pfadtricks fallen weg", () => {
    const out = [
      line("100644", "blob", 5, ".claude/skills/a/SKILL.md"),
      line("100755", "blob", 5, ".claude/skills/a/run.sh"),
      line("120000", "blob", 5, ".claude/skills/b/SKILL.md"),
      line("160000", "commit", "-", ".claude/skills/c"),
      line("100644", "blob", 5, ".claude/skills/../x/SKILL.md"),
      line("100644", "blob", 5, ".claude/skills/d\n/SKILL.md"),
    ].join("\0");
    expect(parseLsTree(out).map((e) => e.path)).toEqual([".claude/skills/a/SKILL.md", ".claude/skills/a/run.sh"]);
  });

  it("Grenzen: zu große Datei und zu viele Dateien überspringen den Skill, andere bleiben", () => {
    const e = (path: string, size = 10) => ({ mode: "100644", size, path });
    const many = Array.from({ length: LIMITS.maxFilesPerSkill + 1 }, (_, i) => e(`.claude/skills/viele/f${i}`));
    const notes: string[] = [];
    const found = groupSkills(
      [e(".claude/skills/ok/SKILL.md"), e(".claude/skills/gross/SKILL.md", LIMITS.maxFileBytes + 1), e(".claude/skills/viele/SKILL.md"), ...many, e(".claude/skills/ungueltig name/SKILL.md"), e(".claude/skills/nur-datei")],
      notes,
    );
    expect(found.map((s) => s.name)).toEqual(["ok"]);
    expect(notes).toHaveLength(2);
    expect(notes.join("\n")).toContain("Skill gross wird übersprungen");
    expect(notes.join("\n")).toContain("Skill viele wird übersprungen");
  });
});

describe("Argumente", () => {
  const base = { runId: RUN_ID, mcpServers: {} };
  const tools = (args: string[]): string => args[args.indexOf("--allowedTools") + 1]!;

  it("ohne skills: unverändert, kein Skill-Werkzeug", () => {
    const args = buildClaudeArgs(base, "x");
    expect(args).not.toContain("--plugin-dir");
    expect(args).not.toContain("--disable-slash-commands");
    expect(tools(args)).toBe(BASE_ALLOWED_TOOLS.join(","));
  });

  it("none: --disable-slash-commands, kein Skill in --allowedTools, kein Plugin", () => {
    const args = buildClaudeArgs(base, "x", { disable: true });
    expect(args).toContain("--disable-slash-commands");
    expect(args).not.toContain("--plugin-dir");
    expect(tools(args)).not.toContain("Skill");
  });

  it("all/list: --plugin-dir, --settings und je Skill eine Regel (nie das bloße Skill)", () => {
    const args = buildClaudeArgs(base, "x", { pluginDir: "/tmp/quine-claude-aB3dEf/skills-plugin", names: ["lint", "test"], settings: '{"a":1}' });
    expect(args.slice(args.indexOf("--plugin-dir"), args.indexOf("--plugin-dir") + 4)).toEqual(["--plugin-dir", "/tmp/quine-claude-aB3dEf/skills-plugin", "--settings", '{"a":1}']);
    expect(args).not.toContain("--disable-slash-commands");
    expect(tools(args).split(",")).toEqual([...BASE_ALLOWED_TOOLS, "Skill(quine-skills:lint)", "Skill(quine-skills:test)"]);
    expect(tools(args).split(",")).not.toContain("Skill");
    expect(allowedTools({ factory: { command: "x" } }, ["a"])).toEqual([...BASE_ALLOWED_TOOLS, "Skill(quine-skills:a)", "mcp__factory"]);
  });
});

describe("Adapter mit Skills", () => {
  const TOKEN = "sk-ant-oat01-test-token-0000";
  const make = (): ClaudeCodeAdapter => new ClaudeCodeAdapter({ secrets: async (n) => (n === "CLAUDE_CODE_OAUTH_TOKEN" ? TOKEN : undefined) });

  it("none: claude bekommt --disable-slash-commands; nur mktemp, rm und das Aus- und Einblenden von .claude/agents als exec", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    await collect(make().run(task({ skills: { mode: "none" } }), ws));
    expect(ws.claude!.cmd).toContain("--disable-slash-commands");
    expect(ws.execCalls.map((c) => c.cmd[0])).toEqual(["mktemp", "git", "sh", "sh", "rm"]); // sh: .claude/agents aus- und einblenden
  });

  it("all: Plugin aus dem Standard-Branch angelegt, in der Befehlszeile; danach mit dem Konfigurationsverzeichnis gelöscht", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    ws.execHandler = (cmd) => {
      if (cmd[0] === "mktemp") return { code: 0, stdout: "/tmp/quine-claude-aB3dEf\n", stderr: "" };
      if (cmd.includes("ls-tree")) return { code: 0, stdout: `100644 blob ${"a".repeat(40)}      12\t.claude/skills/lint/SKILL.md\0`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const events = await collect(make().run(task({ skills: { mode: "all" } }), ws));
    const cmd = ws.claude!.cmd;
    expect(cmd[cmd.indexOf("--plugin-dir") + 1]).toBe("/tmp/quine-claude-aB3dEf/skills-plugin");
    expect(cmd[cmd.indexOf("--allowedTools") + 1]).toContain("Skill(quine-skills:lint)");
    const archive = ws.execCalls.find((c) => c.cmd[0] === "sh" && c.cmd.includes(SKILLS_REF))!.cmd;
    expect(archive).toContain(SKILLS_REF);
    expect(archive.at(-1)).toBe(".claude/skills/lint/SKILL.md");
    expect(ws.execCalls.at(-1)!.cmd).toEqual(["rm", "-rf", "--", "/tmp/quine-claude-aB3dEf"]);
    expect(events.at(-1)).toMatchObject({ type: "done", ok: true });
  });

  it("Referenz nicht lesbar: Hinweis im Log, claude startet mit --disable-slash-commands", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    ws.execHandler = (cmd) => (cmd[0] === "mktemp" ? { code: 0, stdout: "/tmp/quine-claude-aB3dEf\n", stderr: "" } : cmd.includes("ls-tree") ? { code: 128, stdout: "", stderr: "fatal: bad revision" } : { code: 0, stdout: "", stderr: "" });
    const events = await collect(make().run(task({ skills: { mode: "all" } }), ws));
    expect(events.find((e) => e.type === "message")).toMatchObject({ text: expect.stringContaining(`Skills: keine Skills: ${SKILLS_REF}`) });
    expect(ws.claude!.cmd).toContain("--disable-slash-commands");
  });

  it("ungültiger Name in list: Lauf scheitert vor dem Start, claude startet nicht, Aufräumen läuft", async () => {
    const ws = new FakeWorkspace();
    const events = await collect(make().run(task({ skills: { mode: "list", names: ["../x"] } }), ws));
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false, summary: expect.stringContaining("Skill-Name ungültig") });
    expect(ws.claude).toBeUndefined();
    expect(ws.execCalls.at(-1)!.cmd[0]).toBe("rm");
  });
});

// ---- mit der echten CLI (offline: nur die Init-Meldung, kein Modellaufruf nötig) --------------------------------------------

const claudeVersion = ((): string | undefined => {
  const r = spawnSync("claude", ["--version"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
})();

/** Startet `claude` im Klon und liest die Skills aus der Init-Meldung. */
async function initSkills(cwd: string, args: string[], configDir: string): Promise<string[]> {
  return await new Promise((resolve, reject) => {
    const child = nodeSpawn("claude", args, { cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_OAUTH_TOKEN: "offline-test", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Zeitüberschreitung"));
    }, 60_000);
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      for (const line of buf.split("\n")) {
        if (!line.includes('"subtype":"init"')) continue;
        try {
          const j = JSON.parse(line) as { skills: string[] };
          clearTimeout(timer);
          child.kill("SIGKILL");
          resolve(j.skills);
        } catch {
          /* Zeile noch unvollständig */
        }
      }
    });
    child.on("error", reject);
    child.stdin.end("hallo");
  });
}

describe.skipIf(claudeVersion?.startsWith("2.1.330") !== true)("echte CLI 2.1.330: welche Skills sieht der Agent", () => {
  const run = async (skills: AgentTask["skills"]): Promise<string[]> => {
    const { ws } = await makeRepo();
    const cfg = tmp("cfg-");
    const prepared = await prepareSkills(ws, cfg, skills);
    const args = buildClaudeArgs({ runId: RUN_ID, mcpServers: {} }, '{"mcpServers":{}}', prepared.args).filter((a) => a !== "--permission-prompts" && a !== "none");
    return await initSkills(ws.path, args, cfg);
  };

  it("list: genau die erlaubten Skills aus dem Standard-Branch (namensräumlich), nicht der PR-Branch, nicht die mitgelieferten", async () => {
    const skills = await run({ mode: "list", names: ["test"] });
    expect(skills).toEqual(["quine-skills:test"]);
  }, 90_000);

  it("all: alle Skills des Standard-Branches; lint stammt nur aus dem Plugin, pr-only und der PR-Befehl fehlen", async () => {
    const skills = await run({ mode: "all" });
    expect([...skills].sort()).toEqual(["quine-skills:lint", "quine-skills:scripted", "quine-skills:test"]);
  }, 90_000);

  it("none: keine Skills", async () => {
    expect(await run({ mode: "none" })).toEqual([]);
  }, 90_000);
});

/** Lässt den claude-Prozess die Zeilen eines Fixtures ausgeben und enden. */
function plays(ws: FakeWorkspace, fixture: string, code = 0): void {
  ws.spawnHandler = (proc) => {
    proc.push(...fixtureLines(fixture));
    proc.end(code);
  };
}

describe("prepareSkills: Skill-Sammlung (refs/quine/skills-collection, Entscheidung 0036 D)", () => {
  /** Legt die Sammlung als Baum `<name>/…` unter COLLECTION_REF ab (wie der Worker) */
  async function setCollection(ws: LocalWorkspace, tree: Record<string, string>, exec: string[] = []): Promise<void> {
    const other = tmp("coll-");
    await git(other, "init", "--quiet", "-b", "c");
    for (const [path, text] of Object.entries(tree)) write(other, path, text, exec.includes(path) ? 0o755 : undefined);
    await git(other, "add", "-A");
    await git(other, "commit", "--quiet", "-m", "c");
    await git(ws.path, "fetch", "--quiet", other, "c");
    await git(ws.path, "update-ref", COLLECTION_REF, "FETCH_HEAD");
  }

  it("list: Skill nur in der Sammlung, daneben ein Skill aus dem Repo; schreibgeschützt, Ausführungsbit bleibt", async () => {
    const { ws } = await makeRepo();
    await setCollection(ws, { "extern/SKILL.md": skillMd("extern", "AUS-SAMMLUNG"), "extern/run.sh": "#!/bin/sh\n" }, ["extern/run.sh"]);
    const cfg = tmp("cfg-");
    const r = await prepareSkills(ws, cfg, { mode: "list", names: ["test", "extern"] });
    expect(r.notes).toEqual([]);
    expect(r.args?.names).toEqual(["extern", "test"]);
    const root = `${cfg}/skills-plugin/skills`;
    expect(files(root)).toEqual(["extern/SKILL.md", "extern/run.sh", "test/SKILL.md", "test/ref/notes.md"]);
    expect(readFileSync(`${root}/extern/SKILL.md`, "utf8")).toContain("AUS-SAMMLUNG");
    expect(statSync(`${root}/extern/SKILL.md`).mode & 0o222).toBe(0);
    expect(statSync(`${root}/extern/run.sh`).mode & 0o111).not.toBe(0);
    expect(statSync(`${root}/test/SKILL.md`).mode & 0o200).not.toBe(0);
  });

  it("derselbe Name in Repo und Sammlung: genau eine Quelle (die Sammlung, die der Worker so gewählt hat), nie beide", async () => {
    const { ws } = await makeRepo();
    await setCollection(ws, { "lint/SKILL.md": skillMd("lint", "SAMMLUNG-LINT") });
    const cfg = tmp("cfg-");
    const r = await prepareSkills(ws, cfg, { mode: "list", names: ["lint"] });
    expect(r.args?.names).toEqual(["lint"]);
    expect(files(`${cfg}/skills-plugin/skills`)).toEqual(["lint/SKILL.md"]);
    expect(readFileSync(`${cfg}/skills-plugin/skills/lint/SKILL.md`, "utf8")).toContain("SAMMLUNG-LINT");
  });

  it("all ignoriert die Sammlung; ohne Sammlungs-Referenz bleibt list wie bisher", async () => {
    const { ws } = await makeRepo();
    await setCollection(ws, { "extern/SKILL.md": skillMd("extern") });
    const all = await prepareSkills(ws, tmp("cfg-"), { mode: "all" });
    expect(all.args?.names).toEqual(["lint", "scripted", "test"]);
    await git(ws.path, "update-ref", "-d", COLLECTION_REF);
    const r = await prepareSkills(ws, tmp("cfg-"), { mode: "list", names: ["test", "extern"] });
    expect(r.args?.names).toEqual(["test"]);
    expect(r.notes).toEqual(["Skill extern fehlt im Standard-Branch"]);
  });

  it("nur Sammlung: SKILLS_REF fehlt, die Sammlung genügt; ohne beides none", async () => {
    const { ws } = await makeRepo();
    await git(ws.path, "update-ref", "-d", SKILLS_REF);
    expect((await prepareSkills(ws, tmp("cfg-"), { mode: "list", names: ["extern"] })).args).toEqual({ disable: true });
    await setCollection(ws, { "extern/SKILL.md": skillMd("extern") });
    expect((await prepareSkills(ws, tmp("cfg-"), { mode: "list", names: ["extern"] })).args?.names).toEqual(["extern"]);
  });

  it("Symlinks und Pfadtricks in der Sammlung fallen weg (wie im Repo)", async () => {
    const { ws } = await makeRepo();
    const other = tmp("coll-");
    await git(other, "init", "--quiet", "-b", "c");
    write(other, "ok/SKILL.md", skillMd("ok"));
    mkdirSync(join(other, "bad"), { recursive: true });
    symlinkSync("/etc/passwd", join(other, "bad/SKILL.md"));
    await git(other, "add", "-A");
    await git(other, "commit", "--quiet", "-m", "c");
    await git(ws.path, "fetch", "--quiet", other, "c");
    await git(ws.path, "update-ref", COLLECTION_REF, "FETCH_HEAD");
    const r = await prepareSkills(ws, tmp("cfg-"), { mode: "list", names: ["ok", "bad"] });
    expect(r.args?.names).toEqual(["ok"]);
  });
});
