import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Run, Task } from "@quine/plugin-sdk";
import type { PullRequestRef } from "../src/pull-requests.js";
import { QualityStore } from "../src/quality-store.js";
import { silentLogger } from "../src/log.js";
import { TOKEN, ofType, pushResult, setup, sleep, tempDir, transitions, type Harness } from "./helpers.js";

type ErrorReply = { error: { code: string; message: string; details?: unknown } };
type RunView = Run;
type TaskWithPr = Task & { pullRequest?: PullRequestRef };

/** Aufgabe bis zum laufenden Build-Job bringen (Autopilot: kein Freigabeschritt). */
async function building(h: Harness, over: Record<string, unknown> = {}) {
  const p = await h.project({ automation: "autopilot", ...over });
  const t = await h.task(p.id, { title: "Login bauen", body: "mit E-Mail" });
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein Build-Job");
  return { p, t, claim };
}
const complete = (h: Harness, claim: { job: { id: string; lockToken?: string | undefined } }, result: unknown) =>
  h.worker<{ pullRequest?: PullRequestRef } & ErrorReply>(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result });

describe("complete eines build-Jobs: Pull Request", () => {
  it("öffnet den PR (Branch, Basis main, Titel, Text), speichert ihn am Lauf, Aufgabe → in-review, API zeigt den Link", async () => {
    const h = await setup();
    const { t, claim } = await building(h);
    const r = await complete(h, claim, pushResult(t.id, { summary: "Login ist da", files: ["src/login.ts", "test/login.test.ts"] }));
    expect(r.status).toBe(200);
    expect(r.json.pullRequest).toEqual({ number: 1, url: "https://example.test/acme/widgets/pull/1" });

    const open = h.scm.calls.filter((c) => c["method"] === "openPullRequest");
    expect(open).toHaveLength(1);
    const input = open[0]?.["input"] as { repoUrl: string; branch: string; base: string; title: string; body: string };
    expect(input).toMatchObject({ repoUrl: "https://example.test/repo.git", branch: `quine/${t.id}`, base: "main", title: "Login bauen" });
    expect(input.body).toContain("## Ziel");
    expect(input.body).toContain("mit E-Mail");
    expect(input.body).toContain("## Plan");
    expect(input.body).toContain("- `src/login.ts`");
    expect(input.body).toContain("Login ist da");
    expect(input.body).toContain(`Erstellt von Quine, Aufgabe ${t.id}`);

    expect(await h.getTask(t.id)).toMatchObject({ status: "in-review", pullRequest: { number: 1, url: "https://example.test/acme/widgets/pull/1" } });
    expect(transitions(h.events, t.id).at(-1)).toBe("run-succeeded→in-review");
    const run = await h.getRun(claim.run.id);
    expect(run).toMatchObject({ status: "succeeded", summary: "Login ist da", pullRequest: { number: 1 } });
    expect((await h.api<RunView[]>("GET", `/api/tasks/${t.id}/runs`)).json.at(-1)?.pullRequest?.number).toBe(1);
    expect((await h.api<TaskWithPr[]>("GET", "/api/tasks")).json[0]?.pullRequest?.number).toBe(1);
  });

  it("Plan-Jobs öffnen keinen PR und ignorieren push", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot" });
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "x" }, ...pushResult(t.id) } });
    expect(r.status).toBe(200);
    expect(h.scm.calls).toEqual([]);
  });

  it("Basis-Branch kommt aus defaultBase des SCM-Plugins (plugins.json)", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "plugins.json"), JSON.stringify({ "@quine/plugin-scm-fake": { defaultBase: "develop" } }));
    const h = await setup({ config: { dataDir: dir } });
    const { t, claim } = await building(h);
    expect((await complete(h, claim, pushResult(t.id))).status).toBe(200);
    expect((h.scm.calls[0]?.["input"] as { base: string }).base).toBe("develop");
  });

  it.each([
    ["push fehlt", (_id: string) => ({ summary: "ohne Push" }), /result\.push fehlt/],
    ["falscher Branch", (_id: string) => ({ push: { branch: "main", commit: "a".repeat(40) } }), /quine\//],
    ["fremder Branch einer anderen Aufgabe", (_id: string) => ({ push: { branch: "quine/andere", commit: "a".repeat(40) } }), /quine\//],
    ["ungültiger Commit", (id: string) => ({ push: { branch: `quine/${id}`, commit: "kein-sha" } }), /invalid_request|Ungültige Anfrage|Commit/],
  ])("%s: 400, kein PR, Job bleibt gesperrt (der Worker kann ihn fehlschlagen lassen)", async (_label, make, message) => {
    const h = await setup();
    const { t, claim } = await building(h);
    const r = await complete(h, claim, make(t.id));
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.json)).toMatch(message);
    expect(h.scm.calls).toEqual([]);
    expect((await h.getTask(t.id)).status).toBe("running");
    expect((await h.quine.storage.jobs.get(claim.job.id))?.status).toBe("locked");
  });

  it("falscher Sperr-Token: 409, und es wird kein PR geöffnet", async () => {
    const h = await setup();
    const { t, claim } = await building(h);
    const r = await h.worker<ErrorReply>(`/jobs/${claim.job.id}/complete`, { lockToken: "geraten", result: pushResult(t.id) });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("lock_lost");
    expect(h.scm.calls).toEqual([]);
  });

  it("der Hoster lehnt ab: 422 pull_request_failed mit der Meldung, nichts ist gespeichert; ein neuer Versuch klappt", async () => {
    const h = await setup();
    const { t, claim } = await building(h);
    h.scm.openError = "GitHub: Pull Request öffnen fehlgeschlagen (HTTP 403)";
    const r = await complete(h, claim, pushResult(t.id));
    expect(r.status).toBe(422);
    expect(r.json.error).toMatchObject({ code: "pull_request_failed", message: expect.stringContaining("HTTP 403") });
    expect((await h.getTask(t.id)).status).toBe("running");
    expect(await h.getRun(claim.run.id)).toMatchObject({ status: "running" });
    expect(((await h.getRun(claim.run.id)) as RunView).pullRequest).toBeUndefined();

    delete h.scm.openError;
    expect((await complete(h, claim, pushResult(t.id))).status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("zweite Umsetzung (nach changes-requested): der vorhandene PR wird weiterbenutzt und kommentiert, kein zweiter geöffnet", async () => {
    const h = await setup();
    const { t, claim } = await building(h, { automation: "semi-auto" });
    expect((await complete(h, claim, pushResult(t.id, { summary: "erste Fassung" }))).json.pullRequest?.number).toBe(1);

    await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t.id, "changes-requested", out, "bitte ändern"));
    await h.queued(t.id); // neuer Plan, Freigabe, Start
    const second = await h.claim({ kinds: ["build"] });
    expect(second?.run.id).not.toBe(claim.run.id);
    const r = await complete(h, second as NonNullable<typeof second>, pushResult(t.id, { summary: "zweite Fassung", push: { branch: `quine/${t.id}`, commit: "b".repeat(40) } }));
    expect(r.status).toBe(200);
    expect(r.json.pullRequest).toEqual({ number: 1, url: "https://example.test/acme/widgets/pull/1" });

    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(1);
    const comments = h.scm.calls.filter((c) => c["method"] === "comment");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ number: 1 });
    expect(String(comments[0]?.["body"])).toContain("bbbbbbbbbbbb");
    expect(String(comments[0]?.["body"])).toContain("zweite Fassung");
    expect(((await h.getRun(second?.run.id ?? "")) as RunView).pullRequest?.number).toBe(1);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("war der frühere PR inzwischen gemergt oder geschlossen, wird ein neuer geöffnet", async () => {
    const h = await setup();
    const { t, claim } = await building(h, { automation: "semi-auto" });
    await complete(h, claim, pushResult(t.id));
    h.scm.prStates[1] = "closed";
    await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t.id, "changes-requested", out));
    await h.queued(t.id);
    const second = await h.claim({ kinds: ["build"] });
    const r = await complete(h, second as NonNullable<typeof second>, pushResult(t.id));
    expect(r.json.pullRequest?.number).toBe(2);
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(2);
  });
});

