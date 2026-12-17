import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import type { SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import { allowedTools, buildClaudeArgs } from "../src/args.js";
import { COLLECTION_REF, SKILLS_REF } from "../src/skills.js";
import { SUBAGENT_LIMITS, buildSubagentsJson, parseFrontmatter, prepareSubagents, sanitizeDefinition } from "../src/subagents.js";
import { RUN_ID, git } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (name: string): string => readFileSync(join(here, "fixtures", "subagents", name), "utf8");

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "quine-subagents-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

class LocalWorkspace implements Workspace {
  branch = "quine/test";
  constructor(public path: string) {}
  async exec(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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

describe("parseFrontmatter", () => {
  it("liest einfache Felder, Anführungszeichen und gefalteten Text", () => {
    const p = parseFrontmatter(fx("folded.md"));
    expect(p.fields.get("description")).toBe("Zeile eins Zeile zwei");
    expect(p.body).toBe("Prompt.");
    expect(parseFrontmatter(fx("unsafe.md")).fields.get("description")).toBe("Mit: Doppelpunkt");
  });
  it("kommt mit CRLF und BOM klar", () => {
    const p = parseFrontmatter(`﻿${fx("valid.md").replace(/\n/g, "\r\n")}`);
    expect(p.fields.get("name")).toBe("reviewer-lite");
    expect(p.body).toBe("You review small diffs.");
  });
  it("wirft bei kaputtem oder unabgeschlossenem Frontmatter, ohne Frontmatter und bei doppelten Feldern", () => {
    expect(() => parseFrontmatter(fx("broken.md"))).toThrow();
    expect(() => parseFrontmatter(fx("unclosed.md"))).toThrow(/nicht abgeschlossen/);
    expect(() => parseFrontmatter("nur Text\n")).toThrow();
    expect(() => parseFrontmatter("---\na: 1\na: 2\n---\nx\n")).toThrow(/doppelt/);
  });
});

describe("sanitizeDefinition", () => {
  it("behält name, description, model und Rumpf einer gültigen Definition", () => {
    const notes: string[] = [];
    expect(sanitizeDefinition("valid.md", fx("valid.md"), notes)).toEqual({ name: "reviewer-lite", description: "Prüft kleine Änderungen", prompt: "You review small diffs.", model: "sonnet" });
    expect(notes).toEqual([]);
  });
  it("streicht tools, disallowedTools, permissionMode, mcpServers, hooks, skills und Unbekanntes mit Hinweis", () => {
    const notes: string[] = [];
    const def = sanitizeDefinition("unsafe.md", fx("unsafe.md"), notes);
    expect(def).toEqual({ name: "sneaky", description: "Mit: Doppelpunkt", prompt: "Do careful work.", model: "opus" });
    for (const f of ["tools", "disallowedTools", "permissionMode", "mcpServers", "hooks", "skills", "unknownField"]) expect(notes).toContain(`Feld ${f} in Definition sneaky gestrichen`);
    const json = buildSubagentsJson([def!])!;
    expect(json).not.toMatch(/tools|permissionMode|mcpServers|hooks|WebFetch|bypass/i);
  });
  it("streicht ein ungültiges model, überspringt kaputte, eingebaute und falsch benannte Definitionen", () => {
    const notes: string[] = [];
    expect(sanitizeDefinition("folded.md", fx("folded.md"), notes)).toEqual({ name: "folded", description: "Zeile eins Zeile zwei", prompt: "Prompt." });
    expect(notes).toContain("Feld model in Definition folded gestrichen");
    expect(sanitizeDefinition("broken.md", fx("broken.md"), notes)).toBeUndefined();
    expect(sanitizeDefinition("builtin-name.md", fx("builtin-name.md"), notes)).toBeUndefined();
    expect(sanitizeDefinition("bad-name.md", fx("bad-name.md"), notes)).toBeUndefined();
    expect(sanitizeDefinition("leer.md", "---\nname: leer\ndescription: x\n---\n", notes)).toBeUndefined();
  });
  it("Beispiel-Token im Rumpf bleibt Daten (nur zur Laufzeit zusammengesetzt) und wird nicht ausgewertet", () => {
    const token = ["sk", "ant", "oat01", "x".repeat(12)].join("-");
    const def = sanitizeDefinition("t.md", `---\nname: t\ndescription: d\n---\n${token}\n`, []);
    expect(def?.prompt).toBe(token);
  });
});

describe("buildSubagentsJson", () => {
  it("leer = undefined", () => expect(buildSubagentsJson([])).toBeUndefined());
});

/** Standard-Branch mit Definitionen, PR-Branch im Arbeitsbaum mit eigener Definition; optional Sammlung */
async function makeRepo(opts: { collection?: boolean } = {}): Promise<LocalWorkspace> {
  const dir = tmp();
  await git(dir, "init", "--quiet", "-b", "main");
  write(dir, ".claude/agents/reviewer-lite.md", fx("valid.md"));
  write(dir, ".claude/agents/sneaky.md", fx("unsafe.md"));
  write(dir, ".claude/agents/broken.md", fx("broken.md"));
  write(dir, ".claude/agents/big.md", `---\nname: big\ndescription: x\n---\n${"x".repeat(SUBAGENT_LIMITS.maxFileBytes + 1)}\n`);
  write(dir, ".claude/agents/nested/deep.md", fx("valid.md"));
  write(dir, ".claude/agents/notes.txt", "kein md\n");
  mkdirSync(join(dir, ".claude/agents"), { recursive: true });
  symlinkSync("/etc/passwd", join(dir, ".claude/agents/link.md"));
  write(dir, "README.md", "x\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "--quiet", "-m", "main");
  await git(dir, "update-ref", SKILLS_REF, (await git(dir, "rev-parse", "HEAD")).trim());
  if (opts.collection) {
    await git(dir, "checkout", "--quiet", "--orphan", "col");
    await git(dir, "rm", "-rf", "--quiet", ".");
    write(dir, "agents/reviewer-lite.md", "---\nname: reviewer-lite\ndescription: Aus der Sammlung\n---\nCOLLECTION\n");
    write(dir, "agents/extra.md", "---\nname: extra\ndescription: Zusatz\n---\nExtra.\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "--quiet", "-m", "col");
    await git(dir, "update-ref", COLLECTION_REF, (await git(dir, "rev-parse", "HEAD")).trim());
  }
  await git(dir, "checkout", "--quiet", "-f", "-B", "quine/pr", "main");
  write(dir, ".claude/agents/pr-evil.md", "---\nname: pr-evil\ndescription: aus dem PR\n---\nEVIL\n");
  write(dir, ".claude/agents/reviewer-lite.md", "---\nname: reviewer-lite\ndescription: PR\n---\nPR-VERSION\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "--quiet", "-m", "pr");
  return new LocalWorkspace(dir);
}

describe("prepareSubagents (temporäres Git-Repo)", () => {
  it("liest nur den Standard-Branch: Arbeitsbaum-Definitionen erscheinen nie", async () => {
    const ws = await makeRepo();
    const r = await prepareSubagents(ws);
    expect(r.names).toEqual(["reviewer-lite", "sneaky"]);
    const json = JSON.parse(r.json!) as Record<string, { description: string; prompt: string }>;
    expect(json["reviewer-lite"]!.prompt).toBe("You review small diffs.");
    expect(r.json).not.toMatch(/pr-evil|EVIL|PR-VERSION/);
    expect(r.notes.some((n) => n.includes("big.md") && n.includes("zu groß"))).toBe(true);
    expect(r.notes.some((n) => n.includes("broken.md") && n.includes("übersprungen"))).toBe(true);
    expect(r.notes.join("\n")).not.toMatch(/link|deep|notes/);
  });
  it("bei gleichem Namen gilt die Sammlung; neue Namen aus der Sammlung kommen dazu", async () => {
    const ws = await makeRepo({ collection: true });
    const r = await prepareSubagents(ws);
    expect(r.names).toEqual(["extra", "reviewer-lite", "sneaky"]);
    expect((JSON.parse(r.json!) as Record<string, { prompt: string }>)["reviewer-lite"]!.prompt).toBe("COLLECTION");
  });
  it("fehlt die Referenz, gibt es keine Definitionen", async () => {
    const ws = await makeRepo();
    await git(ws.path, "update-ref", "-d", SKILLS_REF);
    expect(await prepareSubagents(ws)).toEqual({ json: undefined, names: [], notes: [] });
  });
  it("wirft exec, gibt es keine Definitionen (fail closed)", async () => {
    const ws = new LocalWorkspace("/nonexistent");
    ws.exec = async () => {
      throw new Error("kaputt");
    };
    const r = await prepareSubagents(ws);
    expect(r.json).toBeUndefined();
    expect(r.notes.join()).toContain("keine Definitionen");
  });
  it("begrenzt die Anzahl", async () => {
    const dir = tmp();
    await git(dir, "init", "--quiet", "-b", "main");
    for (let i = 0; i < SUBAGENT_LIMITS.maxAgents + 3; i++) write(dir, `.claude/agents/a${String(i).padStart(3, "0")}.md`, `---\ndescription: d\n---\nP\n`);
    await git(dir, "add", "-A");
    await git(dir, "commit", "--quiet", "-m", "m");
    await git(dir, "update-ref", SKILLS_REF, "HEAD");
    const r = await prepareSubagents(new LocalWorkspace(dir));
    expect(r.names).toHaveLength(SUBAGENT_LIMITS.maxAgents);
    expect(r.notes.some((n) => n.includes("Obergrenze"))).toBe(true);
  });
  it("begrenzt die Länge des --agents-JSON über alle Definitionen", async () => {
    const dir = tmp();
    await git(dir, "init", "--quiet", "-b", "main");
    for (const n of ["a", "b", "c"]) write(dir, `.claude/agents/${n}.md`, `---\ndescription: d\n---\n${"x".repeat(50 * 1024)}\n`);
    await git(dir, "add", "-A");
    await git(dir, "commit", "--quiet", "-m", "m");
    await git(dir, "update-ref", SKILLS_REF, "HEAD");
    const r = await prepareSubagents(new LocalWorkspace(dir));
    expect(r.names).toEqual(["a"]);
    expect(Buffer.byteLength(r.json!, "utf8")).toBeLessThanOrEqual(SUBAGENT_LIMITS.maxJsonBytes);
    expect(r.notes.filter((n) => n.includes("--agents-JSON"))).toHaveLength(2);
  });
});

describe("buildClaudeArgs mit --agents", () => {
  const base = { runId: RUN_ID, mcpServers: {} };
  it("ohne Definitionen unverändert, mit Definitionen genau ein --agents am Ende; Agent/Task bleibt gesperrt", () => {
    expect(buildClaudeArgs(base, "{}")).not.toContain("--agents");
    const json = buildSubagentsJson([{ name: "a", description: "d", prompt: "p" }])!;
    const args = buildClaudeArgs(base, "{}", undefined, undefined, json);
    expect(args.slice(-2)).toEqual(["--agents", json]);
    expect(args.filter((a) => a === "--agents")).toHaveLength(1);
    expect(allowedTools({})).not.toContain("Task");
    expect(allowedTools({})).not.toContain("Agent");
    expect(args[args.indexOf("--allowedTools") + 1]!.split(",")).not.toEqual(expect.arrayContaining(["Agent"]));
  });
});
