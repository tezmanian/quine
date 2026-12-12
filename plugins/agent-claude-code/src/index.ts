import type { AgentAdapter, PluginFactory } from "@quine/plugin-sdk";
import { ClaudeCodeAdapter, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS } from "./adapter.js";

export { ClaudeCodeAdapter, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS, TOKEN_SECRET, scrub, type ClaudeCodeDeps } from "./adapter.js";
export { ArgumentError, READ_TOOLS_MARKER, allowedTools, buildClaudeArgs, buildEnv, isUuid, mcpConfigJson } from "./args.js";
export { probeMcpTools, PROBE_SCRIPT, type McpProbeResult, type McpToolInfo } from "./mcp-probe.js";
export { StreamTranslator, type FinishInfo, type TranslatorOptions } from "./translate.js";
export { detectLimitEvent, detectLimitText, type LimitInfo } from "./limits.js";
export { BASE_ALLOWED_TOOLS, describeCall, riskOf } from "./tools.js";

/**
 * Plugin-Fabrik. Liest das Token nicht beim Laden, sondern erst bei einem Lauf (und bei `detect`, nur auf
 * „gesetzt“); `imageVersion` ist die Version von `claude` im Sandbox-Image; `ctx.secrets` gibt ohnehin nur `CLAUDE_CODE_OAUTH_TOKEN` heraus.
 */
const factory: PluginFactory<AgentAdapter> = (ctx) => {
  const timeoutMs = typeof ctx.config["timeoutMs"] === "number" ? ctx.config["timeoutMs"] : DEFAULT_TIMEOUT_MS;
  const imageVersion = typeof ctx.config["imageVersion"] === "string" ? ctx.config["imageVersion"] : DEFAULT_IMAGE_VERSION;
  return new ClaudeCodeAdapter({ secrets: ctx.secrets, log: ctx.log, timeoutMs, imageVersion });
};

export default factory;