describe("Neustart nach geschlossenem Pull Request (Entscheidung 0025)", () => {
  it("Abbruch durch geschlossenen PR → retry → neuer Plan (trotz freigegebenem Plan) → Bau → neuer PR, obwohl der Branch quine/<Aufgabe> schon besteht", async () => {
    const h = await setup();
    const { t, claim } = await building(h, { automation: "semi-auto" });
    expect((await complete(h, claim, pushResult(t.id))).json.pullRequest?.number).toBe(1);
    h.scm.prStates[1] = "closed";
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(t.id)).status).toBe("cancelled");
    expect((await h.quine.storage.plans.list({ taskId: t.id })).some((p) => p.approval?.decision === "approved")).toBe(true);

    expect((await h.api("POST", `/api/tasks/${t.id}/retry`, {})).status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("planning");
    await h.queued(t.id); // neuer Plan, Freigabe, Start
    const second = await h.claim({ kinds: ["build"] });
    expect(second?.run.id).not.toBe(claim.run.id);
    const r = await complete(h, second as NonNullable<typeof second>, pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: "c".repeat(40) } }));
    expect(r.status).toBe(200);
    expect(r.json.pullRequest?.number).toBe(2);
    const open = h.scm.calls.filter((c) => c["method"] === "openPullRequest");
    expect(open).toHaveLength(2);
    expect((open[1]?.["input"] as { branch: string }).branch).toBe(`quine/${t.id}`);
    expect((await h.getTask(t.id)).status).toBe("in-review");
  });

  it("cancelled kann nicht noch einmal abgebrochen werden, done nicht neu gestartet", async () => {
    const h = await setup();
    const { t, claim } = await building(h);
    await complete(h, claim, pushResult(t.id));
    h.scm.prStates[1] = "closed";
    await h.quine.pullRequests.pollOnce();
    expect((await h.api("POST", `/api/tasks/${t.id}/cancel`, {})).status).toBe(409);
  });
});

