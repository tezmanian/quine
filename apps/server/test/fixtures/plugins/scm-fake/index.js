// Fake-SCM: hält fest, was der Server von ihm will. Der Test steuert sie über globalThis.__fakeScm.
export default function factory(ctx) {
  const state = (globalThis.__fakeScm ??= {});
  state.calls ??= [];
  state.prStates ??= {};
  state.nextNumber ??= 1;
  state.config = ctx.config;
  ctx.log?.debug("Octokit", { message: "request" }); // wie die echten GitHub-Plugins: Octokit nur auf debug
  const url = (n) => `https://example.test/acme/widgets/pull/${n}`;
  return {
    id: "fake-scm",
    cloneUrl: async (repoUrl) => {
      if (repoUrl.includes("/bad-shape")) throw new Error("Form der Repo-URL nicht erlaubt");
      return repoUrl;
    },
    gitAuth: async () => ({ env: {} }),
    openPullRequest: async (input) => {
      state.calls.push({ method: "openPullRequest", input });
      if (state.openError) throw new Error(state.openError);
      const number = state.nextNumber++;
      state.prStates[number] = "open";
      return { number, url: url(number), state: "open" };
    },
    getPullRequest: async (repoUrl, number) => {
      state.calls.push({ method: "getPullRequest", repoUrl, number });
      if (state.getError) throw new Error(state.getError);
      return { number, url: url(number), state: state.prStates[number] ?? "open" };
    },
    comment: async (repoUrl, number, body) => {
      state.calls.push({ method: "comment", repoUrl, number, body });
      if (state.commentError) throw new Error(state.commentError);
    },
  };
}
