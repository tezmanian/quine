import type { AuthProvider, PluginFactory } from "@quine/plugin-sdk";
import { GithubAuthProvider } from "./provider.js";

export { GithubAuthProvider, CLIENT_ID_SECRET, CLIENT_SECRET_SECRET, scrub, type GithubAuthDeps } from "./provider.js";
export { AuthError } from "./errors.js";
export { deriveVerifier, challengeFor } from "./pkce.js";

/** Plugin-Fabrik. Die Secrets werden erst bei `start`/`complete` gelesen, nie beim Laden. */
const factory: PluginFactory<AuthProvider> = (ctx) =>
  new GithubAuthProvider({ secrets: ctx.secrets, config: ctx.config, log: ctx.log });

export default factory;