describe("Abfrage der Pull Requests", () => {
  async function inReview(h: Harness, over: Record<string, unknown> = {}) {
    const { t, claim } = await building(h, over);
    await complete(h, claim, pushResult(t.id));
    return t;
  }

  it("gemergt → merged → done; geschlossen ohne Merge → pr-closed → cancelled; offen → bleibt in-review", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 3 });
    const ids: string[] = [];
    for (const title of ["A", "B", "C"]) {
      const t = await h.task(p.id, { title });
      await h.queued(t.id);
      const claim = await h.claim({ kinds: ["build"] });
      expect(claim?.task.id).toBe(t.id);
      await complete(h, claim as NonNullable<typeof claim>, pushResult(t.id));
      ids.push(t.id);
    }
    h.scm.prStates[1] = "merged";
    h.scm.prStates[2] = "closed";
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(ids[0] as string)).status).toBe("done");
    expect((await h.getTask(ids[1] as string)).status).toBe("cancelled");
    expect((await h.getTask(ids[2] as string)).status).toBe("in-review");
    expect(transitions(h.events, ids[0] as string).at(-1)).toBe("merged→done");
    expect(transitions(h.events, ids[1] as string).at(-1)).toBe("pr-closed→cancelled");
    expect(ofType(h.events, "task.status").filter((e) => e.taskId === ids[2]).at(-1)?.status).toBe("in-review");
  });

  it("beobachteter Merge (ohne Kopf) schreibt die Basis aus dem jüngsten Ergebnis fort; Scorecard aus: nichts", async () => {
    for (const on of [true, false]) {
      const h = await setup();
      const t = await inReview(h);
      if (on) expect((await h.api("PATCH", `/api/projects/${t.projectId}/settings`, { "quality.scorecard": true })).status).toBe(200);
      const info = { taskId: t.id, projectId: t.projectId };
      const head = "a".repeat(40);
      if (on) await h.quine.quality.accept(info, { headSha: head, checks: [{ id: "lint", state: "ok", value: 3 }] });
      h.scm.prStates[1] = "merged";
      await h.quine.pullRequests.pollOnce();
      expect((await h.getTask(t.id)).status).toBe("done");
      const store = new QualityStore({ dataDir: h.dataDir, log: silentLogger, now: () => new Date() });
      const base = await store.latestBaseline(t.projectId);
      if (on) expect(base).toMatchObject({ sha: head, measures: [{ id: "lint", value: 3 }] });
      else expect(base).toBeUndefined();
    }
  });

  it("ein Fehler beim Abfragen (Hoster nicht erreichbar) lässt die Aufgabe stehen; die nächste Runde klappt", async () => {
    const h = await setup();
    const t = await inReview(h);
    h.scm.getError = "GitHub: nicht erreichbar";
    h.scm.prStates[1] = "merged";
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(t.id)).status).toBe("in-review");
    delete h.scm.getError;
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(t.id)).status).toBe("done");
  });

  it("Aufgaben ohne PR werden nicht abgefragt, auch nicht in planning oder queued", async () => {
    const h = await setup();
    const p = await h.project({ automation: "autopilot", maxParallelRuns: 3 });
    const planning = await h.task(p.id); // planning (Plan-Job offen)
    const queued = await h.task(p.id);
    await h.queued(planning.id); // erste Aufgabe: Plan fertig, im Autopilot queued
    expect((await h.getTask(planning.id)).status).toBe("queued");
    expect((await h.getTask(queued.id)).status).toBe("planning");
    await h.quine.pullRequests.pollOnce();
    expect(h.scm.calls).toEqual([]);
  });

  it("wurde die Aufgabe inzwischen anders bewegt (abgebrochen), ändert die Abfrage nichts", async () => {
    const h = await setup();
    const t = await inReview(h);
    h.scm.prStates[1] = "merged";
    await h.api("POST", `/api/tasks/${t.id}/cancel`);
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(t.id)).status).toBe("cancelled");
  });

  it("start() fragt alle QUINE_PR_POLL_MS ab, stop() hört auf; prPollMs 0 schaltet ab", async () => {
    const h = await setup({ config: { prPollMs: 25 } });
    const t = await inReview(h);
    h.quine.pullRequests.start();
    h.scm.prStates[1] = "merged";
    for (let i = 0; i < 100 && (await h.getTask(t.id)).status !== "done"; i++) await sleep(20);
    expect((await h.getTask(t.id)).status).toBe("done");
    await h.quine.pullRequests.stop();
    const calls = h.scm.calls.length;
    await sleep(80);
    expect(h.scm.calls.length).toBe(calls);

    const off = await setup({ config: { prPollMs: 0 } });
    const t2 = await inReview(off);
    off.quine.pullRequests.start();
    off.scm.prStates[1] = "merged";
    await sleep(100);
    expect((await off.getTask(t2.id)).status).toBe("in-review");
  });

  it("QUINE_PR_POLL_MS ist einstellbar, Standard 60 s", async () => {
    expect((await setup()).quine.config.prPollMs).toBe(60_000);
    expect((await setup({ env: { QUINE_PR_POLL_MS: "1500" } })).quine.config.prPollMs).toBe(1500);
  });
});

