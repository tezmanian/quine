import type { PluginContext, PluginFactory, ScmProvider } from "@factory/plugin-sdk";

export interface FakeScm extends ScmProvider {
  ctx: PluginContext;
}

const factory: PluginFactory<FakeScm> = (ctx) => ({
  id: "fake",
  ctx,
  cloneUrl: async (repoUrl) => repoUrl,
  openPullRequest: async () => ({ number: 1, url: "https://example.test/pr/1", state: "open" }),
  getPullRequest: async (_repoUrl, number) => ({ number, url: `https://example.test/pr/${number}`, state: "open" }),
  comment: async () => {},
});

export default factory;
