import type { AgentAdapter, PluginFactory } from "@quine/plugin-sdk";
import { GeminiAdapter, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS } from "./adapter.js";

export { API_KEY_SECRET, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS, GeminiAdapter, OAUTH_SECRET, scrub, type GeminiDeps } from "./adapter.js";
export { ArgumentError, PROMPT_ARG, READ_TOOLS_MARKER, SUGGESTED_MODELS, buildEnv, buildGeminiArgs, buildSettings, type McpConfig } from "./args.js";
export { StreamTranslator, relativeInside, type FinishInfo, type TranslatorOptions } from "./translate.js";

/** Plugin-Fabrik. Liest die Anmeldung erst bei `detect` (nur „gesetzt“) und bei einem Lauf. */
const factory: PluginFactory<AgentAdapter> = (ctx) => {
  const timeoutMs = typeof ctx.config["timeoutMs"] === "number" ? ctx.config["timeoutMs"] : DEFAULT_TIMEOUT_MS;
  const imageVersion = typeof ctx.config["imageVersion"] === "string" ? ctx.config["imageVersion"] : DEFAULT_IMAGE_VERSION;
  return new GeminiAdapter({ secrets: ctx.secrets, log: ctx.log, timeoutMs, imageVersion });
};

export default factory;
