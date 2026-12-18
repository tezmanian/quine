import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentTask, Run, Workspace } from "@quine/plugin-sdk";
import { REVIEW_CHECKLIST } from "../src/prompts.js";
import { cloneOf, createStack, fakeSandbox, git, waitFor, type Stack } from "./stack.js";

vi.setConfig({ testTimeout: 60_000 });

const PLAN = JSON.stringify({ summary: "Login mit E-Mail", steps: ["Formular"], files: ["src/a.ts"], tests: ["test/a.test.ts"], risks: [] });
const REVIEW = JSON.stringify({ checked: REVIEW_CHECKLIST.map((c) => ({ item: c.key, ok: true, note: `angesehen: ${c.key}` })), findings: [{ severity: "important", file: "src/a.ts", line: 1, reason: "Test fehlt" }] });

function writeIn(ws: unknown, rel: string, content: string): void {
  const path = join(cloneOf(ws), rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

interface Round {
  prompt: string;
}

/** Fake-Agent: baut je Lauf eine andere src/a.ts (neuer Commit) und schreibt ein gültiges Review. */
function agentScript(rounds: Round[]) {
  let builds = 0;
  return async function* (task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
    if (task.phase === "plan") {
      fakeSandbox().planFile = PLAN;
      yield { type: "done", ok: true, summary: "Plan geschrieben" };
      return;
    }
    if (task.phase === "build") {
      builds += 1;
      writeIn(ws, "src/a.ts", `export const a = ${builds};\n`);
      yield { type: "done", ok: true, summary: "Umgesetzt" };
      return;
    }
    delete fakeSandbox().planFile;
    rounds.push({ prompt: task.prompt });
    writeIn(ws, ".quine/review.json", REVIEW);
    yield { type: "done", ok: true, summary: "Geprüft" };
  };
}

const reviewRuns = async (s: Stack, taskId: string, n: number): Promise<Run[]> =>
  waitFor(async () => {
    const runs = (await s.runsOf(taskId)).filter((r) => r.phase === "review" && ["succeeded", "failed", "cancelled"].includes(r.status));
    return runs.length >= n ? runs : undefined;
  }, 30000, `${n} Review-Läufe`);

const diffCalls = (s: Stack): string[][] => s.sandbox.execCalls.map((c) => c.cmd).filter((cmd) => cmd[0] === "git" && cmd.includes("diff") && cmd.includes("-U0"));
const completeBodies = (s: Stack): { review?: { changedLines?: unknown } }[] =>
  s.calls("/complete").map((r) => (r.body as { result?: { review?: { changedLines?: unknown } } }).result ?? {}).filter((r) => r.review !== undefined) as { review?: { changedLines?: unknown } }[];

/** Erste Runde, dann Änderungswunsch und zweite Runde (Folgerunde bei review.followUpScope = fix) */
async function twoRounds(opts: { scope?: "fix" | "full"; beforeSecond?: (s: Stack) => void; fetch?: typeof fetch } = {}) {
  const rounds: Round[] = [];
  const s = await createStack({ agent: { script: agentScript(rounds) }, sandbox: { gitStatus: " M src/a.ts\0" }, ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }) });
  const p = await s.project({ automation: "autopilot" });
  const patch = await s.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise", "review.followUpScope": opts.scope ?? "fix" });
  expect(patch.status).toBe(200);
  const t = await s.task(p.id, { title: "Login bauen", body: "Bitte mit E-Mail" });
  await s.start();
  await waitFor(async () => (await s.getTask(t.id)).status === "in-review", 20000, "Aufgabe in Prüfung");
  await reviewRuns(s, t.id, 1);
  const firstDiffs = diffCalls(s).length;
  opts.beforeSecond?.(s);
  const rc = await s.api("POST", `/api/tasks/${t.id}/request-changes`, { comment: "Bitte nachbessern" });
  expect(rc.status).toBe(200);
  await reviewRuns(s, t.id, 2);
  await waitFor(() => completeBodies(s).length >= 2 || undefined, 10000, "zweites Review-Ergebnis");
  const sinceSha = git(s.remote, "rev-parse", `refs/heads/quine/${t.id}~1`).trim();
  return { s, t, rounds, firstDiffs, sinceSha };
}

