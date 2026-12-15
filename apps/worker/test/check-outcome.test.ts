import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { CHECK_OUTCOME_NOTE, planPrompt, planReviewPrompt, planSchema } from "../src/prompts.js";
import { cloneOf, createStack, fakeSandbox, fakeScm, git, makeRemote, waitFor, type Stack } from "./stack.js";

/** Prüfaufgabe ohne Änderung: Plan mit `outcome: "check"` */

const CHECK_PLAN = { summary: "Prüfen, ob X reicht", steps: ["prüfen", "Ticket mit Begründung schließen"], files: [], tests: [], risks: [], outcome: "check" };
const NORMAL_PLAN = { summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] };

function agentWith(plan: Record<string, unknown>, mutate?: (dir: string, task: AgentTask) => void): { script: (task: AgentTask, ws: Workspace) => AsyncGenerator<AgentEvent> } {
  return {
    script: async function* (task, ws) {
      if (task.phase === "plan") {
        fakeSandbox().planFile = JSON.stringify(plan);
        yield { type: "done", ok: true, summary: "Plan geschrieben" };
        return;
      }
      mutate?.(cloneOf(ws), task);
      yield { type: "done", ok: true, summary: "X reicht, nichts zu ändern" };
    },
  };
}

async function run(s: Stack): Promise<{ id: string; status: string }> {
  const p = await s.project({ automation: "autopilot" });
  const t = await s.task(p.id, { title: "Prüfen" });
  await s.start();
  const status = await waitFor(async () => {
    const st = (await s.getTask(t.id)).status;
    return st === "in-review" || st === "failed" || st === "done" ? st : false;
  }, 20_000, "Aufgabe beendet");
  return { id: t.id, status };
}
const messages = (s: Stack): string[] =>
  s.calls("/events").flatMap((r) => {
    const body = r.body as AgentEvent | AgentEvent[] | { events: AgentEvent[] };
    const list = Array.isArray(body) ? body : "events" in body ? body.events : [body];
    return list.flatMap((e) => (e.type === "message" ? [e.text] : []));
  });
const failMessages = (s: Stack): string[] => s.calls("/fail").map((r) => (r.body as { error: string }).error);
const completeBody = (s: Stack): { result: { push?: unknown; pushes?: unknown; checkOutcome?: boolean; summary?: string } } => s.calls("/complete").at(-1)?.body as never;

