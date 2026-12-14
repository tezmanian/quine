import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { GiteaProvider } from "../../src/index.js";
// Nur im Test: das Tracker-Plugin gegen dieselbe Instanz prüfen (keine Abhängigkeit im Paket, nur ein relativer Import der Quelle).
import { GiteaIssuesProvider } from "../../../tracker-gitea-issues/src/index.js";

/**
 * Integrationstest gegen eine ECHTE Gitea-Instanz. Läuft nur mit gesetzter Umgebung, sonst wird er übersprungen:
 *
 *   QUINE_TEST_GITEA=http://localhost:3000        Basis-Adresse der Instanz (von außen gestartet, der Test startet nichts)
 *   QUINE_TEST_GITEA_TOKEN=<Token>                Token eines Testkontos (Scopes: write:repository, write:issue, write:user)
 *   QUINE_TEST_GITEA_CA=<pfad>                    optional: PEM der eigenen CA
 *
 * Ablauf des Containers: siehe README.md des Plugins. Der Test legt ein eigenes Repo an und löscht es am Ende.
 */
const BASE = process.env["QUINE_TEST_GITEA"];
const TOKEN = process.env["QUINE_TEST_GITEA_TOKEN"];
const CA = process.env["QUINE_TEST_GITEA_CA"];
const enabled = BASE !== undefined && BASE !== "" && TOKEN !== undefined && TOKEN !== "";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe.skipIf(!enabled)("Gitea (echte Instanz)", () => {
  const base = (BASE ?? "").replace(/\/+$/, "");
  const token = TOKEN ?? "";
  const stamp = Date.now().toString(36);
  const name = `quine-it-${stamp}`;
  let owner = "";
  let repoUrl = "";
  let workdir = "";
  const secrets = async (n: string): Promise<string | undefined> => (n === "GITEA_TOKEN" ? token : undefined);
  const scm = new GiteaProvider({ secrets, log: quiet, baseUrl: base, caFile: CA });
  const tracker = new GiteaIssuesProvider({ secrets, log: quiet, baseUrl: base, caFile: CA });

  async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${base}/api/v1${path}`, { method, headers: { Authorization: `token ${token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    const text = await res.text();
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }

  async function git(args: string[], cwd: string): Promise<string> {
    const { env } = await scm.gitAuth(repoUrl);
    return execFileSync("git", ["-c", "user.name=Quine", "-c", "user.email=quine@example.invalid", ...args], { cwd, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8" });
  }

  beforeAll(async () => {
    owner = (await api<{ login: string }>("GET", "/user")).login;
    await api("POST", "/user/repos", { name, auto_init: true, default_branch: "main", private: false });
    repoUrl = `${base}/${owner}/${name}`;
    workdir = mkdtempSync(join(tmpdir(), "quine-gitea-it-"));
    await git(["clone", await scm.cloneUrl(repoUrl), "repo"], workdir);
  }, 60_000);

  afterAll(async () => {
    if (workdir) rmSync(workdir, { recursive: true, force: true });
    if (owner) await api("DELETE", `/repos/${owner}/${name}`).catch(() => undefined);
  }, 60_000);

  it("Branch pushen (nur über gitAuth), PR öffnen, wiederholen, lesen, kommentieren, Dateien, Kopf", async () => {
    const dir = join(workdir, "repo");
    await git(["checkout", "-b", `quine/it-${stamp}`], dir);
    writeFileSync(join(dir, "datei.txt"), "hallo\n");
    await git(["add", "."], dir);
    await git(["commit", "-m", "Testdatei"], dir);
    await git(["push", "origin", `quine/it-${stamp}`], dir);
    expect(await git(["config", "--get-regexp", "extraheader"], dir).catch(() => "")).toBe("");

    const pr = await scm.openPullRequest({ repoUrl, branch: `quine/it-${stamp}`, base: "main", title: "Test (Quine)", body: "Integrationstest" });
    expect(pr.state).toBe("open");
    const again = await scm.openPullRequest({ repoUrl, branch: `quine/it-${stamp}`, base: "main", title: "Test (Quine)", body: "Integrationstest" });
    expect(again.number).toBe(pr.number);
    expect((await scm.getPullRequest(repoUrl, pr.number)).state).toBe("open");
    await scm.comment(repoUrl, pr.number, "Kommentar aus dem Integrationstest");
    expect(await scm.listPullRequestFiles(repoUrl, pr.number)).toContain("datei.txt");

    const head = await scm.getBranchHead(repoUrl, `quine/it-${stamp}`);
    const checks = await scm.getChecks(repoUrl, pr.number);
    expect(checks.headSha).toBe(head.sha);
    expect(Array.isArray(checks.runs)).toBe(true);
    expect(Array.isArray(await scm.listReviewFeedback(repoUrl, pr.number))).toBe(true);
    // Ohne Runner gibt es keine Status-Checks mit Lauf; sonst muss die Lauf-ID über die SHA aufgelöst werden (Run-Index ≠ API-ID, sobald es mehrere Repos gibt).
    // Das Feld der Lauf-Nummer (`run_number` oder `index_in_repo`) hängt von der Version ab und wird hier gegen die echte Instanz geprüft.
    for (const run of checks.runs.filter((r) => r.id.startsWith("status:") && r.id.endsWith(`:${head.sha}`))) {
      await expect(scm.getCheckLog(repoUrl, run.id, { maxBytes: 2000 })).resolves.toEqual(expect.any(String));
    }

    const merged = await scm.mergePullRequest(repoUrl, pr.number, { method: "squash", expectedHeadSha: head.sha, title: `Test (#${pr.number})` });
    expect(merged.sha).toMatch(/^[0-9a-f]{40}$/);
    expect((await scm.getPullRequest(repoUrl, pr.number)).state).toBe("merged");
    expect((await scm.getBranchHead(repoUrl)).sha).toBe(merged.sha);
    expect(Array.isArray(await scm.getCommitChecks(repoUrl, merged.sha))).toBe(true);
  }, 60_000);

  it("Sicherungs-Branch auflisten und löschen (idempotent)", async () => {
    const dir = join(workdir, "repo");
    await git(["push", "origin", `HEAD:refs/heads/quine-wip/it-${stamp}`], dir);
    const listed = await scm.listBranches(repoUrl, "quine-wip/");
    expect(listed.map((b) => b.name)).toContain(`quine-wip/it-${stamp}`);
    await scm.deleteBranch(repoUrl, `quine-wip/it-${stamp}`);
    await scm.deleteBranch(repoUrl, `quine-wip/it-${stamp}`);
    expect((await scm.listBranches(repoUrl, "quine-wip/")).map((b) => b.name)).not.toContain(`quine-wip/it-${stamp}`);
  }, 60_000);

  it("Tracker: Issues, Status-Label, Kommentare, Label-Ereignisse und Blocker", async () => {
    const project = `${owner}/${name}`;
    await api("POST", `/repos/${project}/labels`, { name: "quine", color: "#00aabb" });
    const issue = async (title: string, body = "") => (await api<{ number: number }>("POST", `/repos/${project}/issues`, { title, body, labels: [] })).number;
    const a = await issue("A");
    const b = await issue("B", `Hinweis\nBlocked by: #${a}`);
    const labelId = (await api<{ id: number; name: string }[]>("GET", `/repos/${project}/labels`)).find((l) => l.name === "quine")?.id;
    await api("POST", `/repos/${project}/issues/${b}/labels`, { labels: [labelId] });

    const listed = await tracker.listIssues({ project, label: "quine" });
    expect(listed.map((i) => i.externalId)).toEqual([`${project}#${b}`]);
    const id = `${project}#${b}`;
    await tracker.comment(id, "Kommentar");
    await tracker.link(id, "https://example.org/pr/1", "PR");
    expect((await tracker.listComments(id)).map((c) => c.body)[0]).toBe("Kommentar");

    await tracker.setStatus(id, "planning");
    await tracker.setStatus(id, "running");
    const labels = (await tracker.listIssues({ project, label: "quine" }))[0]?.labels ?? [];
    expect(labels).toContain("quine:running");
    expect(labels).not.toContain("quine:planning");
    const events = await tracker.listLabelEvents(id);
    expect(events.some((e) => e.label === "quine:planning" && e.action === "added" && e.actor === owner)).toBe(true);
    expect(events.some((e) => e.label === "quine:planning" && e.action === "removed")).toBe(true);

    // Rückfall: Zeile „Blocked by:“ im Text; offenes Ticket blockiert, geschlossenes gilt als erledigt.
    expect(await tracker.listBlockers(id)).toEqual([{ externalId: `${project}#${a}`, closed: false }]);
    await api("PATCH", `/repos/${project}/issues/${a}`, { state: "closed" });
    expect(await tracker.listBlockers(id)).toEqual([{ externalId: `${project}#${a}`, closed: true, closeReason: "completed" }]);

    await tracker.setStatus(id, "done");
    expect((await api<{ state: string }>("GET", `/repos/${project}/issues/${b}`)).state).toBe("closed");
  }, 60_000);
});

describe.skipIf(enabled)("Gitea (echte Instanz): übersprungen", () => {
  it("läuft nur mit QUINE_TEST_GITEA und QUINE_TEST_GITEA_TOKEN", () => {
    expect(enabled).toBe(false);
  });
});
