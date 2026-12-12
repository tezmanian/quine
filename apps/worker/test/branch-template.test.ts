import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { branchFor, branchOfClaim } from "../src/index.js";
import { cloneOf, createStack, fakeSandbox, git, waitFor } from "./stack.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
const agent = {
  script: async function* (task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
    if (task.phase === "plan") {
      fakeSandbox().planFile = PLAN;
      yield { type: "done", ok: true, summary: "Plan geschrieben" };
      return;
    }
    writeFileSync(join(cloneOf(ws), "a.txt"), "a\n");
    yield { type: "done", ok: true, summary: "Umgesetzt" };
  },
};

describe("branchOfClaim", () => {
  it("nimmt claim.branch, sonst quine/<task-id> (ältere Server)", () => {
    expect(branchOfClaim({ branch: "quine/248-foo", task: { id: "T1" } })).toBe("quine/248-foo");
    expect(branchOfClaim({ task: { id: "T1" } })).toBe("quine/T1");
    expect(branchOfClaim({ branch: "", task: { id: "T1" } })).toBe(branchFor("T1"));
  });
});

describe("Job mit scm.branchTemplate", () => {
  it("pusht den Branch aus claim.branch", async () => {
    const s = await createStack({ agent });
    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "scm.branchTemplate": "{{ title | words: 2 }}" })).status).toBe(200);
    const t = await s.task(p.id, { title: "Größe ändern bitte" });
    await s.start();
    await waitFor(async () => ((await s.getTask(t.id)).status === "in-review" ? true : false), 15_000, "in-review");
    const refs = git(s.remote, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean).sort();
    expect(refs).toEqual(["refs/heads/main", "refs/heads/quine/groesse-aendern"]);
    const push = (s.calls("/complete").at(-1)?.body as { result: { push: { branch: string } } }).result.push;
    expect(push.branch).toBe("quine/groesse-aendern");
  });
});
