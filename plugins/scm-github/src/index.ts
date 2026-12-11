import type { PluginFactory, ScmProvider } from "@quine/plugin-sdk";
import { GithubProvider } from "./provider.js";

export { GithubProvider, TOKEN_SECRET, DEFAULT_BASE, describeError, scrub, pullNumberOf, type BaseComparison, type GithubDeps } from "./provider.js";
export { ScmError, parseRepoUrl, type RepoRef } from "./repo.js";

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden. */
const factory: PluginFactory<ScmProvider> = (ctx) => new GithubProvider({ secrets: ctx.secrets, log: ctx.log });

export default factory;
