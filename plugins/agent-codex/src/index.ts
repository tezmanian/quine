import type { AgentAdapter, PluginFactory } from "@quine/plugin-sdk";
import { CodexAdapter, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS } from "./adapter.js";

export { AUTH_SECRET, CodexAdapter, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS, scrub, type CodexDeps } from "./adapter.js";
export { ArgumentError, READ_TOOLS_MARKER, buildCodexArgs, buildEnv, mcpConfigToml, type McpConfig } from "./args.js";
export { StreamTranslator, relativeInside, type FinishInfo, type TranslatorOptions } from "./translate.js";

/** Plugin-Fabrik. Liest die Anmeldung erst bei `detect` (nur „gesetzt“) und bei einem Lauf. */
const factory: PluginFactory<AgentAdapter> = (ctx) => {
  const timeoutMs = typeof ctx.config["timeoutMs"] === "number" ? ctx.config["timeoutMs"] : DEFAULT_TIMEOUT_MS;
  const imageVersion = typeof ctx.config["imageVersion"] === "string" ? ctx.config["imageVersion"] : DEFAULT_IMAGE_VERSION;
  return new CodexAdapter({ secrets: ctx.secrets, log: ctx.log, timeoutMs, imageVersion });
};

export default factory;