describe("Projekt anlegen: repoUrl gegen die Hosts des SCM-Plugins (Entscheidung 0011, Punkt 4)", () => {
  const base = { name: "P", scmPlugin: "@quine/plugin-scm-fake" };

  it("erlaubter Host: 201", async () => {
    const h = await setup();
    expect((await h.api("POST", "/api/projects", { ...base, repoUrl: "https://example.test/acme/widgets" })).status).toBe(201);
  });

  it.each([
    ["fremder Host", "https://evil.test/acme/widgets", "repo_host_not_allowed"],
    ["Host mit erlaubtem Namen als Teil", "https://example.test.evil.test/a/b", "repo_host_not_allowed"],
    ["http statt https", "http://example.test/acme/widgets", "invalid_repo_url"],
    ["ssh", "ssh://git@example.test/acme/widgets", "invalid_repo_url"],
    ["Zugangsdaten in der URL", "https://user:pw@example.test/acme/widgets", "invalid_repo_url"],
    ["lokaler Pfad", "/srv/repo", "invalid_repo_url"],
    ["file-URL", "file:///srv/repo", "invalid_repo_url"],
    ["keine URL", "kein repo", "invalid_repo_url"],
    ["Form, die das Plugin ablehnt", "https://example.test/bad-shape/x", "invalid_repo_url"],
  ])("%s: 400 %s, nichts wird gespeichert", async (_label, repoUrl, code) => {
    const h = await setup();
    const r = await h.api<ErrorReply>("POST", "/api/projects", { ...base, repoUrl });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe(code);
    expect((await h.api<unknown[]>("GET", "/api/projects")).json).toEqual([]);
  });

  it("unbekanntes oder kein-SCM-Plugin: 400 unknown_scm_plugin", async () => {
    const h = await setup();
    for (const scmPlugin of ["@quine/plugin-gibt-es-nicht", "@quine/plugin-storage-sqlite"]) {
      const r = await h.api<ErrorReply>("POST", "/api/projects", { name: "P", scmPlugin, repoUrl: "https://example.test/a/b" });
      expect([scmPlugin, r.status, r.json.error.code]).toEqual([scmPlugin, 400, "unknown_scm_plugin"]);
    }
  });

  it("Token der Worker-API steht in keiner Antwort", async () => {
    const h = await setup();
    const r = await h.api("POST", "/api/projects", { ...base, repoUrl: "https://evil.test/a/b" });
    expect(JSON.stringify(r.json)).not.toContain(TOKEN);
  });
});

