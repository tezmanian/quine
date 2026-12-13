import type { AgentFields, AgentRoleId, AgentView, McpServerView } from "@/lib/types";

export const ROLES: AgentRoleId[] = ["planner", "plan-critic", "answerer", "implementer", "ci-fixer", "conflict-resolver", "reviewer", "learner"];
const base: AgentFields = { name: "Standard", plugin: "claude-code", model: "", effort: "", focus: "", prompt: "", skills: "all", invokeSkills: false, subagents: "off", maxSubagents: 3, mcpServers: [], enabled: true };

export function agentFormFixture(): { defaults: Record<AgentRoleId, AgentFields>; agent: (id: string, role: AgentRoleId, over?: Partial<AgentView>) => AgentView } {
  const defaults = Object.fromEntries(ROLES.map((r) => [r, { ...base, name: `Std ${r}` }])) as Record<AgentRoleId, AgentFields>;
  return { defaults, agent: (id, role, over = {}) => ({ ...defaults[role], id, role, hash: "h", overridden: [], ...over }) };
}

export const server = (id: string, over: Partial<McpServerView> = {}): McpServerView => ({ id, name: `Server ${id}`, kind: "http", url: "https://api.github.com/mcp", headers: { Authorization: "Bearer secret:gh" }, tools: "read", network: ["api.github.com"], enabled: true, internal: false, ...over });
