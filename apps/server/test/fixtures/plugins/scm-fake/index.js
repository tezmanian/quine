// Fake-SCM: hält fest, was der Server von ihm will. Der Test steuert sie über globalThis.__fakeScm.
export default function factory(ctx) {
  const state = (globalThis.__fakeScm ??= {});
  state.calls ??= [];
  state.prStates ??= {};
  state.nextNumber ??= 1;
  state.config = ctx.config;
  ctx.log?.debug("Octokit", { message: "request" }); // wie die echten GitHub-Plugins: Octokit nur auf debug
  const url = (n) => `https://example.test/acme/widgets/pull/${n}`;
  const scm = {
    id: "fake-scm",
    cloneUrl: async (repoUrl) => {
      if (repoUrl.includes("/bad-shape")) throw new Error("Form der Repo-URL nicht erlaubt");
      return repoUrl;
    },
    gitAuth: async () => ({ env: {} }),
    openPullRequest: async (input) => {
      state.calls.push({ method: "openPullRequest", input });
      if (state.openError) throw new Error(state.openError);
      if (state.openErrorFor?.[input.repoUrl]) throw new Error(state.openErrorFor[input.repoUrl]);
      const number = state.nextNumber++;
      state.prStates[number] = "open";
      return { number, url: url(number), state: "open" };
    },
    getPullRequest: async (repoUrl, number) => {
      state.calls.push({ method: "getPullRequest", repoUrl, number });
      if (state.getError) throw new Error(state.getError);
      const mergeable = state.mergeable?.[number];
      return { number, url: url(number), state: state.prStates[number] ?? "open", ...(mergeable === undefined ? {} : { mergeable }) };
    },
    comment: async (repoUrl, number, body) => {
      state.calls.push({ method: "comment", repoUrl, number, body });
      if (state.commentError) throw new Error(state.commentError);
    },
  };
  // CI-Methoden (Entscheidung 0022) nur mit `withChecks` (Option scmWithChecks von setup); `noRerun` lässt rerunFailedChecks weg.
  // `checks[number]` = { headSha, runs }; `logs[checkId]` = Text; `checksErrorFor[number]`, `logError`, `rerunError`/`rerunStatus` stellen Fehler ein.
  // `onRerun()` darf den Zustand verändern (z. B. neue Läufe erscheinen lassen).
  if (state.withChecks) {
    state.checks ??= {};
    state.logs ??= {};
    scm.getChecks = async (repoUrl, number) => {
      state.calls.push({ method: "getChecks", repoUrl, number });
      if (state.checksErrorFor?.[number]) throw new Error(state.checksErrorFor[number]);
      return structuredClone(state.checks[number] ?? { headSha: "0".repeat(40), runs: [] });
    };
    scm.getCheckLog = async (repoUrl, checkId, opts) => {
      state.calls.push({ method: "getCheckLog", repoUrl, checkId, opts });
      if (state.logError) throw new Error(state.logError);
      return state.logs[checkId] ?? "";
    };
    // Annotations eines Laufs (Zusatzmethode außerhalb des SDK): `annotations[checkId]`, `annotationsError` stellt einen Fehler ein, `noAnnotations` lässt die Methode weg
    if (!state.noAnnotations) {
      scm.getCheckAnnotations = async (repoUrl, checkId) => {
        state.calls.push({ method: "getCheckAnnotations", repoUrl, checkId });
        if (state.annotationsError) throw new Error(state.annotationsError);
        return structuredClone(state.annotations?.[checkId] ?? []);
      };
    }
    if (!state.noRerun) {
      scm.rerunFailedChecks = async (repoUrl, number) => {
        state.calls.push({ method: "rerunFailedChecks", repoUrl, number });
        if (state.rerunError) throw Object.assign(new Error(state.rerunError), { status: state.rerunStatus });
        state.onRerun?.();
      };
    }
  }
  // Review (Entscheidung 0022, Baustein B) nur mit `withReviews` (Option scmWithReviews von setup).
  // `reviews[number]` = Liste von ReviewFeedback; `reviewsError` stellt einen Fehler ein. `since` wird in den Aufrufen festgehalten (kein Filter).
  if (state.withReviews) {
    state.reviews ??= {};
    scm.listReviewFeedback = async (repoUrl, number, opts) => {
      state.calls.push({ method: "listReviewFeedback", repoUrl, number, since: opts?.since });
      if (state.reviewsError) throw new Error(state.reviewsError);
      return structuredClone(state.reviews[number] ?? []);
    };
  }
  // Auto-Merge (Entscheidung 0030) nur mit `withMerge` (Option scmWithMerge von setup).
  // `files[number]` = Pfade; `commitChecks[sha]` = Läufe; `behind[number]` = Commits hinter dem Basis-Branch; `mergeError` = { status, message };
  // `onMerge(number)` darf den Zustand verändern; `headAtMerge[number]` = Kopf, den der Hoster beim Merge sieht (sonst der von `checks`).
  // Hinweis auf neue Version (Zusatz des GitHub-Plugins): nur mit `baseCompare` (`result` = Antwort, `error` = Fehlertext)
  if (state.baseCompare) {
    scm.compareToBase = async (repoUrl, sha, base) => {
      state.calls.push({ method: "compareToBase", repoUrl, sha, base });
      if (state.baseCompare.error) throw new Error(state.baseCompare.error);
      return structuredClone(state.baseCompare.result);
    };
  }
  if (state.withMerge) {
    state.files ??= {};
    state.commitChecks ??= {};
    state.behind ??= {};
    state.merged ??= [];
    scm.listPullRequestFiles = async (repoUrl, number) => {
      state.calls.push({ method: "listPullRequestFiles", repoUrl, number });
      if (state.filesFail) throw new Error("PR-Dateien nicht lesbar");
      return [...(state.files[number] ?? ["src/a.ts"])];
    };
    // Vergleich zweier Commits (noch nicht im SDK): nur mit `compare` (Schlüssel `<base>..<head>` → Pfade)
    if (state.compare) {
      scm.compareCommits = async (repoUrl, base, head) => {
        state.calls.push({ method: "compareCommits", repoUrl, base, head });
        return [...(state.compare[`${base}..${head}`] ?? ["src/a.ts"])];
      };
    }
    scm.getCommitChecks = async (repoUrl, sha) => {
      state.calls.push({ method: "getCommitChecks", repoUrl, sha });
      if (state.commitChecksError) throw new Error(state.commitChecksError);
      return structuredClone(state.commitChecks[sha] ?? []);
    };
    // Neustart der fehlgeschlagenen Läufe eines Commits (noch nicht im SDK): `noCommitRerun` lässt die Methode weg, `commitRerunError` stellt einen Fehler ein, `onCommitRerun(sha)` darf den Zustand verändern
    if (!state.noCommitRerun) {
      scm.rerunCommitChecks = async (repoUrl, sha) => {
        state.calls.push({ method: "rerunCommitChecks", repoUrl, sha });
        if (state.commitRerunError) throw new Error(state.commitRerunError);
        state.onCommitRerun?.(sha);
        return state.commitRerunCount;
      };
    }
    // Kopf des Standard-Branches (noch nicht im SDK): `mainHead` (SHA, Standard 40 × a); `noMainHead` lässt die Methode weg, `mainHeadError` stellt einen Fehler ein
    if (!state.noMainHead) {
      scm.getBranchHead = async (repoUrl, branch) => {
        state.calls.push({ method: "getBranchHead", repoUrl, branch });
        if (state.mainHeadError) throw new Error(state.mainHeadError);
        return { sha: state.mainHead ?? "a".repeat(40) };
      };
    }
    // Diff für den Reiter „Änderungen“ (Zusatz des GitHub-Plugins): nur mit `withDiff` (Option scmWithDiff); `diffs[number]` = ScmDiff, `diffError` = Fehlertext
    if (state.withDiff) {
      scm.getPullRequestDiff = async (repoUrl, number) => {
        state.calls.push({ method: "getPullRequestDiff", repoUrl, number });
        if (state.diffError) throw new Error(state.diffError);
        const diff = state.diffs?.[number];
        if (!diff) throw new Error("kein Diff");
        return structuredClone(diff);
      };
    }
    scm.commitsBehindBase = async (repoUrl, number) => {
      state.calls.push({ method: "commitsBehindBase", repoUrl, number });
      return { headSha: state.checks?.[number]?.headSha ?? "0".repeat(40), behindBy: state.behind[number] ?? 0 };
    };
    // Mit `withStaleness` (Option scmWithStaleness): `staleness` wie im GitHub-Plugin; `files[number]` = Dateien des PR, `mainFiles[number]` = Dateien von main, `stalenessTruncated`
    if (state.withStaleness) {
      state.mainFiles ??= {};
      scm.staleness = async (repoUrl, number) => {
        state.calls.push({ method: "staleness", repoUrl, number });
        return { headSha: state.checks?.[number]?.headSha ?? "0".repeat(40), behindBy: state.behind[number] ?? 0, prFiles: [...(state.files[number] ?? ["src/a.ts"])], mainFiles: [...(state.mainFiles[number] ?? [])], ...(state.stalenessTruncated ? { truncated: true } : {}) };
      };
    }
    scm.mergePullRequest = async (repoUrl, number, opts) => {
      state.calls.push({ method: "mergePullRequest", repoUrl, number, opts });
      state.onMerge?.(number);
      if (state.mergeError) throw Object.assign(new Error(state.mergeError.message), { status: state.mergeError.status });
      const head = state.headAtMerge?.[number] ?? state.checks?.[number]?.headSha;
      if (head !== opts.expectedHeadSha) throw Object.assign(new Error("Head branch was modified"), { status: 409 });
      state.prStates[number] = "merged";
      const sha = (state.mergeSha ?? "f").repeat(40).slice(0, 40);
      state.merged.push(number);
      return { sha };
    };
  }
  return scm;
}