describe("Hinweise der Secret-Prüfung im Text des Pull Requests", () => {
  it("result.warnings erscheinen als eigener Abschnitt, neutralisiert und gekürzt; ohne Hinweise kein Abschnitt", async () => {
    const h = await setup();
    const { t, claim } = await building(h);
    const r = await complete(h, claim, pushResult(t.id, { summary: "fertig", files: ["a.ts"], warnings: ["Secret-Muster in den Änderungen: GitHub-Token (ghp_) (gepusht, weil secrets.patterns = warn)", "Zeile\n## Falsche Überschrift @alle"] }));
    expect(r.status).toBe(200);
    const body = (h.scm.calls.find((c) => c["method"] === "openPullRequest")?.["input"] as { body: string }).body;
    expect(body).toContain("## Hinweise zur Secret-Prüfung");
    expect(body).toContain("- Secret-Muster in den Änderungen: GitHub-Token (ghp_)");
    expect(body).not.toContain("\n## Falsche Überschrift"); // in eine Zeile gezogen
    expect(body.indexOf("## Hinweise zur Secret-Prüfung")).toBeLessThan(body.indexOf("## Zusammenfassung des Agents"));

    const h2 = await setup();
    const second = await building(h2);
    await complete(h2, second.claim, pushResult(second.t.id, { summary: "fertig", files: ["a.ts"] }));
    expect((h2.scm.calls.find((c) => c["method"] === "openPullRequest")?.["input"] as { body: string }).body).not.toContain("Secret-Prüfung");
  });

  it("result.warnings: höchstens 20 Zeilen zu 300 Zeichen, nur Texte (sonst 400)", async () => {
    const h = await setup();
    const { t, claim } = await building(h);
    for (const warnings of [Array.from({ length: 21 }, () => "x"), ["y".repeat(301)], [1], "text"]) {
      const r = await complete(h, claim, pushResult(t.id, { warnings }));
      expect(r.status).toBe(400);
    }
  });
});

describe("Abfrage: fehlgeschlagene Aufgabe mit PR", () => {
  /** Aufgabe mit PR #1, danach ein Lauf, der scheitert: `failed`. */
  async function failedWithPr(h: Harness) {
    const { t, claim } = await building(h);
    await complete(h, claim, pushResult(t.id));
    for (const event of ["changes-requested", "run-started", "run-failed"] as const) await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t.id, event, out, "test"));
    expect((await h.getTask(t.id)).status).toBe("failed");
    return t;
  }

  it("PR gemergt → done (failed → done über merged)", async () => {
    const h = await setup();
    const t = await failedWithPr(h);
    h.scm.prStates[1] = "merged";
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(t.id)).status).toBe("done");
    expect(transitions(h.events, t.id).at(-1)).toBe("merged→done");
  });

  it("PR ohne Merge geschlossen → bleibt failed; offen → unverändert", async () => {
    const h = await setup();
    const t = await failedWithPr(h);
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(t.id)).status).toBe("failed");
    h.scm.prStates[1] = "closed";
    await h.quine.pullRequests.pollOnce();
    expect((await h.getTask(t.id)).status).toBe("failed");
  });
});

