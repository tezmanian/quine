import type { PluginFactory, TrackerProvider } from "@quine/plugin-sdk";
import { GithubIssuesProvider, parseApprovers, parseRequesters } from "./provider.js";

export { GithubIssuesProvider, LINK_MARKER, parseApprovers, parseRequesters, TOKEN_SECRET, STATUS_PREFIX, describeError, scrub, type GithubIssuesDeps, type GithubCapabilities, type GithubCreateIssueInput, type GithubNamedItem } from "./provider.js";
export { TrackerError, UnsupportedError, parseExternalId, parseProject, type IssueRef, type RepoRef } from "./ref.js";

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden. */
const factory: PluginFactory<TrackerProvider> = (ctx) =>
  new GithubIssuesProvider({
    secrets: ctx.secrets,
    log: ctx.log,
    approvers: parseApprovers(ctx.config["approvers"]),
    requesters: parseRequesters(ctx.config["requesters"]),
  });

export default factory;
