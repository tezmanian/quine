import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { runSetup } from "../src/setup.js";
import { SETUP_PREFIX } from "../src/job.js";
import { DEFAULT_SETUP, parseSetup } from "../src/settings.js";
import { buildPrompt, conflictPrompt, fixPrompt, planPrompt, promptFor, setupNote } from "../src/prompts.js";
import { cloneOf, createStack, fakeSandbox, git, waitFor, type FakeSandboxState, type Stack } from "./stack.js";

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
const REVIEW = JSON.stringify({ findings: [] });
const SETUP = "pnpm install --frozen-lockfile";
const task = { title: "Login bauen", body: "" };

describe("parseSetup", () => {
  it("gültig, Standard und Grenzen", () => {
    expect(DEFAULT_SETUP).toEqual({ command: "", timeoutMs: 600_000, phases: ["plan", "build"] });
    expect(parseSetup({})).toEqual(DEFAULT_SETUP);
    expect(parseSetup({ "sandbox.setupCommand": SETUP, "sandbox.setupTimeoutMinutes": 15 })).toEqual({ command: SETUP, timeoutMs: 900_000, phases: ["plan", "build"] });
    expect(parseSetup({ "sandbox.setupCommand": "x".repeat(1000), "sandbox.setupTimeoutMinutes": 120 }).timeoutMs).toBe(7_200_000);
    expect(parseSetup({ "sandbox.setupCommand": "x".repeat(1001), "sandbox.setupTimeoutMinutes": 121 })).toEqual(DEFAULT_SETUP);
    expect(parseSetup({ "sandbox.setupCommand": 5, "sandbox.setupTimeoutMinutes": 0 })).toEqual(DEFAULT_SETUP);
    expect(parseSetup({ "sandbox.setupTimeoutMinutes": 1.5 }).timeoutMs).toBe(DEFAULT_SETUP.timeoutMs);
  });

  it("sandbox.setupFor: gültige Werte, Ungültiges wird zum Standard", () => {
    expect(parseSetup({ "sandbox.setupFor": "all" }).phases).toEqual(["plan", "plan-review", "build", "review"]);
    expect(parseSetup({ "sandbox.setupFor": "build_only" }).phases).toEqual(["build"]);
    expect(parseSetup({ "sandbox.setupFor": "without_review" }).phases).toEqual(["plan", "build"]);
    for (const bad of ["review", "", 5, null, "toString", "__proto__"]) expect(parseSetup({ "sandbox.setupFor": bad }).phases).toEqual(DEFAULT_SETUP.phases);
  });
});

describe("setupNote und Prompts", () => {
  it("gelungen: Abhängigkeiten installiert, Tests ausführen; checks.mode off ohne Testauftrag; lesend ohne Commit", () => {
    expect(setupNote("none")).toBe("");
    expect(setupNote("ok")).toBe("Abhängigkeiten sind installiert; führe die Tests der geänderten Pakete aus.");
    expect(setupNote("ok", "off")).toBe("Abhängigkeiten sind installiert.");
    expect(setupNote("ok", "agent", "readonly")).toContain("committe aber nichts");
    expect(buildPrompt(task, [], false, undefined, "2026-12-09", "agent", "ok")).toContain("Abhängigkeiten sind installiert; führe die Tests der geänderten Pakete aus");
    expect(buildPrompt(task, [])).not.toContain("Abhängigkeiten sind installiert");
  });

  it("fehlgeschlagen: ausdrücklicher Satz mit entschärftem Grund in einer Zeile", () => {
    const note = setupNote({ failed: "Code 1\nmail an @boss <!-- x -->" });
    expect(note).not.toContain("<!--");
    expect(note).not.toContain("\n");
    expect(note).toContain("@​boss");
    expect(note).toMatch(/^Vorbereitung fehlgeschlagen \(Grund: .*\), Tests sind nicht ausführbar\.$/);
  });

  it("steht in allen Prompts", () => {
    const failed = { failed: "Code 1" };
    expect(planPrompt(task, [], "ok")).toContain("Abhängigkeiten sind installiert");
    expect(fixPrompt(task, [], { attempt: 1, headSha: "a".repeat(40), failures: [] }, false, "n", "agent", failed)).toContain("Tests sind nicht ausführbar");
    expect(conflictPrompt(task, [], { kind: "conflict", attempt: 1, headSha: "a".repeat(40), base: "main" } as never, ["a.ts"], "n", "agent", "ok")).toContain("Abhängigkeiten sind installiert");
    expect(promptFor("build", task, [], false, undefined, undefined, undefined, "agent", failed)).toContain("Vorbereitung fehlgeschlagen (Grund: Code 1)");
    expect(promptFor("review", task, [], false, undefined, undefined, { base: "main", headSha: "b".repeat(40) }, "agent", "ok")).toContain("committe aber nichts");
  });
});

