import type { PluginFactory, TrackerProvider } from "@quine/plugin-sdk";
import { GithubIssuesProvider } from "./provider.js";

export { GithubIssuesProvider, TOKEN_SECRET, STATUS_PREFIX, describeError, scrub, type GithubIssuesDeps } from "./provider.js";
export { TrackerError, parseExternalId, parseProject, type IssueRef, type RepoRef } from "./ref.js";

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden. */
const factory: PluginFactory<TrackerProvider> = (ctx) => new GithubIssuesProvider({ secrets: ctx.secrets, log: ctx.log });

export default factory;
