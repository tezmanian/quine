import type { PluginFactory, ScmProvider } from "@quine/plugin-sdk";
import { GitLabProvider } from "./provider.js";

export { GitLabProvider, TOKEN_SECRET, DEFAULT_BASE, WIP_PREFIX, pullNumberOf, scrub, stripAnsi, type BaseComparison, type GitLabDeps } from "./provider.js";
export { parseBaseUrl } from "./client.js";
export { ScmError, parseRepoUrl, type RepoRef } from "./repo.js";

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden; auch eine fehlende `baseUrl` scheitert erst beim Aufruf (Standard aus). */
const factory: PluginFactory<ScmProvider> = (ctx) => {
  const caFile = ctx.config["caFile"];
  return new GitLabProvider({ secrets: ctx.secrets, log: ctx.log, baseUrl: ctx.config["baseUrl"], caFile: typeof caFile === "string" && caFile !== "" ? caFile : undefined });
};

export default factory;
