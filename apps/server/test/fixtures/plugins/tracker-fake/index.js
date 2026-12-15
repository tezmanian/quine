// Fake-Tracker: liefert die Issues aus globalThis.__fakeTracker.issues und hält fest, was der Server von ihm will.
// Fehler lassen sich je Methode einstellen (`listError`, `setStatusError`, `linkError`, `commentError`, `listCommentsError`, `listLabelEventsError`), ein Fehler je Projekt über `listErrorFor`.
// setStatus ändert die Labels der Issues wie das GitHub-Plugin; `applyStatusLabels = false` schaltet das ab.
// `blockers` (je externalId: [{ externalId, closed }]) liefert listBlockers, Fehler über `listBlockersError`; `noListBlockers = true` entfernt die Methode ganz.
// `comments` und `labelEvents` (je externalId) liefern listComments/listLabelEvents; `noLabelDecision = true` entfernt beide Methoden ganz.
export default function factory() {
  const state = (globalThis.__fakeTracker ??= {});
  state.issues ??= [];
  state.calls ??= [];
  state.comments ??= {};
  state.labelEvents ??= {};
  state.blockers ??= {};
  const tracker = {
    id: "fake-tracker",
    listIssues: async (query) => {
      state.calls.push({ method: "listIssues", query: { ...query } });
      if (state.listError) throw new Error(state.listError);
      if (state.listErrorFor?.[query.project]) throw new Error(state.listErrorFor[query.project]);
      const from = state.respectSince && query.since ? Date.parse(query.since) : undefined; // respectSince: wie GitHub nur Issues, die seit `since` geändert wurden
      return state.issues.filter((i) => i.project === query.project && i.labels.includes(query.label) && (from === undefined || Date.parse(i.updatedAt) >= from)).map(({ project, ...issue }) => issue);
    },
    comment: async (externalId, body) => {
      state.calls.push({ method: "comment", externalId, body });
      if (state.commentError) throw new Error(state.commentError);
    },
    setStatus: async (externalId, status) => {
      state.calls.push({ method: "setStatus", externalId, status });
      if (state.setStatusError) throw new Error(state.setStatusError);
      if (state.applyStatusLabels !== false) {
        // wie das GitHub-Plugin: alle anderen quine:-Labels weg, `quine:<status>` dran (außer dem Schalter-Label quine:pause)
        for (const issue of state.issues) {
          if (issue.externalId !== externalId) continue;
          issue.labels = [...issue.labels.filter((l) => (!l.startsWith("quine:") || l === "quine:pause")), `quine:${status}`];
        }
      }
    },
    link: async (externalId, url, title) => {
      state.calls.push({ method: "link", externalId, url, title });
      if (state.linkError) throw new Error(state.linkError);
    },
  };
  if (state.withCreateIssue) {
    // Erweiterung wie beim GitHub-Plugin (Entscheidung 0042): Tickets anlegen; `createIssueError` lässt es scheitern
    tracker.capabilities = async () => {
      if (state.capabilitiesError) throw new Error(state.capabilitiesError);
      return { createIssue: state.noCreateIssueCapability ? false : true, subIssues: false, blockers: false, issueTypes: false, nativeStatus: false };
    };
    tracker.createIssue = async (project, input) => {
      state.calls.push({ method: "createIssue", project, input: structuredClone(input) });
      if (state.createIssueError) throw new Error(state.createIssueError);
      const externalId = `${project}#${100 + state.issues.length}`;
      state.issues.push({ project, externalId, url: `https://example.test/${project}/issues/${100 + state.issues.length}`, title: input.title, body: input.body, labels: input.labels ?? [], updatedAt: "2026-12-13T10:00:00Z" });
      return { externalId, url: `https://example.test/${project}/issues/${externalId.split("#")[1]}` };
    };
  }
  if (!state.noLabelDecision) {
    tracker.listComments = async (externalId, opts) => {
      state.calls.push({ method: "listComments", externalId, opts: opts ? { ...opts } : undefined });
      if (state.listCommentsError) throw new Error(state.listCommentsError);
      return structuredClone(state.comments[externalId] ?? []);
    };
    tracker.listLabelEvents = async (externalId, opts) => {
      state.calls.push({ method: "listLabelEvents", externalId, opts: opts ? { ...opts } : undefined });
      if (state.listLabelEventsError) throw new Error(state.listLabelEventsError);
      return structuredClone(state.labelEvents[externalId] ?? []);
    };
  }
  if (!state.noListBlockers) {
    tracker.listBlockers = async (externalId) => {
      state.calls.push({ method: "listBlockers", externalId });
      if (state.listBlockersError) throw new Error(state.listBlockersError);
      return structuredClone(state.blockers[externalId] ?? []);
    };
  }
  if (state.withExtensions) {
    // Zusatzmethoden außerhalb des SDK (Tickets anlegen, Sub-Issues, Blocker, Suche nach Markierung)
    state.created ??= [];
    state.subIssues ??= [];
    state.blockLinks ??= [];
    state.milestone ??= "v1";
    tracker.capabilities = async () => ({ createIssue: true, subIssues: true, blockers: true, issueTypes: false, nativeStatus: false, ...state.extensionCaps });
    tracker.createIssue = async (project, input) => {
      state.calls.push({ method: "createIssue", project, title: input.title });
      if (state.createFailAfter !== undefined && state.created.length >= state.createFailAfter) throw new Error("Anlegen kaputt");
      const n = 100 + state.created.length;
      const created = { project, externalId: project + "#" + n, url: "https://example.test/" + project + "/issues/" + n, title: input.title, body: input.body, labels: [...(input.labels ?? [])], ...(input.milestone ? { milestone: input.milestone } : {}) };
      state.created.push(created);
      return { externalId: created.externalId, url: created.url };
    };
    tracker.addSubIssue = async (parent, child) => {
      state.calls.push({ method: "addSubIssue", parent, child });
      state.subIssues.push(parent + ">" + child);
    };
    tracker.addBlocker = async (id, blocker) => {
      state.calls.push({ method: "addBlocker", id, blocker });
      state.blockLinks.push(id + "<" + blocker);
    };
    tracker.getMilestone = async () => state.milestone;
    tracker.findIssueByMarker = async (_project, marker) => {
      const hit = state.created.find((c) => c.body.includes(marker));
      return hit ? { externalId: hit.externalId, url: hit.url } : undefined;
    };
  }
  return tracker;
}