describe("complete: Lauf verworfen, weil sich der PR-Branch bewegt hat (fixOutcome branch-moved)", () => {
  it("Aufgabe mit PR: zurück nach in-review, Plan bleibt freigegeben, PR-Kommentar, kein failed", async () => {
    const h = await setup();
    const { t, claim } = await building(h);
    await complete(h, claim, pushResult(t.id));
    await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t.id, "changes-requested", out, "bitte ändern"));
    const second = await h.claim({ kinds: ["build"] });
    expect(second).toBeDefined();
    const r = await complete(h, second as NonNullable<typeof second>, { summary: "x", fixOutcome: { kind: "branch-moved" } });
    expect(r.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(transitions(h.events, t.id)).not.toContain("run-failed→failed");
    const plans = await h.quine.storage.plans.list({ taskId: t.id });
    expect(plans.at(-1)?.approval?.decision).toBe("approved");
    const comments = h.scm.calls.filter((c) => c["method"] === "comment");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ number: 1 });
    expect(String(comments[0]?.["body"])).toContain("Der Branch wurde inzwischen geändert; mein Lauf wurde verworfen.");
    expect(h.scm.calls.filter((c) => c["method"] === "openPullRequest")).toHaveLength(1);
  });

  it("ohne fix und ohne früheren PR: 400, der Worker scheitert wie bisher", async () => {
    const h = await setup();
    const { t, claim } = await building(h);
    const r = await complete(h, claim, { summary: "x", fixOutcome: { kind: "branch-moved" } });
    expect(r.status).toBe(400);
    expect((await h.getTask(t.id)).status).toBe("running");
    expect(h.scm.calls).toEqual([]);
  });
});

describe("Abfrage: PR endet, während die Aufgabe nach einem Änderungswunsch wieder plant", () => {
  type Stage = "planning" | "awaiting-approval" | "queued" | "running";

  /** Aufgabe mit PR #1, danach Änderungswunsch und weiter bis `stage`. */
  async function reopened(h: Harness, stage: Stage) {
    const { t, claim } = await building(h, { automation: "semi-auto" });
    await complete(h, claim, pushResult(t.id));
    await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t.id, "changes-requested", out, "bitte ändern"));
    let build: Awaited<ReturnType<Harness["claim"]>>;
    if (stage === "awaiting-approval") await h.planned(t.id);
    if (stage === "queued" || stage === "running") await h.queued(t.id);
    if (stage === "running") build = await h.claim({ kinds: ["build"] });
    expect((await h.getTask(t.id)).status).toBe(stage);
    return { t, build };
  }
  const plans = (h: Harness, id: string) => h.quine.storage.plans.list({ taskId: id });

  for (const stage of ["planning", "awaiting-approval", "queued", "running"] as const) {
    it(`gemergt in ${stage} → done, Läufe abgebrochen, offener Plan veraltet (system)`, async () => {
      const h = await setup();
      const { t, build } = await reopened(h, stage);
      const before = await plans(h, t.id);
      h.scm.prStates[1] = "merged";
      await h.quine.pullRequests.pollOnce();
      expect((await h.getTask(t.id)).status).toBe("done");
      expect(transitions(h.events, t.id).at(-1)).toBe("merged→done");
      const runs = await h.quine.storage.runs.list({ taskId: t.id });
      expect(runs.filter((r) => r.status === "running" || r.status === "queued")).toEqual([]);
      if (build) expect((await h.getRun(build.run.id)).status).toBe("cancelled");
      const open = (await plans(h, t.id)).filter((pl) => pl.approval?.by === "system");
      if (stage === "awaiting-approval") {
        expect(before.some((pl) => pl.approval === undefined)).toBe(true);
        expect(open).toHaveLength(1);
        expect(open[0]?.approval).toMatchObject({ by: "system", decision: "rejected", comment: "veraltet: Pull Request #1 wurde gemergt" });
      }
      expect((await plans(h, t.id)).filter((pl) => pl.approval === undefined && stage === "awaiting-approval")).toEqual([]);
      // Keine zweite Umsetzung: Es gibt keinen Job mehr
      expect(await h.claim({ kinds: ["build", "plan"] })).toBeUndefined();
    });

    it(`ohne Merge geschlossen in ${stage} → cancelled`, async () => {
      const h = await setup();
      const { t } = await reopened(h, stage);
      h.scm.prStates[1] = "closed";
      await h.quine.pullRequests.pollOnce();
      expect((await h.getTask(t.id)).status).toBe("cancelled");
      expect(transitions(h.events, t.id).at(-1)).toBe("pr-closed→cancelled");
      if (stage === "awaiting-approval") {
        expect((await plans(h, t.id)).at(-1)?.approval).toMatchObject({ by: "system", decision: "rejected", comment: "veraltet: Pull Request #1 wurde geschlossen" });
      }
      expect(await h.claim({ kinds: ["build", "plan"] })).toBeUndefined();
    });
  }

  it("offen: je Runde genau eine Abfrage, keine Review- oder CI-Auswertung außerhalb von in-review", async () => {
    const h = await setup();
    const { t } = await reopened(h, "awaiting-approval");
    h.scm.calls.length = 0;
    await h.quine.pullRequests.pollOnce();
    expect(h.scm.calls.map((c) => c.method)).toEqual(["getPullRequest"]);
    expect((await h.getTask(t.id)).status).toBe("awaiting-approval");
  });

  it("Rennen: Lauf meldet den Push nach dem erkannten Merge → 409, Aufgabe bleibt done, kein neuer PR, Heartbeat meldet cancel", async () => {
    const h = await setup();
    const { t, build } = await reopened(h, "running");
    const claim = build as NonNullable<typeof build>;
    h.scm.prStates[1] = "merged";
    await h.quine.pullRequests.pollOnce();
    const hb = await h.worker<{ cancel: boolean }>(`/jobs/${claim.job.id}/heartbeat`, { lockToken: claim.job.lockToken });
    if (hb.status === 200) expect(hb.json.cancel).toBe(true);
    else expect(hb.status).toBe(409);
    const opens = () => h.scm.calls.filter((c) => c["method"] === "openPullRequest").length;
    const before = opens();
    const r = await complete(h, claim, pushResult(t.id, { push: { branch: `quine/${t.id}`, commit: "d".repeat(40) } }));
    expect(r.status).toBe(409);
    expect(opens()).toBe(before);
    expect((await h.getTask(t.id)).status).toBe("done");
  });
});

