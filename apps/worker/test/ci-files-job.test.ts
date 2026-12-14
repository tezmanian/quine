import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { ciFilesNote } from "../src/prompts.js";
import { cloneOf, createStack, fakeSandbox, git, waitFor, type Stack } from "./stack.js";

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });

function agentWith(mutate: (dir: string, task: AgentTask) => void): { script: (task: AgentTask, ws: Workspace) => AsyncGenerator<AgentEvent> } {
  return {
    script: async function* (task, ws) {
      if (task.phase === "plan") {
        fakeSandbox().planFile = PLAN;
        yield { type: "done", ok: true, summary: "Plan geschrieben" };
        return;
      }
      mutate(cloneOf(ws), task);
      yield { type: "done", ok: true, summary: "Umgesetzt" };
    },
  };
}
const write = (dir: string, rel: string, content: string): void => {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};

async function run(s: Stack, settings: Record<string, unknown> = {}): Promise<{ id: string; status: string }> {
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
const messages = (s: Stack): string[] =>
  s.calls("/events").flatMap((r) => {
    const body = r.body as AgentEvent | AgentEvent[] | { events: AgentEvent[] };
    const list = Array.isArray(body) ? body : "events" in body ? body.events : [body];
    return list.flatMap((e) => (e.type === "message" ? [e.text] : []));
  });

describe("Job: CI-Dateien zurückgehalten (Entscheidung 0045)", () => {
  it("off (Standard): Vorschlag im PR-Text, Meldung im Lauf, Worker meldet die Fähigkeit ci-hold", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        write(dir, "src/a.ts", "a\n");
        write(dir, ".github/workflows/deploy.yml", "name: deploy\n");
      }),
    });
    const t = await run(s);
    expect(t.status).toBe("in-review");
    const branch = `quine/${t.id}`;
    expect(git(s.remote, "ls-tree", "-r", "--name-only", branch).split("\n").filter(Boolean)).toEqual(["README.md", "src/a.ts"]);
    const complete = s.calls("/complete").at(-1)?.body as { result: { ciProposal?: { files: string[]; diff: string; truncated: boolean } } };
    expect(complete.result.ciProposal?.files).toEqual([".github/workflows/deploy.yml"]);
    expect(complete.result.ciProposal?.diff).toContain("+name: deploy");
    const open = s.scm.calls.find((c) => c.method === "openPullRequest")?.["input"] as { body: string };
    expect(open.body).toContain("## CI-Dateien zurückgehalten");
    expect(open.body).toContain("+name: deploy");
    expect(messages(s).some((m) => m.startsWith("CI-Dateien zurückgehalten"))).toBe(true);
    expect(s.calls("/worker/claim").every((r) => String(r.headers["x-quine-capabilities"]).includes("ci-hold"))).toBe(true);
  });

  it("on: CI-Datei wird committet, keine Meldung", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        write(dir, "src/a.ts", "a\n");
        write(dir, ".github/workflows/deploy.yml", "name: deploy\n");
      }),
    });
    const t = await run(s, { "ci.allowChanges": "on" });
    expect(t.status).toBe("in-review");
    expect(git(s.remote, "ls-tree", "-r", "--name-only", `quine/${t.id}`).split("\n").filter(Boolean).sort()).toEqual([".github/workflows/deploy.yml", "README.md", "src/a.ts"]);
    expect(messages(s).some((m) => m.startsWith("CI-Dateien zurückgehalten"))).toBe(false);
    expect((s.calls("/complete").at(-1)?.body as { result: Record<string, unknown> }).result["ciProposal"]).toBeUndefined();
  });

  it("off, nur CI-Dateien geändert: kein Push, kein PR, der Vorschlag geht an den Server", async () => {
    const s = await createStack({ agent: agentWith((dir) => write(dir, ".gitlab-ci.yml", "stages: [x]\n")) });
    const t = await run(s);
    expect(t.status).toBe("in-review");
    const complete = s.calls("/complete").at(-1)?.body as { result: { push?: unknown; ciProposal?: { files: string[] } } };
    expect(complete.result.push).toBeUndefined();
    expect(complete.result.ciProposal?.files).toEqual([".gitlab-ci.yml"]);
    expect(s.scm.calls.filter((c) => c.method === "openPullRequest")).toHaveLength(0);
  });
});

describe("Prompt-Baustein für CI-Dateien", () => {
  it("bei on leer, sonst Verbot mit Vorschlag als Text; Reparatur und Konflikt mit eigenem Satz", () => {
    expect(ciFilesNote("on")).toBe("");
    expect(ciFilesNote("off")).toContain("Do not change `.github/workflows/**`, `.gitlab-ci.yml` or `.gitlab/ci/**`");
    expect(ciFilesNote(undefined)).toContain("Do not change");
    expect(ciFilesNote("off", "ci")).toContain("cause of the red CI is the CI configuration itself");
    expect(ciFilesNote("off", "conflict")).toContain("version of the target branch applies");
    expect(ciFilesNote("off")).not.toContain("red CI");
  });
});
