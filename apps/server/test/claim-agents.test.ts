import { describe, expect, it, vi } from "vitest";
import { setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

describe("claim mit Liste der geladenen Agent-Adapter (`agents`)", () => {
  async function prepare() {
    const h = await setup();
    const p = await h.project();
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner", role: "planner", plugin: "codex" }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }] });
    await h.task(p.id);
    return h;
  }

  it("ein Worker ohne codex bekommt den Job eines codex-Agenten nicht", async () => {
    const h = await prepare();
    expect(await h.claim({ kinds: ["plan"], agent: "claude-code", agents: ["claude-code"] })).toBeUndefined();
  });

  it("ein Worker mit codex bekommt ihn", async () => {
    const h = await prepare();
    const claim = await h.claim({ kinds: ["plan"], agent: "claude-code", agents: ["claude-code", "codex"] });
    expect(claim?.agentOptions.plugin).toBe("codex");
  });

  it("ohne Liste (ältere Worker) wie bisher: der Job wird vergeben", async () => {
    const h = await prepare();
    const claim = await h.claim({ kinds: ["plan"], agent: "claude-code" });
    expect(claim?.agentOptions.plugin).toBe("codex");
  });

  it("Ein-Element-Liste: ein Job ohne plugin wird vergeben", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"], agent: "claude-code", agents: ["claude-code"] });
    expect(claim).toBeDefined();
  });
});

describe("claim: Subagents (Entscheidung 0049, Baustein E): Fähigkeit × Einstellung × Rolle", () => {
  async function planClaim(opts: { cap: boolean; planner?: Record<string, unknown>; stored?: boolean }) {
    const h = await setup();
    const p = await h.project();
    h.quine.plugins.capabilitiesOf = () => ({ subagents: opts.cap });
    await h.api("PUT", `/api/projects/${p.id}/agents`, {
      agents: [{ id: "planner", role: "planner", ...opts.planner }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }],
    });
    await h.task(p.id);
    return (await h.claim({ kinds: ["plan"], agent: "claude-code" }))?.agentOptions;
  }

  it("Standard: aus", async () => {
    expect(await planClaim({ cap: true })).toMatchObject({ subagents: "off" });
  });

  it("on nur mit Fähigkeit; Planer mit Fähigkeit bekommt on und die Grenze", async () => {
    expect(await planClaim({ cap: false, planner: { subagents: "on", maxSubagents: 2 } })).toMatchObject({ subagents: "off" });
    expect(await planClaim({ cap: true, planner: { subagents: "on", maxSubagents: 2 } })).toMatchObject({ subagents: "on", maxSubagents: 2, role: "planner" });
  });

  it("alte gespeicherte Werte 5–8 werden beim Claim auf 4 geklemmt statt abgelehnt", async () => {
    const h = await setup();
    const p = await h.project();
    h.quine.plugins.capabilitiesOf = () => ({ subagents: true });
    // Eine Datei aus der Zeit der Grenze 8 wird beim Laden geklemmt
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = join(h.dataDir, "projects", p.id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "agents.json"), JSON.stringify({ version: 1, agents: [{ id: "planner", role: "planner", subagents: "on", maxSubagents: 8 }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }] }));
    await h.quine.agents.preload([p.id]);
    await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"], agent: "claude-code" });
    expect(claim?.agentOptions).toMatchObject({ subagents: "on", maxSubagents: 4 });
    // Schreiben validiert streng
    const bad = { agents: [{ id: "planner", role: "planner", subagents: "on", maxSubagents: 8 }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }] };
    expect((await h.api("PUT", `/api/projects/${p.id}/agents`, bad)).status).toBe(400);
  });

  it("Umsetzung bekommt nie on, auch wenn es gespeichert ist", async () => {
    const h = await setup();
    const p = await h.project();
    h.quine.plugins.capabilitiesOf = () => ({ subagents: true });
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = join(h.dataDir, "projects", p.id);
    await mkdir(dir, { recursive: true });
    const on = { subagents: "on", maxSubagents: 2 };
    await writeFile(join(dir, "agents.json"), JSON.stringify({ version: 1, agents: [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer", ...on }, { id: "reviewer", role: "reviewer", ...on }, { id: "critic", role: "plan-critic", ...on }] }));
    await h.quine.agents.preload([p.id]);
    const t = await h.task(p.id);
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    expect(claim?.agentOptions).toMatchObject({ role: "implementer", subagents: "off" });
  });
});