describe("Kennzahl „übersehen“: Verdrahtung", () => {
  async function inReviewTask(h: Harness) {
    const { t, claim } = await building(h);
    await complete(h, claim, pushResult(t.id));
    return t;
  }

  it("Merge ruft noteMerged mit Aufgabe und PR-Nummer; Schließen ohne Merge nicht", async () => {
    const h = await setup();
    const spy = vi.spyOn(h.quine.reviewStats, "noteMerged");
    const a = await inReviewTask(h);
    const b = await inReviewTask(h);
    h.scm.prStates[2] = "closed";
    await h.quine.pullRequests.pollOnce();
    expect(spy).not.toHaveBeenCalled();
    h.scm.prStates[1] = "merged";
    await h.quine.pullRequests.pollOnce();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.slice(0, 2)).toEqual([a.id, 1]);
    expect(b.id).not.toBe(a.id);
  });

  it.each([
    ["review-agent", "vom Agenten", false],
    ["fix", "Reparatur", false],
    [undefined, "Bitte ändern", true],
    ["review", "aus dem PR-Review", true],
  ] as const)("requestChanges (Quelle %s, Kommentar %s): noteHumanChanges aufgerufen = %s", async (source, comment, called) => {
    const h = await setup();
    const spy = vi.spyOn(h.quine.reviewStats, "noteHumanChanges");
    const t = await inReviewTask(h);
    await h.quine.tasks.requestChanges(t.id, comment, source);
    if (called) expect(spy).toHaveBeenCalledWith(t.id, comment);
    else expect(spy).not.toHaveBeenCalled();
  });
});

describe("Abfrage: mergeable wird durchgereicht", () => {
  it("PR mit Konflikt (mergeable=false) und ohne Checks ⇒ Konflikt-Job wird vergeben, nicht auf CI gewartet", async () => {
    const h = await setup({ scmWithChecks: true });
    const { t, claim } = await building(h);
    const r = await complete(h, claim, pushResult(t.id, { summary: "fertig" }));
    const pr = r.json.pullRequest?.number ?? 0;
    (h.scm.checks ??= {})[pr] = { headSha: "1".repeat(40), runs: [] };
    (h.scm.mergeable ??= {})[pr] = false;
    await h.quine.pullRequests.pollOnce();
    const next = await h.claim({ kinds: ["build"] });
    expect(next?.fix).toMatchObject({ kind: "conflict", headSha: "1".repeat(40) });
  });
});
