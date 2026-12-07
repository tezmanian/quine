// Fake-Tracker: liefert die Issues aus globalThis.__fakeTracker.issues und hält fest, was der Server von ihm will.
// Fehler lassen sich je Methode einstellen (`listError`, `setStatusError`, `linkError`, `commentError`), ein Fehler je Projekt über `listErrorFor`.
export default function factory() {
  const state = (globalThis.__fakeTracker ??= {});
  state.issues ??= [];
  state.calls ??= [];
  return {
    id: "fake-tracker",
    listIssues: async (query) => {
      state.calls.push({ method: "listIssues", query: { ...query } });
      if (state.listError) throw new Error(state.listError);
      if (state.listErrorFor?.[query.project]) throw new Error(state.listErrorFor[query.project]);
      return state.issues.filter((i) => i.project === query.project && i.labels.includes(query.label)).map(({ project, ...issue }) => issue);
    },
    comment: async (externalId, body) => {
      state.calls.push({ method: "comment", externalId, body });
      if (state.commentError) throw new Error(state.commentError);
    },
    setStatus: async (externalId, status) => {
      state.calls.push({ method: "setStatus", externalId, status });
      if (state.setStatusError) throw new Error(state.setStatusError);
    },
    link: async (externalId, url, title) => {
      state.calls.push({ method: "link", externalId, url, title });
      if (state.linkError) throw new Error(state.linkError);
    },
  };
}
