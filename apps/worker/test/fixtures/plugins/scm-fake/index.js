// Fake-SCM für Server und Worker: Der Test legt in globalThis.__fakeScm fest, wohin geklont wird und was der Hoster antwortet.
export default function factory(ctx) {
  const state = (globalThis.__fakeScm ??= {});
  state.calls ??= [];
  state.prStates ??= {};
  state.nextNumber ??= 1;
  state.config = ctx.config;
  const url = (n) => `https://example.test/acme/widgets/pull/${n}`;
  const scm = {
    id: "fake-scm",
    // Lokaler Git-Remote (bare repo) des Tests statt der URL des Projekts
    cloneUrl: async (repoUrl) => state.remotes?.[repoUrl] ?? state.remote ?? repoUrl,
    gitAuth: async (repoUrl) => {
      if (state.authError) throw new Error(state.authError);
      const token = state.token ?? "tok_fake_9f8e7d6c5b4a";
      state.calls.push({ method: "gitAuth", repoUrl });
      return {
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://example.test/.extraheader",
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        },
      };
    },
    openPullRequest: async (input) => {
      state.calls.push({ method: "openPullRequest", input });
      if (state.openError) throw new Error(state.openError);
      const number = state.nextNumber++;
      state.prStates[number] = "open";
      return { number, url: url(number), state: "open" };
    },
    getPullRequest: async (repoUrl, number) => {
      state.calls.push({ method: "getPullRequest", repoUrl, number });
      const mergeable = state.mergeable?.[number];
      return { number, url: url(number), state: state.prStates[number] ?? "open", ...(mergeable === undefined ? {} : { mergeable }) };
    },
    comment: async (repoUrl, number, body) => {
      state.calls.push({ method: "comment", repoUrl, number, body });
    },
  };
  // CI-Methoden (Entscheidung 0022) nur mit `withChecks` (Option scmChecks von createStack): `checks[number]` = { headSha, runs }, `logs[id]` = Text.
  if (state.withChecks) {
    scm.getChecks = async (repoUrl, number) => {
      state.calls.push({ method: "getChecks", repoUrl, number });
      return structuredClone(state.checks?.[number] ?? { headSha: "0".repeat(40), runs: [] });
    };
    scm.getCheckLog = async (repoUrl, checkId) => state.logs?.[checkId] ?? "";
  }
  return scm;
}
