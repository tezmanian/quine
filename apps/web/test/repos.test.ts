import { describe, expect, it } from "vitest";
import { addRepo, formsFromRepos, groupSummary, mainRepoId, moveRepo, removeRepo, reposBody, validateForms, type RepoForm } from "@/lib/repos";
import type { PrGroupMember, ProjectRepo } from "@/lib/types";

const repo = (id: string, over: Partial<ProjectRepo> = {}): ProjectRepo => ({ id, repoUrl: `https://example.test/acme/${id}.git`, scmPlugin: "@quine/plugin-scm-github", base: "", description: "", setupCommand: "", checks: { command: "" }, mergeOrder: 1, ...over });
const MAIN = { repoUrl: "https://example.test/acme/web.git" };
const ids = (forms: RepoForm[]) => forms.map((f) => `${f.id}:${f.mergeOrder}`);
const keys = (forms: RepoForm[], main = MAIN) => validateForms(forms, main).map((p) => p.key.replace("repos.error.", ""));

describe("Formular ↔ API", () => {
  it("sortiert nach Reihenfolge und gibt den Körper für PUT zurück", () => {
    const forms = formsFromRepos([repo("b", { mergeOrder: 2, checks: { command: "pnpm test" } }), repo("a", { mergeOrder: 1 })]);
    expect(ids(forms)).toEqual(["a:1", "b:2"]);
    expect(reposBody(forms)[1]).toEqual({ id: "b", repoUrl: "https://example.test/acme/b.git", scmPlugin: "@quine/plugin-scm-github", base: "", description: "", setupCommand: "", checks: { command: "pnpm test" }, mergeOrder: 2 });
  });

  it("Hinzufügen belegt das SCM-Plugin vor und nummeriert hinten; Entfernen nummeriert neu", () => {
    let forms = formsFromRepos([repo("a"), repo("b", { mergeOrder: 2 })]);
    forms = addRepo(forms, "@quine/plugin-scm-github");
    expect(forms[2]).toMatchObject({ id: "", scmPlugin: "@quine/plugin-scm-github", mergeOrder: 3 });
    expect(new Set(forms.map((f) => f.key)).size).toBe(3);
    forms = removeRepo(forms, forms[0]!.key);
    expect(ids(forms)).toEqual(["b:1", ":2"]);
  });

  it("Reihenfolge ändern: hoch/runter nummeriert neu, an den Rändern passiert nichts", () => {
    const forms = formsFromRepos([repo("a"), repo("b", { mergeOrder: 2 }), repo("c", { mergeOrder: 3 })]);
    expect(ids(moveRepo(forms, forms[2]!.key, -1))).toEqual(["a:1", "c:2", "b:3"]);
    expect(ids(moveRepo(forms, forms[0]!.key, 1))).toEqual(["b:1", "a:2", "c:3"]);
    expect(ids(moveRepo(forms, forms[0]!.key, -1))).toEqual(["a:1", "b:2", "c:3"]);
    expect(ids(moveRepo(forms, forms[2]!.key, 1))).toEqual(["a:1", "b:2", "c:3"]);
  });
});

describe("Prüfung wie im Server", () => {
  const ok = formsFromRepos([repo("api")]);
  it("gültig: keine Probleme", () => expect(keys(ok)).toEqual([]));
  it("ID-Muster, reserviert, Haupt-Repo, doppelt", () => {
    expect(keys(formsFromRepos([repo("Api")]))).toEqual(["idPattern"]);
    expect(keys(formsFromRepos([repo("")]))).toContain("idPattern");
    expect(keys(formsFromRepos([repo("git")]))).toEqual(["idReserved"]);
    expect(keys(formsFromRepos([repo("web", { repoUrl: "https://example.test/acme/other.git" })]))).toEqual(["idMain"]);
    expect(keys(formsFromRepos([repo("api"), repo("api", { repoUrl: "https://example.test/acme/x.git", mergeOrder: 2 })]))).toEqual(["idDuplicate"]);
  });
  it("URL doppelt (auch gleich dem Haupt-Repo, mit .git und Groß-/Kleinschreibung), mit Zugangsdaten, fehlend", () => {
    expect(keys(formsFromRepos([repo("api", { repoUrl: "https://EXAMPLE.test/acme/web" })]))).toEqual(["urlDuplicate"]);
    expect(keys(formsFromRepos([repo("api", { repoUrl: "https://u:p@example.test/acme/api.git" })]))).toEqual(["urlCredentials"]);
    expect(keys(formsFromRepos([repo("api", { repoUrl: "" })]))).toEqual(["urlMissing"]);
  });
  it("mehr als 5 weitere Repos", () => {
    const six = formsFromRepos(["a", "b", "c", "d", "e", "f"].map((id, n) => repo(id, { mergeOrder: n + 1 })));
    expect(keys(six)).toEqual(["tooMany"]);
  });
  it("Haupt-ID aus dem Namen der URL", () => {
    expect(mainRepoId("https://example.test/acme/Web_App.git")).toBe("web-app");
    expect(mainRepoId("")).toBe("main");
  });
});

describe("groupSummary", () => {
  const m = (repo: string, over: Partial<PrGroupMember> = {}): PrGroupMember => ({ repo, number: 1, url: "u", ...over });
  it("ohne Angaben: Anzahl, alles unbekannt, nie grün", () => {
    expect(groupSummary([m("a"), m("b"), m("c")])).toMatchObject({ count: 3, ci: "unknown", review: "unknown", merge: "none", state: "open" });
  });
  it("alle CI grün = passed; ein roter PR = failed; läuft = running", () => {
    expect(groupSummary([m("a", { ci: "passed" }), m("b", { ci: "passed" })]).state).toBe("passed");
    expect(groupSummary([m("a", { ci: "passed" }), m("b", { ci: "failed" })]).state).toBe("failed");
    expect(groupSummary([m("a", { ci: "passed" }), m("b", { ci: "running" })]).state).toBe("running");
    expect(groupSummary([m("a", { ci: "passed" }), m("b")]).ci).toBe("unknown");
  });
  it("Review: alle geprüft, einer offen", () => {
    expect(groupSummary([m("a", { review: "done" }), m("b", { review: "done" })]).review).toBe("passed");
    expect(groupSummary([m("a", { review: "done" }), m("b", { review: "pending" })]).review).toBe("running");
  });
  it("Merge: teilweise, ganz; Stopp geht vor", () => {
    const part = groupSummary([m("a", { merged: true }), m("b")], "merging");
    expect(part).toMatchObject({ merge: "partial", mergedCount: 1, state: "partial" });
    expect(groupSummary([m("a", { merged: true }), m("b", { merged: true })])).toMatchObject({ merge: "all", state: "merged" });
    expect(groupSummary([m("a", { merged: true }), m("b", { ci: "failed" })], "stopped").state).toBe("stopped");
  });
});
