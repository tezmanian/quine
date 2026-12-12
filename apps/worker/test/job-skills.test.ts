import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import type { Quine } from "@quine/server";
import { COLLECTION_REF } from "../src/skills.js";
import { cloneOf, createStack, fakeSandbox, git, tempDir, waitFor, type Stack } from "./stack.js";

/** Job-Ablauf mit Skills aus der Sammlung gegen den echten Test-Server (Entscheidung 0036 D) */

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
const REVIEW = JSON.stringify({ findings: [] });
const messages = (s: Stack): string[] => s.calls("/events").flatMap((r) => (r.body as AgentEvent[]).flatMap((e) => (e.type === "message" ? [e.text] : [])));
const collectionMessages = (s: Stack): string[] => messages(s).filter((m) => m.startsWith("Skills:"));
const skillMd = (name: string, body = "Anleitung"): string => `---\nname: ${name}\ndescription: Beschreibung\n---\n${body}\n`;
const files = (name: string, body?: string) => [
  { path: "SKILL.md", data: Buffer.from(skillMd(name, body)), mode: 0o644, kind: "file" as const },
  { path: "scripts/run.sh", data: Buffer.from("#!/bin/sh\necho hi\n"), mode: 0o755, kind: "file" as const },
];

function commitToRemote(remote: string, files: Record<string, string>): void {
  const dir = join(tempDir("quine-job-skills-"), "w");
  git(tempDir("quine-job-skills-"), "clone", "--quiet", remote, dir);
  git(dir, "checkout", "--quiet", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "-f", ".");
  git(dir, "commit", "--quiet", "-m", "Skills");
  git(dir, "push", "--quiet", "origin", "main");
}

interface Seen {
  skills: Record<string, AgentTask["skills"]>;
  /** Inhalt von COLLECTION_REF beim Lauf (Pfade), je Phase */
  collectionTree: Record<string, string[] | null>;
}

type FetchHook = (path: string, res: Response) => Promise<Response | undefined> | Response | undefined;

async function run(opts: { rule: string; prepare?: (q: Quine) => Promise<void>; main?: Record<string, string>; hook?: FetchHook }) {
  const seen: Seen = { skills: {}, collectionTree: {} };
  const s = await createStack({
    server: { maxAttempts: 1 },
    ...(opts.hook === undefined
      ? {}
      : {
          fetch: (async (input, init) => {
            const res = await fetch(input, init);
            const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
            return (await opts.hook?.(url.pathname, res)) ?? res;
          }) as typeof fetch,
        }),
    agent: {
      script: async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
        seen.skills[t.phase] = t.skills;
        if (ws.hostPath) {
          try {
            seen.collectionTree[t.phase] = git(ws.hostPath, "ls-tree", "-r", "--name-only", COLLECTION_REF).trim().split("\n").filter(Boolean);
          } catch {
            seen.collectionTree[t.phase] = null;
          }
        }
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
        mkdirSync(join(cloneOf(ws), "src"), { recursive: true });
        writeFileSync(join(cloneOf(ws), "src/a.ts"), "export const a = 1;\n");
        yield { type: "done", ok: true, summary: "Umgesetzt" };
      },
    },
    sandbox: { gitStatus: " M src/a.ts\0" },
  });
  await opts.prepare?.(s.quine);
  const p = await s.project({ automation: "autopilot" });
  expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise" })).status).toBe(200);
  const put = await s.api("PUT", `/api/projects/${p.id}/agents`, {
    agents: [
      { id: "planner", role: "planner", skills: opts.rule },
      { id: "implementer", role: "implementer", skills: opts.rule },
      { id: "reviewer", role: "reviewer", skills: opts.rule },
    ],
  });
  expect(put.status).toBe(200);
  await s.task(p.id, { title: "Login bauen", body: "" });
  if (opts.main) commitToRemote(s.remote, opts.main);
  await s.start();
  await waitFor(() => seen.skills["review"] !== undefined, 60_000, "Review-Agent");
  return { s, seen };
}

const add = (q: Quine, name: string, body?: string) => q.skillStore.add(files(name, body), { source: "upload", by: "ada" });

describe("Job mit Skills aus der Sammlung (echter Test-Server)", () => {
  it("quine:<n>: Live-Log, Klon-Referenz mit den Dateien, Plugin bekommt den Namen", async () => {
    let stand = "";
    const { s, seen } = await run({ rule: "quine:demo", prepare: async (q) => void (stand = (await add(q, "demo")).stand) });
    expect(collectionMessages(s)).toContain(`Skills: aus der Sammlung: demo@${stand}`);
    for (const phase of ["plan", "build", "review"]) {
      expect(seen.skills[phase], phase).toEqual({ mode: "list", names: ["demo"] });
      expect(seen.collectionTree[phase], phase).toEqual(["demo/SKILL.md", "demo/scripts/run.sh"]);
    }
    // Der Worker hat die Dateien über die Worker-API geholt
    expect(s.calls(`/worker/skills/demo/${stand}`).every((r) => r.status === 200)).toBe(true);
    expect(s.calls("/worker/skills/demo/").length).toBeGreaterThan(0);
  });

  it("Hash-Abweichung: Skill wird übersprungen (fail closed), der Job läuft ohne ihn weiter", async () => {
    const { s, seen } = await run({
      rule: "quine:demo",
      prepare: async (q) => void (await add(q, "demo")),
      hook: async (path, res) => {
        if (!path.startsWith("/worker/skills/demo/")) return undefined;
        const body = (await res.json()) as { files: { path: string; data: string }[] };
        body.files[0] = { ...(body.files[0] as { path: string; data: string }), data: Buffer.from("manipuliert").toString("base64") };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    expect(collectionMessages(s).some((m) => m.startsWith("Skills: Skill demo (quine:demo) übersprungen"))).toBe(true);
    expect(collectionMessages(s).some((m) => m.includes("aus der Sammlung"))).toBe(false);
    for (const phase of ["plan", "build", "review"]) {
      expect(seen.skills[phase]?.mode, phase).toBe("none");
      expect(seen.collectionTree[phase], phase).toBeNull();
    }
    expect((await s.api<{ status: string }[]>("GET", "/api/tasks")).json[0]?.status).not.toBe("failed");
  });

  it("Stand unbekannt (404): Hinweis, Job läuft weiter", async () => {
    const { s, seen } = await run({
      rule: "quine:demo",
      prepare: async (q) => void (await add(q, "demo")),
      hook: (path) => (path.startsWith("/worker/skills/demo/") ? new Response(JSON.stringify({ error: { code: "not_found", message: "weg" } }), { status: 404, headers: { "content-type": "application/json" } }) : undefined),
    });
    expect(collectionMessages(s).some((m) => m.startsWith("Skills: Skill demo (quine:demo) übersprungen"))).toBe(true);
    expect(seen.skills["build"]?.mode).toBe("none");
  });

  it("gleicher Name im Repo und in der Sammlung, ohne Präfix: das Repo hat Vorrang", async () => {
    const { s, seen } = await run({
      rule: "lint",
      prepare: async (q) => void (await add(q, "lint", "aus der Sammlung")),
      main: { ".claude/skills/lint/SKILL.md": skillMd("lint", "aus dem Repo") },
    });
    expect(collectionMessages(s)).toContain("Skills: Skill lint: Repo hat Vorrang vor Sammlung");
    for (const phase of ["plan", "build", "review"]) {
      expect(seen.skills[phase], phase).toEqual({ mode: "list", names: ["lint"] });
      expect(seen.collectionTree[phase], phase).toBeNull();
    }
    expect(s.calls("/worker/skills/lint/")).toHaveLength(0);
  });
});