describe("runSetup", () => {
  const fakeWs = (spec: { lines?: string[]; code?: number; throws?: boolean }) => {
    const calls: { cmd: string[]; opts: unknown }[] = [];
    const ws = {
      spawn: (cmd: string[], opts: unknown) => {
        if (spec.throws) throw new Error("kein bash\nzweite Zeile");
        calls.push({ cmd, opts });
        return { lines: (async function* () { yield* spec.lines ?? []; })(), stderr: () => "", wait: async () => ({ code: spec.code ?? 0 }), kill: async () => undefined };
      },
    };
    return { ws, calls };
  };

  it("leerer oder nur aus Leerraum bestehender Befehl: kein spawn", async () => {
    const { ws, calls } = fakeWs({});
    for (const cmd of ["", "  \n\t "]) expect((await runSetup(ws, cmd, 1000, () => undefined)).status).toBe("skipped");
    expect(calls).toEqual([]);
  });

  it("ok, Code ≠ 0, Zeitgrenze (124), nicht ausführbar, Registry", async () => {
    expect(await runSetup(fakeWs({}).ws, SETUP, 1000, () => undefined)).toMatchObject({ status: "ok", reason: "" });
    expect(await runSetup(fakeWs({ code: 1 }).ws, SETUP, 1000, () => undefined)).toMatchObject({ status: "failed", reason: "Code 1" });
    const t = await runSetup(fakeWs({ code: 124 }).ws, SETUP, 120_000, () => undefined);
    expect(t.status).toBe("failed");
    expect(t.reason).toContain("Zeitgrenze von 2 min");
    expect(t.reason).toContain("sandbox.setupTimeoutMinutes");
    const n = await runSetup(fakeWs({ throws: true }).ws, SETUP, 1000, () => undefined, { scrub: (x) => x.replace("bash", "[x]") });
    expect(n).toMatchObject({ status: "failed", reason: "nicht ausführbar: kein [x]" });
    const r = await runSetup(fakeWs({ lines: ["npm ERR! ENOTFOUND registry.npmjs.org"], code: 1 }).ws, SETUP, 1000, () => undefined);
    expect(r.registryUnreachable).toBe(true);
  });
});

// ---- Ende-zu-Ende -------------------------------------------------------------------------------------------------

interface Seen {
  /** Reihenfolge: "setup" (Befehl) und "agent:<phase>" */
  order: string[];
  prompts: Record<string, string>;
}

function script(seen: Seen) {
  return async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
    seen.order.push(`agent:${t.phase}`);
    seen.prompts[t.phase] = t.prompt;
    if (t.phase === "plan") {
      fakeSandbox().planFile = PLAN;
      yield { type: "done", ok: true, summary: "Plan geschrieben" };
      return;
    }
    if (t.phase === "plan-review") {
      delete fakeSandbox().planFile;
      yield { type: "done", ok: true, summary: "Bewertet" };
      return;
    }
    if (t.phase === "review") {
      delete fakeSandbox().planFile;
      const path = join(cloneOf(ws), ".quine/review.json");
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, REVIEW);
      yield { type: "done", ok: true, summary: "Geprüft" };
      return;
    }
    const path = join(cloneOf(ws), "src/a.ts");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "export const a = 1;\n");
    yield { type: "done", ok: true, summary: "Umgesetzt" };
  };
}

type Spec = ReturnType<NonNullable<FakeSandboxState["checks"]>>;

async function run(settings: Record<string, unknown>, spec: (seen: Seen) => Spec, terminal: "in-review" | "failed" | "none" = "in-review") {
  const seen: Seen = { order: [], prompts: {} };
  const s = await createStack({
    server: { maxAttempts: 1 },
    workerEnv: { QUINE_HEARTBEAT_MS: "40" },
    agent: { script: script(seen) },
    sandbox: { checks: () => { seen.order.push("setup"); return spec(seen); } },
  });
  const p = await s.project({ automation: "autopilot" });
  expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, settings)).status).toBe(200);
  const t = await s.task(p.id, { title: "Login bauen", body: "" });
  await s.start();
  if (terminal !== "none") await waitFor(async () => (await s.getTask(t.id)).status === terminal, 20_000, `Aufgabe ${terminal}`);
  return { s, t, seen };
}

const messages = (s: Stack): string[] =>
  s.calls("/events").flatMap((r) => (r.body as AgentEvent[]).flatMap((e) => (e.type === "message" ? [e.text] : [])));