/** Fetch, das im Claim einer Folgerunde `followUp.sinceSha` ersetzt (simuliert einen Server, der keinen gültigen Commit nennt) */
function claimWithSinceSha(sinceSha: string): typeof fetch {
  const patch = (v: unknown): void => {
    if (v === null || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const f = o.followUp as { round?: string; sinceSha?: string } | undefined;
    if (f?.round === "follow-up") f.sinceSha = sinceSha;
    for (const child of Object.values(o)) patch(child);
  };
  return async (input, init) => {
    const res = await fetch(input, init);
    if (!String(input instanceof Request ? input.url : input).endsWith("/worker/claim") || res.status !== 200) return res;
    const body = (await res.json()) as unknown;
    patch(body);
    return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
  };
}

describe("JobRun.readChangedLines (Verdrahtung im Review-Lauf)", () => {
  it("erste Runde: git diff wird gar nicht aufgerufen, keine Angabe beim Server", async () => {
    const { s, firstDiffs } = await twoRounds();
    expect(firstDiffs).toBe(0);
    expect(completeBodies(s)[0]?.review).not.toHaveProperty("changedLines");
    await s.stop();
  });

  it("Folgerunde: git diff -U0 <sinceSha>..HEAD, changedLines kommt beim Server an", async () => {
    const { s, rounds, sinceSha } = await twoRounds();
    expect(rounds[1]?.prompt).toContain(`git diff ${sinceSha}..HEAD`);
    const calls = diffCalls(s);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(calls[0].indexOf("diff"))).toEqual(["diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", `${sinceSha}..HEAD`]);
    expect(completeBodies(s)[1]?.review?.changedLines).toEqual({ "src/a.ts": [[1, 1]] });
    await s.stop();
  });

  it("Exit-Code ≠ 0 (Commit unbekannt): keine Angabe, der Lauf gelingt trotzdem", async () => {
    const { s } = await twoRounds({ beforeSecond: (st) => void (st.sandbox.execOverride = (cmd) => (cmd.includes("diff") ? { code: 128, stdout: "", stderr: "fatal: bad revision" } : undefined)) });
    expect(completeBodies(s)[1]?.review).not.toHaveProperty("changedLines");
    expect(s.outcomes.every((o) => o.outcome.kind === "completed")).toBe(true);
    await s.stop();
  });

  it("Ausnahme von ws.exec: keine Angabe, der Lauf gelingt trotzdem", async () => {
    const { s } = await twoRounds({
      beforeSecond: (st) =>
        void (st.sandbox.execOverride = (cmd) => {
          if (cmd.includes("diff")) throw new Error("Sandbox weg ghp_" + "a".repeat(36));
          return undefined;
        }),
    });
    expect(completeBodies(s)[1]?.review).not.toHaveProperty("changedLines");
    expect(JSON.stringify(s.requests)).not.toContain("a".repeat(36));
    await s.stop();
  });

  it("Ausgabe über 5 MB: keine Angabe", async () => {
    const { s } = await twoRounds({ beforeSecond: (st) => void (st.sandbox.execOverride = (cmd) => (cmd.includes("diff") ? { code: 0, stdout: "x".repeat(5_000_001), stderr: "" } : undefined)) });
    expect(completeBodies(s)[1]?.review).not.toHaveProperty("changedLines");
    await s.stop();
  });

  it("ungültiger sinceSha im Claim: git diff wird gar nicht aufgerufen, keine Angabe", async () => {
    const { s, rounds } = await twoRounds({ fetch: claimWithSinceSha("HEAD~1; rm -rf /") });
    expect(rounds[1]?.prompt).toBeDefined();
    expect(diffCalls(s)).toHaveLength(0);
    expect(completeBodies(s)[1]?.review).not.toHaveProperty("changedLines");
    expect(s.outcomes.every((o) => o.outcome.kind === "completed")).toBe(true);
    await s.stop();
  });

  it("review.followUpScope = full: kein followUp, git diff wird nicht aufgerufen", async () => {
    const { s } = await twoRounds({ scope: "full" });
    expect(diffCalls(s)).toHaveLength(0);
    expect(completeBodies(s)[1]?.review).not.toHaveProperty("changedLines");
    await s.stop();
  });
});
