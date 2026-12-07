import type { PluginFactory, TrackerProvider } from "@quine/plugin-sdk";
import { GithubIssuesProvider, parseApprovers } from "./provider.js";

export { GithubIssuesProvider, LINK_MARKER, parseApprovers, TOKEN_SECRET, STATUS_PREFIX, describeError, scrub, type GithubIssuesDeps } from "./provider.js";
export { TrackerError, parseExternalId, parseProject, type IssueRef, type RepoRef } from "./ref.js";

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden. */
const factory: PluginFactory<TrackerProvider> = (ctx) =>
  new GithubIssuesProvider({ secrets: ctx.secrets, log: ctx.log, approvers: parseApprovers(ctx.config["approvers"]) });

export default factory;