const pushed = (s: Stack, id: string): boolean => git(s.remote, "for-each-ref", "--format=%(refname)").includes(`refs/heads/quine/${id}`);
const bash = (): number => (fakeSandbox().spawnCalls ?? []).filter((c) => c.cmd[0] === "bash").length;

describe("Vorbereitung im Worker", () => {
  it("läuft vor plan und build, nicht vor review (Standard): Live-Log-Zeile, Prompt ohne Behauptung zur Vorbereitung", async () => {
    const { s, seen } = await run({ "sandbox.setupCommand": SETUP, "review.agent": "advise" }, () => ({ code: 0 }));
    await waitFor(() => seen.order.includes("agent:review"), 15_000, "Review-Agent");
    expect(seen.order).toEqual(["setup", "agent:plan", "setup", "agent:build", "agent:review"]);
    await waitFor(() => messages(s).includes("Vorbereitung übersprungen (Review liest nur)"), 10_000, "Live-Log-Zeile");
    expect(seen.prompts["review"]).not.toContain("Abhängigkeiten sind installiert");
    expect(seen.prompts["review"]).not.toContain("Vorbereitung fehlgeschlagen");
  });

  it("Plan-Prüfer (plan-review) liest nur: Standard ohne Vorbereitung, Live-Log-Zeile, Prompt ohne Behauptung", async () => {
    const { s, seen } = await run({ "sandbox.setupCommand": SETUP, "planning.critics": 1, "planning.maxRounds": 0 }, () => ({ code: 0 }), "none");
    await waitFor(() => seen.order.includes("agent:plan-review"), 15_000, "Prüfer-Agent");
    expect(seen.order.slice(0, 3)).toEqual(["setup", "agent:plan", "agent:plan-review"]);
    await waitFor(() => messages(s).includes("Vorbereitung übersprungen (Plan-Prüfer liest nur)"), 10_000, "Live-Log-Zeile");
    expect(seen.prompts["plan-review"]).not.toContain("Abhängigkeiten sind installiert");
    expect(seen.prompts["plan-review"]).not.toContain("Vorbereitung fehlgeschlagen");
  });

  it("sandbox.setupFor = all: Vorbereitung läuft auch vor dem Plan-Prüfer", async () => {
    const { seen } = await run({ "sandbox.setupCommand": SETUP, "sandbox.setupFor": "all", "planning.critics": 1, "planning.maxRounds": 0 }, () => ({ code: 0 }), "none");
    await waitFor(() => seen.order.includes("agent:plan-review"), 15_000, "Prüfer-Agent");
    expect(seen.order.slice(0, 4)).toEqual(["setup", "agent:plan", "setup", "agent:plan-review"]);
    expect(seen.prompts["plan-review"]).toContain("Abhängigkeiten sind installiert");
  });

  it("sandbox.setupFor = build_only: auch die Planung ohne Vorbereitung", async () => {
    const { seen } = await run({ "sandbox.setupCommand": SETUP, "sandbox.setupFor": "build_only" }, () => ({ code: 0 }));
    expect(seen.order).toEqual(["agent:plan", "setup", "agent:build"]);
  });

  it("läuft mit sandbox.setupFor = all vor jedem Agent (plan, build, review), Ausgabe mit Präfix im Live-Log, Prompt nennt installierte Abhängigkeiten", async () => {
    const { s, seen } = await run({ "sandbox.setupCommand": SETUP, "sandbox.setupFor": "all", "review.agent": "advise" }, () => ({ lines: ["Packages: +231"], code: 0 }));
    await waitFor(() => seen.order.includes("agent:review"), 15_000, "Review-Agent");
    expect(seen.order).toEqual(["setup", "agent:plan", "setup", "agent:build", "setup", "agent:review"]);
    expect(messages(s)).toContain(`${SETUP_PREFIX} Packages: +231`);
    expect(seen.prompts["build"]).toContain("Abhängigkeiten sind installiert; führe die Tests der geänderten Pakete aus");
    expect(seen.prompts["plan"]).toContain("Abhängigkeiten sind installiert");
    expect(seen.prompts["review"]).toContain("Abhängigkeiten sind installiert");
    expect(seen.prompts["review"]).toContain("committe aber nichts");
    const spawn = (fakeSandbox().spawnCalls ?? []).find((c) => c.cmd[0] === "bash");
    expect(spawn?.cmd).toEqual(["bash", "-c", SETUP]);
    expect(spawn?.env ?? {}).toEqual({});
  });

  it("Vorbereitung legt node_modules mit vielen Dateien an: kein Secret- oder Limit-Fehler, der Push enthält es nicht", async () => {
    const { s, t } = await run({ "sandbox.setupCommand": SETUP }, () => {
      const dir = Object.values(fakeSandbox().clones ?? {}).at(-1) as string;
      for (let i = 0; i < 300; i++) {
        mkdirSync(join(dir, "node_modules", `p${i}`), { recursive: true });
        writeFileSync(join(dir, "node_modules", `p${i}`, "index.js"), `module.exports = ${i};\n`);
      }
      return { code: 0 };
    });
    expect(pushed(s, t.id)).toBe(true);
    const files = git(s.remote, "ls-tree", "-r", "--name-only", `quine/${t.id}`).split("\n").filter(Boolean);
    expect(files).toContain("src/a.ts");
    expect(files.some((f) => f.includes("node_modules"))).toBe(false);
  });

  it("leerer Befehl: nichts (kein spawn, keine Prompt-Zeile)", async () => {
    const { seen } = await run({ "sandbox.setupCommand": "   " }, () => ({ code: 0 }));
    expect(bash()).toBe(0);
    expect(seen.order).toEqual(["agent:plan", "agent:build"]);
    expect(seen.prompts["build"]).not.toContain("Abhängigkeiten");
    expect(seen.prompts["build"]).not.toContain("Vorbereitung");
  });

  it("Fehlschlag: Lauf geht weiter, Hinweis im Prompt, Live-Log und PR-Warnung; Registry-Hinweis einmal je Lauf", async () => {
    const { s, t, seen } = await run({ "sandbox.setupCommand": SETUP }, () => ({ lines: ["ENOTFOUND registry.npmjs.org", "ENOTFOUND registry.npmjs.org"], code: 1 }));
    expect(seen.prompts["build"]).toContain("Vorbereitung fehlgeschlagen (Grund: Code 1), Tests sind nicht ausführbar.");
    expect(seen.prompts["build"]).not.toContain("führe die Tests der geänderten Pakete aus");
    expect(pushed(s, t.id)).toBe(true);
    const log = messages(s);
    expect(log.filter((m) => m.includes("QUINE_NETWORK_EXTRA prüfen"))).toHaveLength(2); // je ein Hinweis in plan und build
    expect(log.some((m) => m.startsWith(`${SETUP_PREFIX} fehlgeschlagen: Code 1`))).toBe(true);
    const complete = ((s.calls("/complete").at(-1)?.body ?? {}) as { result?: { warnings?: string[] } }).result;
    expect(complete?.warnings?.[0]).toContain("Vorbereitung fehlgeschlagen (Grund: Code 1)");
  });

  it("Zeitgrenze (Code 124) zählt als Fehlschlag mit Begründung", async () => {
    const { seen } = await run({ "sandbox.setupCommand": SETUP, "sandbox.setupTimeoutMinutes": 3 }, () => ({ code: 124 }));
    expect(seen.prompts["build"]).toContain("Zeitgrenze von 3 min");
    const call = (fakeSandbox().spawnCalls ?? []).find((c) => c.cmd[0] === "bash");
    expect(call).toBeDefined();
  });

  it("checks.mode = enforce und Fehlschlag: Agent läuft im build nicht, kein Push, fail", async () => {
    const { s, t, seen } = await run({ "sandbox.setupCommand": SETUP, "checks.mode": "enforce", "checks.command": "pnpm -r test" }, () => ({ code: 1 }), "failed");
    expect(seen.order).not.toContain("agent:build");
    expect(pushed(s, t.id)).toBe(false);
    expect((s.calls("/fail").at(-1)?.body as { error: string }).error).toContain("Vorbereitung fehlgeschlagen");
  });

  it("Abbruch während der Vorbereitung: Befehl beendet, kein Agent, kein Push", async () => {
    const seen: Seen = { order: [], prompts: {} };
    const s = await createStack({ server: { maxAttempts: 1 }, workerEnv: { QUINE_HEARTBEAT_MS: "40" }, agent: { script: script(seen) }, sandbox: { checks: () => ({ hang: true }) } });
    const p = await s.project({ automation: "autopilot" });
    await s.api("PATCH", `/api/projects/${p.id}/settings`, { "sandbox.setupCommand": SETUP });
    const t = await s.task(p.id, { title: "Login bauen", body: "" });
    await s.start();
    await waitFor(() => bash() >= 1, 20_000, "Vorbereitung läuft");
    expect((await s.api("POST", `/api/tasks/${t.id}/cancel`)).status).toBe(200);
    await waitFor(() => s.outcomes.some((o) => o.outcome.kind === "cancelled"), 10_000, "cancelled");
    expect(fakeSandbox().checksKilled ?? 0).toBeGreaterThanOrEqual(1);
    expect(seen.order).toEqual([]);
    expect(pushed(s, t.id)).toBe(false);
  });
});
