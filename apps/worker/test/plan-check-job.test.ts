import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { cloneOf, createStack, fakeSandbox, fakeScm, git, tempDir, waitFor, type Stack } from "./stack.js";

const PLAN = JSON.stringify({ summary: "Plan", steps: ["Funktion bauen", "Doku anpassen"], files: [], tests: ["Test für die Funktion"], risks: [] });

type Entry = { item: string; status: "done" | "skipped"; where?: string[]; reason?: string };
const FULL: Entry[] = [
  { item: "S1", status: "done", where: ["src/a.ts"] },
  { item: "S2", status: "done", where: ["docs/a.md"] },
  { item: "T1", status: "done", where: ["test/a.test.ts"] },
];

const write = (dir: string, rel: string, content: string): void => {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};

interface Script {
  /** je Build-Lauf (0 = erster, 1 = zweiter Durchgang): Dateien schreiben */
  pass: (n: number, dir: string, task: AgentTask) => void;
  /** Lauf n meldet `ok: false` */
  fail?: (n: number) => boolean;
  /** Lauf n wirft nach dem Schreiben eine Exception */
  throws?: (n: number) => boolean;
}

/** Fake-Agent: Plan-Lauf schreibt den Plan; jeder Build-Lauf ruft `pass` mit seiner Nummer auf und merkt sich den Prompt */
function agentOf(script: Script, prompts: string[], order: string[] = []): { script: (task: AgentTask, ws: Workspace) => AsyncGenerator<AgentEvent> } {
  let n = 0;
  return {
    script: async function* (task, ws) {
      if (task.phase === "plan") {
        fakeSandbox().planFile = PLAN;
        yield { type: "done", ok: true, summary: "Plan geschrieben" };
        return;
      }
      fakeSandbox().planFile = undefined; // sonst liefert die Fake-Sandbox den Plan für jedes `cat`
      prompts.push(task.prompt);
      order.push("agent");
      const nr = n++;
      script.pass(nr, cloneOf(ws), task);
      if (script.throws?.(nr) === true) throw new Error("Agent abgestürzt");
      yield script.fail?.(nr) === true ? { type: "done", ok: false, summary: "Abbruch" } : { type: "done", ok: true, summary: "Umgesetzt" };
    },
  };
}
const writeList = (dir: string, entries: Entry[]): void => write(dir, ".quine/plan-check.json", JSON.stringify(entries));
const writeCode = (dir: string): void => {
  write(dir, "src/a.ts", "a\n");
  write(dir, "docs/a.md", "doc\n");
  write(dir, "test/a.test.ts", "t\n");
};

async function run(s: Stack, settings: Record<string, unknown>): Promise<{ id: string; status: string }> {
  const p = await s.project({ automation: "autopilot" });
  if (Object.keys(settings).length > 0) expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, settings)).status).toBe(200);
  const t = await s.task(p.id, { title: "Bauen" });
  await s.start();
  const status = await waitFor(async () => {
    const st = (await s.getTask(t.id)).status;
    return st === "in-review" || st === "failed" ? st : false;
  }, 15_000, "Aufgabe in Prüfung oder fehlgeschlagen");
  return { id: t.id, status };
}

type Reported = { planCheck?: { items: Entry[]; gaps: string[] }; push?: unknown };
const completed = (s: Stack): Reported => (s.calls("/complete").at(-1)?.body as { result: Reported }).result;
const prBody = (s: Stack): string => (s.scm.calls.find((c) => c.method === "openPullRequest")?.["input"] as { body: string }).body;

