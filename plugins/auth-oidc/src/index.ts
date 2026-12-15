import type { AuthProvider, PluginFactory } from "@quine/plugin-sdk";
import { OidcAuthProvider } from "./provider.js";

export { OidcAuthProvider, CLIENT_ID_SECRET, CLIENT_SECRET_SECRET, groupsOf, scrub, type OidcAuthDeps } from "./provider.js";
export { AuthError } from "./errors.js";
export { parseConfig, validateIssuer, type OidcConfig } from "./config.js";
export { deriveNonce, deriveVerifier, challengeFor } from "./pkce.js";

/** Plugin-Fabrik. Secrets und Netz werden erst bei `start`/`complete` benutzt, nie beim Laden. */
const factory: PluginFactory<AuthProvider> = (ctx) => new OidcAuthProvider({ secrets: ctx.secrets, config: ctx.config, log: ctx.log });

export default factory;