describe("Job: Prüfaufgabe ohne Änderung", () => {
  it("Prüfplan, keine Änderung ⇒ checkOutcome statt Fehlschlag: done, kein Push, kein PR", async () => {
    const s = await createStack({ agent: agentWith(CHECK_PLAN) });
    const t = await run(s);
    expect(t.status).toBe("done");
    expect(completeBody(s).result.checkOutcome).toBe(true);
    expect(completeBody(s).result.push).toBeUndefined();
    expect(completeBody(s).result.summary).toBe("X reicht, nichts zu ändern");
    expect(failMessages(s)).toEqual([]);
    expect(s.scm.calls.filter((c) => c.method === "openPullRequest")).toEqual([]);
    expect(messages(s)).toContain("Prüfaufgabe: keine Änderung nötig");
    expect(git(s.remote, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean)).toEqual(["refs/heads/main"]);
  });

  it("normaler Plan, keine Änderung ⇒ weiter failed „Der Build hat keine Dateien geändert“", async () => {
    const s = await createStack({ agent: agentWith(NORMAL_PLAN) });
    const t = await run(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toBe("Der Build hat keine Dateien geändert");
    expect(s.calls("/complete").filter((c) => "checkOutcome" in ((c.body as { result: object }).result))).toEqual([]);
  });

  it("Prüfplan mit Änderung ⇒ Push und PR wie bisher, kein checkOutcome", async () => {
    const s = await createStack({
      agent: agentWith(CHECK_PLAN, (dir) => {
        mkdirSync(join(dir, "src"), { recursive: true });
        writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
      }),
    });
    const t = await run(s);
    expect(t.status).toBe("in-review");
    expect(completeBody(s).result.checkOutcome).toBeUndefined();
    expect(s.scm.calls.filter((c) => c.method === "openPullRequest")).toHaveLength(1);
  });

  it("Prüfplan, nur Änderungen unter .quine/ ⇒ gilt als keine Änderung (Prüfergebnis)", async () => {
    const s = await createStack({
      agent: agentWith(CHECK_PLAN, (dir) => {
        mkdirSync(join(dir, ".quine"), { recursive: true });
        writeFileSync(join(dir, ".quine/notiz.md"), "x\n");
      }),
    });
    expect((await run(s)).status).toBe("done");
  });
});

describe("Job: Prüfaufgabe in einem Projekt mit mehreren Repos", () => {
  it("keine Änderung in allen Repos ⇒ checkOutcome", async () => {
    const apiRemote = makeRemote();
    const s = await createStack({
      agent: agentWith(CHECK_PLAN),
      sandbox: {
        checks: () => ({ code: 0 }),
        exec: (cmd, id) => {
          const state = fakeSandbox();
          const dir = state.clones?.[id];
          if (cmd[0] === "git" && cmd.includes("-C") && cmd.includes("status")) return { code: 0, stdout: "", stderr: "" };
          if (cmd.includes("--version")) return { code: 0, stdout: "2.1.330 (Claude Code)\n", stderr: "" };
          if (cmd[0] === "test" && cmd[1] === "-f") return { code: dir !== undefined && existsSync(cmd[2]?.replace(/^\/workspace/, dir) ?? "") ? 0 : 1, stdout: "", stderr: "" };
          if (cmd[0] === "cat") return state.planFile !== undefined ? { code: 0, stdout: state.planFile, stderr: "" } : { code: 1, stdout: "", stderr: "fehlt" };
          if (cmd[0] === "git" && dir !== undefined) {
            try {
              return { code: 0, stdout: execFileSync("git", cmd.slice(1), { cwd: dir, encoding: "utf8" }), stderr: "" };
            } catch (error) {
              return { code: 1, stdout: "", stderr: String((error as Error).message) };
            }
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });
    const extra = { id: "api", repoUrl: "https://example.test/acme/api.git", scmPlugin: "@quine/plugin-scm-fake" };
    fakeScm().remotes = { [extra.repoUrl]: apiRemote };
    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PUT", `/api/projects/${p.id}/repos`, { repos: [extra] })).status).toBe(200);
    const t = await s.task(p.id, { title: "Prüfen", body: "" });
    await s.start();
    await waitFor(async () => ((await s.getTask(t.id)).status === "done" ? true : false), 30_000, "Aufgabe done");
    expect(completeBody(s).result.checkOutcome).toBe(true);
    expect(completeBody(s).result.pushes).toBeUndefined();
  });
});

describe("Plan-Prompt und Schema für outcome", () => {
  it("der Plan-Prompt erklärt outcome check auf Englisch und nennt es im JSON-Beispiel", () => {
    const prompt = planPrompt({ title: "T", body: "B" }, []);
    expect(prompt).toContain(CHECK_OUTCOME_NOTE);
    expect(prompt).toContain('"outcome": "check"');
    expect(CHECK_OUTCOME_NOTE).toContain("ONLY");
    expect(CHECK_OUTCOME_NOTE).toContain("NEVER use it as a way out");
    expect(CHECK_OUTCOME_NOTE).toContain("When in doubt, leave the field out");
  });

  it("planSchema: check bleibt, alles andere und ein fehlendes Feld fallen weg; altes Plan-JSON bleibt lesbar", () => {
    expect(planSchema.parse({ summary: "P", outcome: "check" }).outcome).toBe("check");
    expect(planSchema.parse({ summary: "P" }).outcome).toBeUndefined();
    for (const bad of ["other", 1, true, null]) expect(planSchema.parse({ summary: "P", outcome: bad }).outcome).toBeUndefined();
  });

  it("der Prompt des Planprüfers nennt die Kennzeichnung nur bei einer Prüfaufgabe", () => {
    const plan = { id: "p1", taskId: "t", summary: "S", steps: [], files: [], tests: [], risks: [], evidenceIds: [], author: { agent: "a" } } as never;
    const critic = { number: 1, total: 1, round: 1, planId: "p1" };
    expect(planReviewPrompt({ title: "T", body: "B" }, [plan], { ...critic, check: true })).toContain("CHECK TASK");
    expect(planReviewPrompt({ title: "T", body: "B" }, [plan], critic)).not.toContain("CHECK TASK");
  });
});