describe("Job: Plan-Abgleich vor dem Push (build.planCheck)", () => {
  it("an, Liste vollständig: kein zweiter Durchgang, Abschnitt im PR-Text, Datei nicht im Commit", async () => {
    const prompts: string[] = [];
    const s = await createStack({ agent: agentOf({ pass: (_n, dir) => { writeCode(dir); writeList(dir, FULL); } }, prompts) });
    const t = await run(s, { "build.planCheck": "on" });
    expect(t.status).toBe("in-review");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("/workspace/.quine/plan-check.json");
    expect(prompts[0]).toContain("S1: Funktion bauen");
    expect(prompts[0]).toContain("T1: Test für die Funktion");
    const result = completed(s);
    expect(result.planCheck?.gaps).toEqual([]);
    expect(result.planCheck?.items.map((i) => i.item)).toEqual(["S1", "S2", "T1"]);
    const body = prBody(s);
    expect(body).toContain("## Plan-Abgleich");
    expect(body).toContain("**S1** Funktion bauen");
    expect(body).toContain("Keine offenen Lücken");
    expect(git(s.remote, "ls-tree", "-r", "--name-only", `quine/${t.id}`)).not.toContain(".quine");
  });

  it("an, Liste fehlt: genau ein zweiter Durchgang mit den Lücken, danach Push; Rest-Lücken im PR-Text", async () => {
    const prompts: string[] = [];
    const s = await createStack({ agent: agentOf({ pass: (_n, dir) => writeCode(dir) }, prompts) });
    const t = await run(s, { "build.planCheck": "on" });
    expect(t.status).toBe("in-review");
    expect(prompts).toHaveLength(2); // kein dritter Durchgang
    expect(prompts[1]).toContain("PLAN-GAPS");
    expect(prompts[1]).toContain("S2: no valid list");
    expect(prompts[1]).toContain("S2: Doku anpassen"); // der Prompt nennt die Punkte selbst
    const result = completed(s);
    expect(result.push).toBeDefined();
    expect(result.planCheck?.gaps).toHaveLength(3);
    expect(result.planCheck?.gaps[0]).toContain("S1");
    const body = prBody(s);
    expect(body).toContain("## Plan-Abgleich");
    expect(body).toContain("Offene Lücken");
  });

  it("an, Planschritt fehlt: der zweite Durchgang holt ihn nach, keine Rest-Lücken", async () => {
    const prompts: string[] = [];
    const s = await createStack({
      agent: agentOf(
        {
          pass: (n, dir) => {
            writeCode(dir);
            writeList(dir, n === 0 ? FULL.filter((e) => e.item !== "S2") : FULL);
          },
        },
        prompts,
      ),
    });
    const t = await run(s, { "build.planCheck": "on" });
    expect(t.status).toBe("in-review");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("S2: no entry in the list");
    expect(prompts[1]).not.toContain("S1: no entry");
    expect(completed(s).planCheck?.gaps).toEqual([]);
  });

  it("an, skipped ohne Begründung und where außerhalb des Diffs sind Lücken", async () => {
    const prompts: string[] = [];
    const s = await createStack({
      agent: agentOf(
        {
          pass: (_n, dir) => {
            writeCode(dir);
            writeList(dir, [{ item: "S1", status: "done", where: ["src/gibt-es-nicht.ts"] }, { item: "S2", status: "skipped" }, { item: "T1", status: "done", where: ["./test/a.test.ts"] }]);
          },
        },
        prompts,
      ),
    });
    const t = await run(s, { "build.planCheck": "on" });
    expect(t.status).toBe("in-review");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("S1: named file(s) not in the diff");
    expect(prompts[1]).toContain("S2: skipped without a reason");
    expect(prompts[1]).not.toContain("T1:");
    const gaps = completed(s).planCheck?.gaps ?? [];
    expect(gaps).toHaveLength(2);
  });

  it("an, ungültiges JSON: wie „Liste fehlt“, kein Absturz, Push erfolgt", async () => {
    const prompts: string[] = [];
    const s = await createStack({ agent: agentOf({ pass: (_n, dir) => { writeCode(dir); write(dir, ".quine/plan-check.json", "{kaputt"); } }, prompts) });
    const t = await run(s, { "build.planCheck": "on" });
    expect(t.status).toBe("in-review");
    expect(prompts).toHaveLength(2);
    expect(completed(s).planCheck?.gaps).toHaveLength(3);
  });

  it("an mit checks.mode = enforce: Der Abgleich läuft vor der erzwungenen Prüfung, die den Stand nach dem zweiten Durchgang sieht", async () => {
    const order: string[] = [];
    const prompts: string[] = [];
    const s = await createStack({
      agent: agentOf({ pass: (n, dir) => { writeCode(dir); if (n === 1) { write(dir, "src/b.ts", "b\n"); writeList(dir, FULL); } } }, prompts, order),
      sandbox: { checks: () => { order.push("check"); return { code: 0 }; } },
    });
    const t = await run(s, { "build.planCheck": "on", "checks.mode": "enforce", "checks.command": "true" });
    expect(t.status).toBe("in-review");
    expect(order).toEqual(["agent", "agent", "check"]);
  });

  it("an, zweiter Durchgang scheitert (ok=false): Lauf gemeldet als gescheitert, kein Push mit halbem Stand", async () => {
    const prompts: string[] = [];
    const s = await createStack({ agent: agentOf({ pass: (n, dir) => { writeCode(dir); if (n === 1) write(dir, "src/halb.ts", "halb\n"); }, fail: (n) => n === 1 }, prompts) });
    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "build.planCheck": "on" })).status).toBe(200);
    await s.task(p.id, { title: "Bauen" });
    await s.start();
    await waitFor(() => s.calls("/fail").length > 0 || undefined, 15_000, "Fehlschlag gemeldet");
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts[1]).toContain("PLAN-GAPS");
    expect((s.calls("/fail")[0]?.body as { error: string }).error).toBe("Abbruch");
    expect(s.calls("/complete").some((c) => (c.body as { result?: Reported }).result?.push !== undefined)).toBe(false);
    expect(git(s.remote, "branch", "--list", "quine/*").trim()).toBe("");
  });

  it("an, zweiter Durchgang wirft (ohne enforce): Lauf gescheitert, kein Push, kein Branch", async () => {
    const prompts: string[] = [];
    const s = await createStack({ agent: agentOf({ pass: (n, dir) => { writeCode(dir); if (n === 1) write(dir, ".quine/plan-check.json", "{halb"); }, throws: (n) => n === 1 }, prompts) });
    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "build.planCheck": "on" })).status).toBe(200);
    await s.task(p.id, { title: "Bauen" });
    await s.start();
    await waitFor(() => s.calls("/fail").length > 0 || undefined, 15_000, "Fehlschlag gemeldet");
    expect(prompts.length).toBe(2);
    expect(prompts[1]).toContain("PLAN-GAPS");
    expect(s.calls("/complete").some((c) => (c.body as { result?: Reported }).result?.push !== undefined)).toBe(false);
    expect(git(s.remote, "branch", "--list", "quine/*").trim()).toBe("");
  });

  it("an: ein späterer Konfliktlauf bekommt weder Anweisung noch Ergebnisfeld", async () => {
    const prompts: string[] = [];
    const s = await createStack({ scmChecks: true, agent: agentOf({ pass: (n, dir) => { if (n === 0) { writeCode(dir); writeList(dir, FULL); } } }, prompts) });
    const t = await run(s, { "build.planCheck": "on" });
    expect(t.status).toBe("in-review");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("plan-check.json");
    const headSha = git(s.remote, "rev-parse", `refs/heads/quine/${t.id}`).trim();
    const seed = join(tempDir("quine-plancheck-seed-"), "seed");
    git(".", "clone", "--quiet", s.remote, seed);
    write(seed, "haupt.txt", "haupt\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Haupt");
    git(seed, "push", "--quiet", "origin", "main");
    fakeScm().checks = { 1: { headSha, runs: [] } };
    fakeScm().mergeable = { 1: false };
    await s.quine.pullRequests.pollOnce();
    await waitFor(() => s.calls("/complete").length >= 3 || undefined, 20_000, "Konfliktlauf");
    for (const p of prompts.slice(1)) expect(p).not.toContain("plan-check.json");
    expect(prompts.length).toBeLessThanOrEqual(2);
    expect((s.calls("/complete").at(-1)?.body as { result: Reported }).result.planCheck).toBeUndefined();
  });

  it("aus (Standard): Prompt und Ablauf unverändert, kein Ergebnisfeld, kein Abschnitt", async () => {
    const prompts: string[] = [];
    const s = await createStack({ agent: agentOf({ pass: (_n, dir) => writeCode(dir) }, prompts) });
    const t = await run(s, {});
    expect(t.status).toBe("in-review");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("plan-check.json");
    expect(completed(s).planCheck).toBeUndefined();
    expect(prBody(s)).not.toContain("Plan-Abgleich");
  });

  it("an: der spätere review-Job bekommt die Liste (entschärft) im Review-Prompt", async () => {
    const prompts: string[] = [];
    const reviewPrompts: string[] = [];
    const base = agentOf({ pass: (_n, dir) => { writeCode(dir); writeList(dir, FULL); } }, prompts);
    const s = await createStack({
      agent: {
        script: async function* (task, ws) {
          if (task.phase === "review") {
            reviewPrompts.push(task.prompt);
            yield { type: "done", ok: true, summary: "Review" };
            return;
          }
          yield* base.script(task, ws);
        },
      },
    });
    const t = await run(s, { "build.planCheck": "on", "review.agent": "advise" });
    expect(t.status).toBe("in-review");
    await waitFor(() => reviewPrompts.length > 0, 15_000, "Review-Job");
    expect(reviewPrompts[0]).toContain("PLAN-CHECK");
    expect(reviewPrompts[0]).toContain("- S1 [done] Funktion bauen | files: src/a.ts");
  });
});
