import type { AgentAdapter, PluginFactory } from "@quine/plugin-sdk";
import { ClaudeCodeAdapter, DEFAULT_TIMEOUT_MS } from "./adapter.js";

export { ClaudeCodeAdapter, DEFAULT_TIMEOUT_MS, TOKEN_SECRET, scrub, type ClaudeCodeDeps, type HostRunner } from "./adapter.js";
export { ArgumentError, allowedTools, buildClaudeArgs, buildEnv, isUuid, mcpConfigJson } from "./args.js";
export { StreamTranslator, type FinishInfo, type TranslatorOptions } from "./translate.js";
export { detectLimitEvent, detectLimitText, type LimitInfo } from "./limits.js";
export { BASE_ALLOWED_TOOLS, describeCall, riskOf } from "./tools.js";

/**
 * Plugin-Fabrik. Liest das Token nicht beim Laden, sondern erst bei einem Lauf (und bei `detect`, nur auf
 * „gesetzt“); `ctx.secrets` gibt ohnehin nur `CLAUDE_CODE_OAUTH_TOKEN` heraus.
 */
const factory: PluginFactory<AgentAdapter> = (ctx) => {
  const timeoutMs = typeof ctx.config["timeoutMs"] === "number" ? ctx.config["timeoutMs"] : DEFAULT_TIMEOUT_MS;
  return new ClaudeCodeAdapter({ secrets: ctx.secrets, log: ctx.log, timeoutMs });
};

export default factory;
