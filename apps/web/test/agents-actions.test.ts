import { beforeEach, describe, expect, it, vi } from "vitest";

const putProjectAgents = vi.fn();
const getProjectAgents = vi.fn();
const putAgentDefaults = vi.fn();
const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  putProjectAgents: (...a: unknown[]) => putProjectAgents(...a),
  getProjectAgents: (...a: unknown[]) => getProjectAgents(...a),
  putAgentDefaults: (...a: unknown[]) => putAgentDefaults(...a),
  listPlugins: async () => [],
}));

const { arrangeAgentAction, saveAgentDefaultsAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

const defaults = Object.fromEntries(
  ["planner", "plan-critic", "answerer", "implementer", "ci-fixer", "conflict-resolver", "reviewer", "learner"].map((r) => [r, { name: r, plugin: "agent-claude-code", model: "", effort: "", focus: "", prompt: "", skills: "all", invokeSkills: true, subagents: "off", maxSubagents: 0, enabled: true }]),
);
const agent = (id: string, role: string) => ({ ...(defaults as Record<string, object>)[role], id, role, hash: "h", overridden: [] });

beforeEach(() => {
  putProjectAgents.mockReset();
  getProjectAgents.mockReset();
  putAgentDefaults.mockReset();
  revalidatePath.mockReset();
  getProjectAgents.mockResolvedValue({ projectId: "p", version: "neu", inherited: false, agents: [agent("a", "planner"), agent("b", "planner")], defaults, problems: [], skillSources: { paths: [], names: [] } });
});

describe("Agenten-Aktionen: Version", () => {
  it("arrangeAgentAction reicht die Version aus dem Formular durch, nicht die des erneuten GET", async () => {
    putProjectAgents.mockResolvedValue({});
    const r = await arrangeAgentAction(undefined, form({ projectId: "p", agentId: "b", direction: "up", version: "alt" }));
    expect(r.ok).toBe(true);
    expect(putProjectAgents).toHaveBeenCalledWith("p", expect.any(Array), "alt");
  });

  it("ohne Version im Formular wird ohne Version gespeichert", async () => {
    putProjectAgents.mockResolvedValue({});
    await arrangeAgentAction(undefined, form({ projectId: "p", agentId: "b", direction: "up" }));
    expect(putProjectAgents).toHaveBeenCalledWith("p", expect.any(Array), undefined);
  });

  it("409 agents_changed ergibt den eigenen Text und lädt die Seite neu", async () => {
    putProjectAgents.mockRejectedValue(new ServerError(409, "agents_changed", "Die Agentenliste wurde inzwischen geändert."));
    const r = await arrangeAgentAction(undefined, form({ projectId: "p", agentId: "b", direction: "up", version: "alt" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("von jemand anderem geändert");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p");
  });

  it("saveAgentDefaultsAction reicht die Version weiter und zeigt bei 409 den Hinweis", async () => {
    putAgentDefaults.mockResolvedValue({});
    const values = { role: "implementer", name: "Developer", plugin: "agent-claude-code", skills: "all", maxSubagents: "0", version: "v1" };
    expect((await saveAgentDefaultsAction(undefined, form(values))).ok).toBe(true);
    expect(putAgentDefaults).toHaveBeenCalledWith({ implementer: expect.any(Object) }, "v1");
    putAgentDefaults.mockRejectedValue(new ServerError(409, "agents_changed", "x"));
    const r = await saveAgentDefaultsAction(undefined, form(values));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("von jemand anderem geändert");
    expect(revalidatePath).toHaveBeenCalledWith("/admin/agents");
  });
});
