/**
 * Echter Lauf (manuell, durch den Betreiber): Branch pushen und Pull Request öffnen, gegen ein GitHub-Test-Repo.
 *
 *   pnpm -r build
 *   export GITHUB_TOKEN=…                  # oder in <QUINE_DATA_DIR>/.env (Standard ./data/.env)
 *   pnpm --filter @quine/worker try-pr -- --repo owner/name [--cleanup] [--base main] [--report try-pr-ergebnis.md]
 *
 * Das Skript benutzt denselben Weg wie der Worker (Entscheidung 0011): `ScmProvider.cloneUrl`/`gitAuth` des GitHub-Plugins,
 * `commitAndPush` des Workers (Hooks aus, Zugangsdaten nur als Umgebung des Push-Prozesses) und danach `openPullRequest`,
 * `getPullRequest` und `comment`:
 *
 *   1. Test-Repo ansehen (Standard-Branch, Rechte des Tokens), flach klonen; prüfen, dass das Token nicht in `.git/config` steht.
 *   1b. Mit dem Docker-Sandbox-Plugin: `SandboxProvider.create({ repoUrl, branch, gitEnv })` gegen dasselbe Repo (auch privat),
 *      damit der Klon mit `gitEnv` wirklich geprüft wird: `hostPath` gesetzt, Klon vorhanden, die Zugangsdaten stehen weder
 *      in `.git/config` noch in `docker inspect` noch in der Umgebung des Containers. Braucht Docker; `--no-sandbox` überspringt den Schritt.
 *   2. Branch `quine/try-<zeit>` mit einer Datei (`quine-try/<zeit>.md`) committen und pushen.
 *   3. Pull Request öffnen, abfragen, kommentieren; ein zweites `openPullRequest` für denselben Branch liefert denselben PR.
 *   4. Die PR-URL ausgeben.
 *   5. Mit `--cleanup`: PR schließen, Branch löschen, beides prüfen. Ohne `--cleanup` bleiben PR und Branch zum Ansehen stehen
 *      (der Aufräum-Befehl steht am Ende der Ausgabe).
 *
 * Das Token wird nie ausgegeben (jede Zeile läuft durch `scrub`). Berechtigungen, die das fein granulierte Token braucht:
 * Contents und Pull requests je „Read and write“, nur für dieses Test-Repo.
 *
 * Exitcodes: 0 alles geprüft, 1 ein Schritt ist fehlgeschlagen, 2 Voraussetzung fehlt (Repo-Angabe, Token).
 * Braucht Node 22.18+ (führt .ts ohne Zusatzwerkzeug aus), Git und Internet für api.github.com und github.com.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DockerSandboxProvider, resolveConfig } from "@quine/plugin-sandbox-docker";
import { SAFE_GIT_ARGS, authSecrets, baseGitEnv, commitAndPush, runGit } from "@quine/worker";
import { GithubProvider, TOKEN_SECRET, scrub } from "@quine/plugin-scm-github";
import type { Logger } from "@quine/plugin-sdk";

function option(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

/** Token aus der Umgebung oder aus `<QUINE_DATA_DIR>/.env` (nur diese eine Variable wird gelesen). */
function readToken(): string | undefined {
  const fromEnv = process.env[TOKEN_SECRET];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const file = join(resolve(process.env["QUINE_DATA_DIR"] ?? "./data"), ".env");
  if (!existsSync(file)) return undefined;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = new RegExp(`^(?:export\\s+)?${TOKEN_SECRET}\\s*=\\s*(.*)$`).exec(line.trim());
    if (m?.[1] !== undefined) return m[1].trim().replace(/^(["'])(.*)\1$/, "$2") || undefined;
  }
  return undefined;
}

const repo = option("repo");
if (repo === undefined || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error("Aufruf: try-pr --repo owner/name [--cleanup] [--base main] [--report datei] [--no-sandbox]");
  process.exit(2);
}
const token = readToken();
if (token === undefined) {
  console.error(`${TOKEN_SECRET} fehlt: als Umgebungsvariable setzen oder in ${join(resolve(process.env["QUINE_DATA_DIR"] ?? "./data"), ".env")} eintragen.`);
  process.exit(2);
}
const secret: string = token;
const [owner, name] = repo.split("/") as [string, string];
const repoUrl = `https://github.com/${owner}/${name}`;

const lines: string[] = [];
const out = (text: string): void => {
  const clean = scrub(text, secret);
  lines.push(clean);
  console.log(clean);
};
const log: Logger = {
  debug() {},
  info() {},
  warn: (msg) => out(`  Warnung: ${msg}`),
  error: (msg) => out(`  Fehler: ${msg}`),
};
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const branch = `quine/try-${stamp}`;
const results: { step: string; ok: boolean; detail: string }[] = [];
async function step<T>(title: string, fn: () => Promise<T>): Promise<T | undefined> {
  const started = Date.now();
  try {
    const value = await fn();
    results.push({ step: title, ok: true, detail: `${Date.now() - started} ms` });
    out(`✔ ${title} (${Date.now() - started} ms)`);
    return value;
  } catch (error) {
    const message = scrub((error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0] ?? "", secret);
    results.push({ step: title, ok: false, detail: message });
    out(`✘ ${title}: ${message}`);
    return undefined;
  }
}

/** GitHub-REST ohne das Plugin, nur für das, was `ScmProvider` nicht kann (Repo ansehen, PR schließen, Branch löschen). */
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { authorization: `Bearer ${secret}`, accept: "application/vnd.github+json", "user-agent": "quine-try-pr", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

async function main(): Promise<number> {
  out(`# try-pr: ${repo}, Branch ${branch}, ${new Date().toISOString()}`);
  const scm = new GithubProvider({ secrets: async (n) => (n === TOKEN_SECRET ? secret : undefined), log });
  const work = mkdtempSync(join(tmpdir(), "quine-try-pr-"));
  let prNumber: number | undefined;
  try {
    const info = await step("Repo ansehen (Standard-Branch, Rechte des Tokens)", async () => {
      const r = await api("GET", `/repos/${owner}/${name}`);
      if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${String(r.json["message"] ?? "")}`);
      const permissions = (r.json["permissions"] ?? {}) as Record<string, boolean>;
      out(`  Standard-Branch: ${String(r.json["default_branch"])}, privat: ${String(r.json["private"])}, Rechte: push=${String(permissions["push"])}`);
      return { base: option("base") ?? String(r.json["default_branch"]) };
    });
    if (!info) return 1;

    const cloneUrl = await scm.cloneUrl(repoUrl);
    const auth = await scm.gitAuth(repoUrl);
    const dir = join(work, "klon");
    const git = (args: string[], env: Record<string, string> = {}, cwd = work, timeoutMs = 120_000) => runGit([...SAFE_GIT_ARGS, ...args], { cwd, env: { ...baseGitEnv(), ...env }, timeoutMs });

    const cloned = await step("Klonen (Zugangsdaten nur als Umgebung)", async () => {
      const r = await git(["clone", "--quiet", "--depth", "1", "--config", "core.autocrlf=false", "--config", "core.eol=lf", cloneUrl, dir], auth.env);
      if (r.code !== 0) throw new Error(r.stderr.split(/\r?\n/, 1)[0] || `Code ${r.code}`);
      const config = readFileSync(join(dir, ".git", "config"), "utf8");
      if (config.includes(secret) || /extraheader|authorization/i.test(config)) throw new Error("Zugangsdaten stehen in .git/config");
      out(`  .git/config enthält keine Zugangsdaten; remote.origin.url = ${cloneUrl}`);
    });
    void cloned;
    if (!results.at(-1)?.ok) return 1;

    if (!flag("no-sandbox")) {
      const sandbox = new DockerSandboxProvider(resolveConfig({ workDir: join(work, "sandboxes") }));
      let sandboxId: string | undefined;
      await step("Sandbox mit gitEnv anlegen (Klon auf dem Host, Zugangsdaten nur dort)", async () => {
        const ws = await sandbox.create({ repoUrl: cloneUrl, branch: branch + "-sbx", networkAllow: [], gitEnv: auth.env });
        sandboxId = ws.id;
        if (ws.hostPath === undefined || !existsSync(join(ws.hostPath, ".git"))) throw new Error("hostPath fehlt oder zeigt nicht auf einen Klon");
        out("  hostPath: " + ws.hostPath);
        const log = await ws.exec(["git", "log", "-1", "--format=%H"]);
        if (log.code !== 0 || log.stdout.trim() === "") throw new Error("im Container ist kein Klon zu sehen");
        const config = readFileSync(join(ws.hostPath, ".git", "config"), "utf8");
        if (config.includes(secret) || /extraheader|authorization/i.test(config)) throw new Error("Zugangsdaten stehen in .git/config");
        const inspect = await promisify(execFile)("docker", ["inspect", "quine-sbx-" + ws.id], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
        const containerEnv = await ws.exec(["env"]);
        const encoded = Buffer.from("x-access-token:" + secret).toString("base64");
        for (const text of [inspect.stdout, containerEnv.stdout]) {
          if (text.includes(secret) || text.includes(encoded)) throw new Error("Zugangsdaten sind im Container sichtbar");
        }
        out("  Klon vorhanden; Zugangsdaten nicht in .git/config, docker inspect und Umgebung des Containers");
      });
      if (sandboxId !== undefined) await sandbox.destroy(sandboxId).catch((e: unknown) => out("  Warnung: Sandbox nicht entfernt: " + (e instanceof Error ? e.message : String(e))));
      if (!results.at(-1)?.ok) return 1;
    }
    const head = await git(["rev-parse", "HEAD"], {}, dir);
    const baseSha = head.stdout.trim();
    if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseSha)) throw new Error("Startstand des Klons nicht lesbar");
    await git(["checkout", "--quiet", "-b", branch], {}, dir);

    mkdirSync(join(dir, "quine-try"), { recursive: true });
    writeFileSync(join(dir, "quine-try", `${stamp}.md`), `# Quine: Test des Pull-Request-Ablaufs\n\nErzeugt von try-pr am ${new Date().toISOString()}. Darf geschlossen und gelöscht werden.\n`);
    const pushed = await step(`Commit und Push von ${branch}`, async () => {
      const r = await commitAndPush({ dir, branch, startSha: baseSha, defaultSha: baseSha, remoteUrl: cloneUrl, auth: auth.env, secrets: authSecrets(auth.env), title: "Quine: Test des Pull-Request-Ablaufs", taskId: `try-${stamp}`, author: { name: "Quine", email: "quine@localhost" }, log });
      out(`  Commit ${r.commit}`);
      return r;
    });
    if (!pushed) return 1;

    const pr = await step("Pull Request öffnen", async () => {
      const opened = await scm.openPullRequest({ repoUrl, branch, base: info.base, title: "Quine: Test des Pull-Request-Ablaufs", body: "Erstellt von `try-pr` (Quine). Kann geschlossen werden." });
      prNumber = opened.number;
      out(`  PR #${opened.number}: ${opened.url} (${opened.state})`);
      return opened;
    });
    if (!pr) return 1;

    await step("Pull Request abfragen (offen)", async () => {
      const got = await scm.getPullRequest(repoUrl, pr.number);
      if (got.state !== "open") throw new Error(`Zustand ${got.state}, erwartet open`);
    });
    await step("Kommentar schreiben", async () => scm.comment(repoUrl, pr.number, "Kommentar von `try-pr`: Schreiben funktioniert."));
    await step("Zweites openPullRequest für denselben Branch liefert denselben PR", async () => {
      const again = await scm.openPullRequest({ repoUrl, branch, base: info.base, title: "Quine: Test des Pull-Request-Ablaufs", body: "zweiter Versuch" });
      if (again.number !== pr.number) throw new Error(`neuer PR #${again.number} statt #${pr.number}`);
    });
    out(`\nPR-URL: ${pr.url}`);

    if (flag("cleanup")) {
      await step("Pull Request schließen", async () => {
        const r = await api("PATCH", `/repos/${owner}/${name}/pulls/${pr.number}`, { state: "closed" });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${String(r.json["message"] ?? "")}`);
        const got = await scm.getPullRequest(repoUrl, pr.number);
        if (got.state !== "closed") throw new Error(`Zustand ${got.state}, erwartet closed`);
      });
      await step("Branch löschen", async () => {
        const r = await api("DELETE", `/repos/${owner}/${name}/git/refs/heads/${branch}`);
        if (r.status !== 204) throw new Error(`HTTP ${r.status}: ${String(r.json["message"] ?? "")}`);
        const check = await api("GET", `/repos/${owner}/${name}/git/ref/heads/${branch}`);
        if (check.status !== 404) throw new Error(`Branch ist noch da (HTTP ${check.status})`);
      });
    } else {
      out(`\nAufräumen von Hand: PR #${pr.number} schließen und den Branch ${branch} löschen (oder das Skript mit --cleanup noch einmal laufen lassen; es legt dann einen neuen PR an und räumt diesen auf).`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  void prNumber;
  return results.every((r) => r.ok) ? 0 : 1;
}

const code = await main();
out(`\n${results.map((r) => `${r.ok ? "✔" : "✘"} ${r.step}${r.ok ? "" : `: ${r.detail}`}`).join("\n")}\n\nErgebnis: ${code === 0 ? "alles geprüft" : "mindestens ein Schritt ist fehlgeschlagen"}`);
const report = option("report");
if (report) writeFileSync(report, `${lines.join("\n")}\n`);
process.exit(code);
