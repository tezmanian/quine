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
