import type { PluginFactory, TrackerProvider } from "@quine/plugin-sdk";
import { GitLabIssuesProvider, parseApprovers, parseRequesters } from "./provider.js";

export { GitLabIssuesProvider, LINK_MARKER, PAUSE_LABEL, STATUS_PREFIX, TOKEN_SECRET, parseApprovers, parseRequesters, scrub, type GitLabCapabilities, type GitLabCreateIssueInput, type GitLabIssuesDeps, type GitLabNamedItem } from "./provider.js";
export { parseBaseUrl } from "./client.js";
export { TrackerError, UnsupportedError, appendBlockedBy, formatExternalId, parseBlockedBy, parseExternalId, parseProject, type IssueRef, type ProjectRef } from "./ref.js";

/** Plugin-Fabrik. Das Token wird erst bei einem Aufruf gelesen, nie beim Laden; auch eine fehlende `baseUrl` scheitert erst beim Aufruf (Standard aus). */
const factory: PluginFactory<TrackerProvider> = (ctx) => {
  const caFile = ctx.config["caFile"];
  return new GitLabIssuesProvider({
    secrets: ctx.secrets,
    log: ctx.log,
    baseUrl: ctx.config["baseUrl"],
    caFile: typeof caFile === "string" && caFile !== "" ? caFile : undefined,
    approvers: parseApprovers(ctx.config["approvers"]),
    requesters: parseRequesters(ctx.config["requesters"]),
  });
};

export default factory;
