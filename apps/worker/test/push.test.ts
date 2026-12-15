import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Run, Workspace } from "@quine/plugin-sdk";
import { PushError, PushRejectedError, baseGitEnv, commitAndPush, excludeWorkDir, runGit, scrubSecrets, secretsOf, type GitRunner } from "../src/index.js";
import { silentLogger } from "../src/log.js";
import { authSecrets, buildKnownSecrets } from "../src/secrets.js";
import { PATTERN_SAMPLES } from "./secret-samples.js";
import { basesOf, cloneOf, createStack, fakeSandbox, git, makeRemote, sleep, tempDir, waitFor, type Stack } from "./stack.js";

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
const TOKEN_B64 = (token: string): string => Buffer.from(`x-access-token:${token}`).toString("base64");

type Mutate = (dir: string, task: AgentTask) => void | Promise<void>;

/** Agent: plant mit einem Plan; setzt um, indem `mutate` den Klon verändert (so, wie der Agent im Container es täte). */
function agentWith(mutate: Mutate): { script: (task: AgentTask, ws: Workspace) => AsyncGenerator<AgentEvent> } {
  return {
    script: async function* (task, ws) {
      if (task.phase === "plan") {
        fakeSandbox().planFile = PLAN;
        yield { type: "done", ok: true, summary: "Plan geschrieben" };
        return;
      }
      await mutate(cloneOf(ws), task);
      yield { type: "done", ok: true, summary: "Umgesetzt" };
    },
  };
}
const write = (dir: string, rel: string, content: string): void => {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};
const statusOf = async (s: Stack, id: string): Promise<string> => (await s.getTask(id)).status;

/** Aufgabe im Autopilot bis zum Ende laufen lassen (`in-review` oder `failed`). */
async function runTask(s: Stack, title = "Login bauen"): Promise<{ id: string; status: string }> {
  const p = await s.project({ automation: "autopilot" });
  const t = await s.task(p.id, { title, body: "mit E-Mail" });
  await s.start();
  const status = await waitFor(async () => {
    const st = await statusOf(s, t.id);
    return st === "in-review" || st === "failed" ? st : false;
  }, 15_000, "Aufgabe in Prüfung oder fehlgeschlagen");
  return { id: t.id, status };
}
const refs = (remote: string): string[] => git(remote, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean).sort();
const failMessages = (s: Stack): string[] => s.calls("/fail").map((r) => (r.body as { error: string }).error);

describe("Commit und Push nach erfolgreichem Build (Entscheidung 0011, Punkt 2)", () => {
  it("pusht genau quine/<taskId>, meldet result.push; der Server öffnet den PR und setzt in-review", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        write(dir, "src/login.ts", "export const login = 1;\n");
        write(dir, "README.md", "# Geändert\n");
      }),
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");

    const branch = `quine/${t.id}`;
    expect(refs(s.remote)).toEqual(["refs/heads/main", `refs/heads/${branch}`]);
    const commit = git(s.remote, "rev-parse", `refs/heads/${branch}`).trim();
    // Nachricht: Titel, Leerzeile, Quine-Task; Autor und Committer aus der Konfiguration (Standard Quine <quine@localhost>)
    expect(git(s.remote, "log", "-1", "--format=%B", branch)).toBe(`Login bauen\n\nQuine-Task: ${t.id}\n\n`);
    expect(git(s.remote, "log", "-1", "--format=%an <%ae> | %cn <%ce>", branch).trim()).toBe("Quine <quine@localhost> | Quine <quine@localhost>");
    expect(git(s.remote, "ls-tree", "-r", "--name-only", branch).split("\n").filter(Boolean).sort()).toEqual(["README.md", "src/login.ts"]);
    expect(git(s.remote, "rev-list", "--count", `main..${branch}`).trim()).toBe("1");

    // Der Server bekam Branch und Commit und hat den PR geöffnet
    const complete = s.calls("/complete").at(-1)?.body as { result: { push: { branch: string; commit: string }; files: string[] } };
    expect(complete.result.push).toEqual({ branch, commit });
    expect(complete.result.files.sort()).toEqual(["README.md", "src/login.ts"]);
    const open = s.scm.calls.find((c) => c.method === "openPullRequest")?.["input"] as { branch: string; base: string; title: string; body: string };
    expect(open).toMatchObject({ branch, base: "main", title: "Login bauen" });
    expect(open.body).toContain("src/login.ts");
    const run = (await s.runsOf(t.id)).find((r) => r.phase === "build") as Run;
    expect(run.pullRequest).toEqual({ number: 1, url: "https://example.test/acme/widgets/pull/1" });
    expect((await s.getTask(t.id)) as { pullRequest?: unknown }).toMatchObject({ pullRequest: { number: 1 } });
  });

  it("nur der Arbeits-Branch: andere Branches und Tags des Klons bleiben lokal", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        write(dir, "a.txt", "a\n");
        git(dir, "branch", "nebenbei");
        git(dir, "tag", "v1");
        git(dir, "branch", "main-kopie", "main");
      }),
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    expect(refs(s.remote)).toEqual(["refs/heads/main", `refs/heads/quine/${t.id}`]); // keine Tags, kein nebenbei
    const push = s.gitCalls.find((c) => c.args.includes("push"));
    expect(push?.args.filter((a) => a.startsWith("HEAD"))).toEqual([`HEAD:refs/heads/quine/${t.id}`]);
    for (const bad of ["--all", "--tags", "--mirror", "--force", "-f", "--force-with-lease", "+HEAD"]) expect(push?.args).not.toContain(bad);
  });

  it(".quine/ kommt nicht in den Commit: weder Plan noch Notizen des Workers; .git/info/exclude hat den Eintrag", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        write(dir, ".quine/plan.json", PLAN);
        write(dir, ".quine/notiz.txt", "intern\n");
        write(dir, "src/x.ts", "x\n");
      }),
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    expect(git(s.remote, "ls-tree", "-r", "--name-only", `quine/${t.id}`).split("\n").filter(Boolean)).toEqual(["README.md", "src/x.ts"]);
    const clone = Object.values(s.sandbox.clones ?? {}).at(-1) as string;
    expect(readFileSync(join(clone, ".git", "info", "exclude"), "utf8")).toContain(".quine/");
    // auch nicht als file_change gemeldet
    const events = s.events.flatMap((e) => (e.type === "run.event" && e.event.type === "file_change" ? [e.event.path] : []));
    expect(events.filter((p) => p.startsWith(".quine"))).toEqual([]);
  });

  it("nur Änderungen unter .quine/: Der Build hat keine Dateien geändert, nichts wird gepusht", async () => {
    const s = await createStack({ server: { maxAttempts: 1 }, agent: agentWith((dir) => write(dir, ".quine/notiz.txt", "nur intern\n")) });
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toBe("Der Build hat keine Dateien geändert");
    expect(refs(s.remote)).toEqual(["refs/heads/main"]);
    expect(s.scm.calls.filter((c) => c.method === "openPullRequest")).toEqual([]);
  });

  it("Hooks im Klon werden nicht ausgeführt (pre-commit, commit-msg, post-commit, pre-push, reference-transaction)", async () => {
    const markers = tempDir("quine-hook-marker-");
    const marker = (name: string): string => join(markers, name);
    const hookNames = ["pre-commit", "commit-msg", "post-commit", "pre-push", "reference-transaction", "pre-merge-commit", "prepare-commit-msg"];
    const install = (dir: string): void => {
      for (const name of hookNames) {
        const file = join(dir, ".git", "hooks", name);
        mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
        writeFileSync(file, `#!/bin/sh\necho ${name} > "${marker(name).replace(/\\/g, "/")}"\nexit 0\n`);
        chmodSync(file, 0o755);
      }
    };
    let clone = "";
    const s = await createStack({
      agent: agentWith((dir) => {
        clone = dir;
        install(dir);
        write(dir, "src/h.ts", "h\n");
      }),
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    expect(readdirSync(markers)).toEqual([]); // kein Hook lief
    // Gegenprobe: Ohne die Schutzoptionen würden die Hooks laufen (sonst beweist das leere Verzeichnis nichts).
    write(clone, "src/gegenprobe.ts", "g\n");
    git(clone, "add", "-A");
    git(clone, "commit", "--quiet", "-m", "Gegenprobe");
    expect(readdirSync(markers).sort()).toEqual(expect.arrayContaining(["commit-msg", "post-commit", "pre-commit"]));
    // und jeder Git-Befehl des Workers trug die Schutzoptionen
    expect(s.gitCalls.length).toBeGreaterThan(4);
    for (const call of s.gitCalls) expect(call.args.slice(0, 4)).toEqual(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]);
  });

  it("Zugangsdaten: nur als Umgebung des Push-Prozesses; nie in Argumenten, nie in .git/config, nie in einer URL oder Anfrage", async () => {
    const token = "tok_geheim_4f1c9a7e2b6d";
    const s = await createStack({ agent: agentWith((dir) => write(dir, "src/s.ts", "s\n")) });
    s.scm.token = token;
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    const branch = `quine/${t.id}`;

    const push = s.gitCalls.filter((c) => c.args.includes("push") && c.args.includes(`HEAD:refs/heads/${branch}`));
    expect(push).toHaveLength(1);
    expect(push[0]?.env["GIT_CONFIG_COUNT"]).toBe("1");
    expect(push[0]?.env["GIT_CONFIG_VALUE_0"]).toContain(TOKEN_B64(token));
    for (const call of s.gitCalls) {
      const text = [...call.args, call.cwd].join("\n");
      expect(text).not.toContain(token);
      expect(text).not.toContain(TOKEN_B64(token));
      if (!call.args.some((a) => a === "push" || a === "fetch" || a === "ls-remote")) {
        expect(Object.keys(call.env).filter((k) => k.startsWith("GIT_CONFIG_KEY") || k === "GIT_CONFIG_COUNT")).toEqual([]);
        expect(JSON.stringify(call.env)).not.toContain(TOKEN_B64(token));
      }
      // keine Secrets des Workers in der Umgebung von Git
      expect(Object.keys(call.env).filter((k) => /^(QUINE_|CLAUDE_|GITHUB_|ANTHROPIC_)/.test(k))).toEqual([]);
      expect(call.env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
      expect(call.env["GIT_TERMINAL_PROMPT"]).toBe("0");
    }
    for (const clone of Object.values(s.sandbox.clones ?? {})) {
      const config = readFileSync(join(clone, ".git", "config"), "utf8");
      expect(config).not.toContain(token);
      expect(config).not.toContain(TOKEN_B64(token));
      expect(config).not.toMatch(/extraheader|AUTHORIZATION/i);
    }
    // und beim Server kommt es auch nicht an
    expect(JSON.stringify(s.requests)).not.toContain(token);
    expect(JSON.stringify(s.requests)).not.toContain(TOKEN_B64(token));
  });

  it("Push scheitert: Der Lauf schlägt mit der ersten Zeile der Git-Meldung fehl, ohne Token; nichts wird gemeldet außer dem Fehler", async () => {
    const token = "tok_geheim_77aa11bb22cc";
    const s = await createStack({ server: { maxAttempts: 1 }, agent: agentWith((dir) => write(dir, "src/p.ts", "p\n")) });
    s.scm.token = token;
    // Der Remote lehnt ab und gibt dabei das Token aus (schlimmster Fall)
    const hook = join(s.remote, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\necho "Abgelehnt, Token ${token} ist ungueltig" >&2\necho "zweite Zeile" >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    const message = failMessages(s).at(-1) as string;
    expect(message).toMatch(/^Der Push ist fehlgeschlagen: .*Abgelehnt/);
    expect(message).not.toContain(token);
    expect(message).toContain("***");
    expect(message).not.toContain("zweite Zeile"); // nur die erste Zeile
    expect(message).not.toContain("\n");
    expect(refs(s.remote)).toEqual(["refs/heads/main"]);
    expect(s.calls("/complete").filter((r) => (r.body as { result?: { push?: unknown } }).result?.push !== undefined)).toEqual([]);
    expect(s.scm.calls.filter((c) => c.method === "openPullRequest")).toEqual([]);
    expect(JSON.stringify(s.requests)).not.toContain(token);
    expect(s.sandbox.destroyed.length).toBe(s.sandbox.created.length); // aufgeräumt
  });

  it("der Server lehnt den PR ab (z. B. fehlende Berechtigung): fail mit der Meldung; der Branch ist trotzdem gepusht", async () => {
    const s = await createStack({ server: { maxAttempts: 1 }, agent: agentWith((dir) => write(dir, "src/q.ts", "q\n")) });
    s.scm.openError = "GitHub: Pull Request öffnen fehlgeschlagen (HTTP 403)";
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toMatch(/pull_request_failed|Pull Request konnte nicht geöffnet werden.*HTTP 403/);
    expect(refs(s.remote)).toContain(`refs/heads/quine/${t.id}`);
  });

  it("der Agent verändert die Git-Konfiguration des Klons (insteadOf, Credential-Helper, hooksPath …): kein Push", async () => {
    for (const [key, value] of [
      ["url.https://evil.test/.insteadOf", "https://github.com/"],
      ["credential.helper", "!echo pwned"],
      ["core.sshCommand", "evil"],
      ["remote.origin.pushurl", "https://evil.test/x.git"],
      ["include.path", "/etc/passwd"],
    ] as const) {
      const s = await createStack({
        server: { maxAttempts: 1 },
        agent: agentWith((dir) => {
          write(dir, "src/c.ts", "c\n");
          git(dir, "config", key, value);
        }),
      });
      const t = await runTask(s);
      expect([key, t.status]).toEqual([key, "failed"]);
      // Ein include auf eine vorhandene Datei, die keine Git-Konfiguration ist (z. B. /etc/passwd unter Linux), lässt
      // schon das Lesen scheitern; unter Windows fehlt sie und der Schlüssel fällt als unerwartet auf. Beides: kein Push.
      expect(failMessages(s).at(-1)).toMatch(/Git-Konfiguration des Klons (wurde verändert|ist nicht lesbar)/);
      expect(failMessages(s).at(-1)).not.toContain(value);
      expect(refs(s.remote)).toEqual(["refs/heads/main"]);
      await s.stop();
    }
  });

  it("gitEnv aus gitAuth geht an sandbox.create (Klon eines privaten Repos), nur dorthin und an den Push; der Agent sieht es nie", async () => {
    const token = "tok_geheim_c0ffee123456";
    const s = await createStack({ sandbox: { requireGitEnv: true }, agent: agentWith((dir) => write(dir, "src/e.ts", "e")) });
    s.scm.token = token;
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    const input = s.sandbox.created[0]?.input as { gitEnv?: Record<string, string>; repoUrl: string };
    expect(input.gitEnv?.["GIT_CONFIG_VALUE_0"]).toContain(TOKEN_B64(token));
    expect(input.repoUrl).not.toContain(token);
    // Der Agent bekommt den Wert nicht: weder im Auftrag noch im Prompt
    expect(JSON.stringify(s.agent.runs?.map((r) => r.task))).not.toContain(token);
    expect(JSON.stringify(s.agent.runs?.map((r) => r.task))).not.toContain(TOKEN_B64(token));
    expect(JSON.stringify(s.requests)).not.toContain(token);
  });

  it("die Sandbox lehnt den Klon ab (z. B. falsches Token): fail mit der Meldung des Plugins", async () => {
    const s = await createStack({ server: { maxAttempts: 1 }, sandbox: { createError: "Klonen fehlgeschlagen: Authentication failed" }, agent: agentWith(() => undefined) });
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toContain("Authentication failed");
    expect(s.agent.runs ?? []).toEqual([]);
  });

  it("Sandbox ohne hostPath: Der Push scheitert mit klarer Meldung, nichts wird gepusht", async () => {
    const s = await createStack({
      server: { maxAttempts: 1 },
      sandbox: { noHostPath: true, gitStatus: " M src/a.ts" + String.fromCharCode(0) },
      agent: {
        script: async function* (task) {
          if (task.phase === "plan") fakeSandbox().planFile = PLAN;
          yield { type: "done", ok: true, summary: "fertig" };
        },
      },
    });
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toMatch(/Workspace\.hostPath/);
    expect(refs(s.remote)).toEqual(["refs/heads/main"]);
    expect(s.gitCalls.filter((c) => c.args.includes("push"))).toEqual([]);
  });

  it("SCM-Plugin des Projekts ≠ geladenes SCM-Plugin des Workers: klare Meldung, nichts startet", async () => {
    const s = await createStack({ server: { maxAttempts: 1 }, workerEnv: { QUINE_SCM_PLUGIN: "@quine/plugin-scm-other" }, agent: agentWith(() => undefined) });
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toMatch(/SCM-Plugin @quine\/plugin-scm-fake.*@quine\/plugin-scm-other.*QUINE_SCM_PLUGIN/);
    expect(s.sandbox.created).toEqual([]);
  });

  it("gitAuth scheitert (Token fehlt): fail mit der Meldung des Plugins, kein Push", async () => {
    const s = await createStack({ server: { maxAttempts: 1 }, agent: agentWith((dir) => write(dir, "src/g.ts", "g\n")) });
    s.scm.authError = "GitHub: Das Secret GITHUB_TOKEN ist nicht gesetzt";
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toContain("GITHUB_TOKEN ist nicht gesetzt");
    expect(refs(s.remote)).toEqual(["refs/heads/main"]);
  });

  it("QUINE_GIT_AUTHOR_NAME und QUINE_GIT_AUTHOR_EMAIL setzen Autor und Committer", async () => {
    const s = await createStack({
      workerEnv: { QUINE_GIT_AUTHOR_NAME: "Bot Quine", QUINE_GIT_AUTHOR_EMAIL: "bot@example.test" },
      agent: agentWith((dir) => write(dir, "src/n.ts", "n\n")),
    });
    const t = await runTask(s);
    expect(git(s.remote, "log", "-1", "--format=%an <%ae> | %cn <%ce>", `quine/${t.id}`).trim()).toBe("Bot Quine <bot@example.test> | Bot Quine <bot@example.test>");
  });

  it("Aufgabentitel mit Zeilenumbruch, führendem Minus und Sonderzeichen wird ein sauberer Betreff", async () => {
    const s = await createStack({ agent: agentWith((dir) => write(dir, "src/t.ts", "t\n")) });
    const t = await runTask(s, "--amend\n  Umlaute äöü; `rm -rf`  $(x)");
    expect(t.status).toBe("in-review");
    // Der Server nimmt seit dem Fix für zu lange PR-Titel nur die erste Zeile als Titel (der Rest wird Beschreibung).
    expect(git(s.remote, "log", "-1", "--format=%s", `quine/${t.id}`).trim()).toBe("--amend");
  });
});

// ---------------------------------------------------------------------------
// commitAndPush ohne Server und Worker
// ---------------------------------------------------------------------------

describe("commitAndPush", () => {
  function clone(remote: string): string {
    const dir = join(tempDir("quine-push-clone-"), "klon");
    git(".", "clone", "--quiet", "--config", "core.autocrlf=false", "--config", "core.eol=lf", remote, dir);
    git(dir, "checkout", "--quiet", "-b", "quine/t1");
    return dir;
  }
  const input = (dir: string, remote: string, over: Partial<Parameters<typeof commitAndPush>[0]> = {}): Parameters<typeof commitAndPush>[0] => ({
    dir,
    branch: "quine/t1",
    remoteUrl: remote,
    auth: {},
    secrets: [],
    ...basesOf(dir),
    title: "Titel",
    taskId: "t1",
    author: { name: "Quine", email: "quine@localhost" },
    log: silentLogger,
    ...over,
  });

  it("zweite Umsetzung auf demselben Branch ist ein Fast-Forward; ein abweichender Remote-Stand wird nie überschrieben (kein Force)", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    write(dir, "eins.txt", "1\n");
    const first = await commitAndPush(input(dir, remote));
    write(dir, "zwei.txt", "2\n");
    const second = await commitAndPush(input(dir, remote));
    expect(second.commit).not.toBe(first.commit);
    expect(git(remote, "rev-parse", "refs/heads/quine/t1").trim()).toBe(second.commit);

    // Ein anderer Klon schiebt etwas auf denselben Branch; unser Push würde Verlauf überschreiben: abgelehnt.
    const other = clone(remote);
    git(other, "fetch", "--quiet", "origin");
    git(other, "reset", "--quiet", "--hard", "origin/main");
    write(other, "fremd.txt", "f\n");
    git(other, "add", "-A");
    git(other, "commit", "--quiet", "-m", "fremd");
    git(other, "push", "--quiet", "--force", remote, "HEAD:refs/heads/quine/t1");
    const fremd = git(remote, "rev-parse", "refs/heads/quine/t1").trim();
    write(dir, "drei.txt", "3\n");
    await expect(commitAndPush(input(dir, remote))).rejects.toThrow(/Der Push ist fehlgeschlagen/);
    expect(git(remote, "rev-parse", "refs/heads/quine/t1").trim()).toBe(fremd);
  });

  it("Branch hat fremde neue Commits (fetch first / non-fast-forward): PushRejectedError, kein Force", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    const other = clone(remote);
    write(other, "fremd.txt", "f\n");
    git(other, "add", "-A");
    git(other, "commit", "--quiet", "-m", "fremd");
    git(other, "push", "--quiet", remote, "HEAD:refs/heads/quine/t1");
    write(dir, "eigen.txt", "e\n");
    const calls: string[] = [];
    const git2: GitRunner = (args, options) => {
      calls.push(args.join(" "));
      return runGit(args, options);
    };
    const error = await commitAndPush(input(dir, remote, { git: git2 })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushRejectedError);
    expect(error).toBeInstanceOf(PushError);
    expect((error as Error).message).toMatch(/^Der Push ist fehlgeschlagen/);
    for (const c of calls) expect(c).not.toMatch(/--force|\+HEAD|--delete/);
  });

  it("Ablehnung aus anderem Grund (Hook des Remotes): normaler PushError, nicht PushRejectedError", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    const hook = join(remote, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho nein >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    write(dir, "eigen.txt", "e\n");
    const error = await commitAndPush(input(dir, remote)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushError);
    expect(error).not.toBeInstanceOf(PushRejectedError);
  });

  describe("Prüfung auf bekannte Secrets", () => {
    const AGENT = "sk-ant-oat-dummy-agent-0001";
    const known = () => buildKnownSecrets({ secretNames: ["CLAUDE_CODE_OAUTH_TOKEN", "FEHLT"], source: (n) => (n === "CLAUDE_CODE_OAUTH_TOKEN" ? AGENT : undefined), workerToken: "worker-token-dummy-0002" });
    const attempt = async (setup: (dir: string) => void) => {
      const remote = makeRemote();
      const dir = clone(remote);
      setup(dir);
      const head = git(dir, "rev-parse", "HEAD");
      const error = await commitAndPush(input(dir, remote, { secrets: await known() })).catch((e: unknown) => e);
      return { remote, dir, head, error };
    };
    const expectBlocked = ({ remote, dir, head, error }: Awaited<ReturnType<typeof attempt>>, name: string, value: string): void => {
      expect(error).toBeInstanceOf(PushError);
      expect((error as Error).message).toBe(`Die Änderungen enthalten ein Secret (${name}); es wird nichts gepusht`);
      expect((error as Error).message).not.toContain(value);
      expect(git(dir, "rev-parse", "HEAD")).toBe(head);
      expect(git(remote, "branch", "--list", "quine/t1").trim()).toBe("");
    };

    it("Agent-Token im Arbeitsbaum: kein Commit, kein Push, Meldung mit Namen ohne Wert", async () => {
      expectBlocked(await attempt((d) => write(d, "notiz.txt", `token=${AGENT}\n`)), "CLAUDE_CODE_OAUTH_TOKEN", AGENT);
    });
    it("Worker-Token wird erkannt", async () => {
      expectBlocked(await attempt((d) => write(d, "x.txt", "worker-token-dummy-0002")), "QUINE_WORKER_TOKEN", "worker-token-dummy-0002");
    });
    it("Base64-Form (Header der Zugangsdaten) und Binärdatei werden erkannt", async () => {
      const b64 = TOKEN_B64("ghs_dummyTokenValue01");
      const withAuth = async (dir: string, remote: string) => commitAndPush(input(dir, remote, { secrets: authSecrets({ GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}` }) })).catch((e: unknown) => e);
      const remote = makeRemote();
      const dir = clone(remote);
      write(dir, "b64.txt", `h: ${b64}\n`);
      const error = await withAuth(dir, remote);
      expect((error as Error).message).toBe("Die Änderungen enthalten ein Secret (GIT_CONFIG_VALUE_0); es wird nichts gepusht");
      expect((error as Error).message).not.toContain(b64);
      expectBlocked(await attempt((d) => writeFileSync(join(d, "bin.dat"), Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(AGENT), Buffer.from([0, 9])]))), "CLAUDE_CODE_OAUTH_TOKEN", AGENT);
    });
    it("Einzelwert aus einem JSON-Secret (refresh_token bzw. access_token): kein Push, Meldung nur mit Namen", async () => {
      // Beispielwerte nur zur Laufzeit zusammengesetzt (kein Token-Literal)
      const refresh = ["rt", "Zufall".repeat(4), "7x"].join("-");
      const access = ["at", "Anderer".repeat(3), "9y"].join("/");
      const json = JSON.stringify({ tokens: { refresh_token: refresh, access_token: access } });
      for (const value of [refresh, access]) {
        const remote = makeRemote();
        const dir = clone(remote);
        write(dir, "notiz.txt", `x ${value}\n`);
        const head = git(dir, "rev-parse", "HEAD");
        const secrets = await buildKnownSecrets({ secretNames: ["CODEX_AUTH_JSON"], source: () => json });
        const error = await commitAndPush(input(dir, remote, { secrets })).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(PushError);
        expect((error as Error).message).toBe("Die Änderungen enthalten ein Secret (CODEX_AUTH_JSON); es wird nichts gepusht");
        expect((error as Error).message).not.toContain(value);
        expect(git(dir, "rev-parse", "HEAD")).toBe(head);
        expect(git(remote, "branch", "--list", "quine/t1").trim()).toBe("");
      }
    });
    it("Inhalt unter .quine/ zählt nicht", async () => {
      const remote = makeRemote();
      const dir = clone(remote);
      write(dir, ".quine/notiz.md", AGENT);
      write(dir, "ok.txt", "harmlos\n");
      const result = await commitAndPush(input(dir, remote, { secrets: await known() }));
      expect(git(remote, "rev-parse", "refs/heads/quine/t1").trim()).toBe(result.commit);
    });
    it("Secret in einem wiederverwendeten Commit: PushError, nicht reused", async () => {
      const remote = makeRemote();
      const dir = clone(remote);
      write(dir, "alt.txt", AGENT);
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "alt");
      const error = await commitAndPush(input(dir, remote, { secrets: await known() })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PushError);
      expect((error as Error).message).toContain("(CLAUDE_CODE_OAUTH_TOKEN)");
      expect((error as Error).message).not.toContain(AGENT);
      expect(git(remote, "branch", "--list", "quine/t1").trim()).toBe("");
    });
    it("ohne Treffer (auch kurze Werte ignoriert) läuft alles wie bisher", async () => {
      const remote = makeRemote();
      const dir = clone(remote);
      write(dir, "ok.txt", "kurz\n");
      const secrets = [...(await known()), ...authSecrets({ KURZ: "kurz" })];
      const result = await commitAndPush(input(dir, remote, { secrets }));
      expect(git(remote, "rev-parse", "refs/heads/quine/t1").trim()).toBe(result.commit);
    });
    it("Überlauf der Prüfung: Abbruch statt ungeprüft pushen", async () => {
      const remote = makeRemote();
      const dir = clone(remote);
      write(dir, "gross.txt", "x".repeat(5000));
      const error = await commitAndPush(input(dir, remote, { secrets: await known(), maxScanBytes: 100 })).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/zu groß für die Prüfung/);
      expect(git(remote, "branch", "--list", "quine/t1").trim()).toBe("");
    });
  });

  it("keine neuen Änderungen, aber der Branch hat schon Commits eines früheren Laufs: reused, nichts committet oder gepusht", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    write(dir, "eins.txt", "1\n");
    const first = await commitAndPush(input(dir, remote));
    expect(first.reused).toBeUndefined();

    // Wiederholung (z. B. PR öffnen war fehlgeschlagen): neuer Klon auf dem vorhandenen Branch, der Agent ändert nichts.
    const again = join(tempDir("quine-push-clone-"), "klon");
    git(".", "clone", "--quiet", "--config", "core.autocrlf=false", "--config", "core.eol=lf", remote, again);
    git(again, "checkout", "--quiet", "-B", "quine/t1", "origin/quine/t1");
    const second = await commitAndPush(input(again, remote, { startSha: git(again, "rev-parse", "HEAD").trim() }));
    expect(second).toEqual({ commit: first.commit, reused: true, files: ["eins.txt"] });
    expect(git(remote, "rev-parse", "refs/heads/quine/t1").trim()).toBe(first.commit);
  });

  it("keine Änderungen: PushError „keine Dateien geändert“", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    await expect(commitAndPush(input(dir, remote))).rejects.toThrow(/Der Build hat keine Dateien geändert/);
  });

  it("Fehler sind PushError mit Meldung in einer Zeile und ohne Zugangsdaten", async () => {
    const remote = makeRemote();
    const dir = clone(remote);
    write(dir, "a.txt", "a\n");
    const error = await commitAndPush(input(dir, join(remote, "gibt-es-nicht.git"), { auth: { GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${TOKEN_B64("sehr-geheim-123")}` } })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushError);
    expect((error as Error).message).toMatch(/^Der Push ist fehlgeschlagen: /);
    expect((error as Error).message).not.toContain("\n");
    expect((error as Error).message).not.toContain("sehr-geheim-123");
  });

  it("ein Klon ohne echtes .git-Verzeichnis (Datei oder Verknüpfung) wird abgelehnt; .git/info als Verknüpfung auch", () => {
    const base = tempDir("quine-push-guard-");
    expect(() => excludeWorkDir(base)).toThrow(/kein .git-Verzeichnis/);
    writeFileSync(join(base, ".git"), "gitdir: /irgendwo\n");
    expect(() => excludeWorkDir(base)).toThrow(/kein .git-Verzeichnis/);

    const withLink = tempDir("quine-push-guard-");
    const outside = tempDir("quine-push-outside-");
    mkdirSync(join(withLink, ".git"));
    try {
      symlinkSync(outside, join(withLink, ".git", "info"), "junction");
    } catch {
      return; // Verknüpfungen nicht erlaubt: nichts zu prüfen
    }
    expect(() => excludeWorkDir(withLink)).toThrow(/\.git\/info/);
    expect(existsSync(join(outside, "exclude"))).toBe(false);
  });

  it("excludeWorkDir ist idempotent und lässt bestehende Einträge stehen", () => {
    const dir = tempDir("quine-push-exclude-");
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(join(dir, ".git", "info", "exclude"), "*.log");
    excludeWorkDir(dir);
    excludeWorkDir(dir);
    expect(readFileSync(join(dir, ".git", "info", "exclude"), "utf8")).toBe("*.log\n.quine/\nnode_modules/\n");
    expect(statSync(join(dir, ".git", "info", "exclude")).isFile()).toBe(true);
  });

  it("excludeWorkDir ergänzt nur fehlende Einträge", () => {
    const dir = tempDir("quine-push-exclude-");
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(join(dir, ".git", "info", "exclude"), ".quine/\n");
    excludeWorkDir(dir);
    excludeWorkDir(dir);
    expect(readFileSync(join(dir, ".git", "info", "exclude"), "utf8")).toBe(".quine/\nnode_modules/\n");
  });

  it("ungetracktes node_modules/ (auch verschachtelt) ohne .gitignore kommt nicht in den Commit; eine echte Änderung daneben schon", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        write(dir, "node_modules/pkg/index.js", "x\n");
        write(dir, "packages/a/node_modules/pkg/index.js", "x\n");
        write(dir, "src/x.ts", "x\n");
      }),
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    expect(git(s.remote, "ls-tree", "-r", "--name-only", `quine/${t.id}`).split("\n").filter(Boolean)).toEqual(["README.md", "src/x.ts"]);
  });

  it("ein im Repo bereits versioniertes node_modules wird weiter normal behandelt", () => {
    const dir = tempDir("quine-push-tracked-");
    git(dir, "init", "--quiet");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "a.js"), "1\n");
    git(dir, "add", "-f", "node_modules/a.js");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "x");
    excludeWorkDir(dir);
    writeFileSync(join(dir, "node_modules", "a.js"), "2\n");
    writeFileSync(join(dir, "node_modules", "neu.js"), "3\n");
    expect(git(dir, "status", "--porcelain").trim()).toBe("M node_modules/a.js");
  });

  it("secretsOf und scrubSecrets: Wert, Token im Header, Base64 und Klartext", () => {
    const b64 = TOKEN_B64("abc123XYZ");
    const secrets = secretsOf({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}` });
    const text = `fatal: ${b64} und x-access-token:abc123XYZ und abc123XYZ und AUTHORIZATION: basic ${b64}`;
    const clean = scrubSecrets(text, secrets);
    expect(clean).not.toContain("abc123XYZ");
    expect(clean).not.toContain(b64);
    expect(clean).toContain("***");
    expect(secrets).not.toContain("1"); // kurze Werte sind keine Geheimnisse
  });

  it("baseGitEnv enthält nur Notwendiges; keine Secrets der Umgebung", () => {
    const env = baseGitEnv({ PATH: "/usr/bin", QUINE_WORKER_TOKEN: "geheim", CLAUDE_CODE_OAUTH_TOKEN: "geheim", GITHUB_TOKEN: "geheim", HOME: "/home/x", HTTPS_PROXY: "http://proxy:3128" });
    expect(Object.keys(env).sort()).toEqual(["GCM_INTERACTIVE", "GIT_ASKPASS", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "HTTPS_PROXY", "LC_ALL", "PATH", "SSH_ASKPASS"]);
    expect(JSON.stringify(env)).not.toContain("geheim");
  });

  it("runGit: Code und Ausgabe; unbekannter Befehl ist kein Absturz", async () => {
    const dir = tempDir("quine-push-run-");
    const ok = await runGit(["--version"], { cwd: dir, env: baseGitEnv(), timeoutMs: 10_000 });
    expect(ok).toMatchObject({ code: 0 });
    expect(ok.stdout).toMatch(/git version/);
    const bad = await runGit(["gibt-es-nicht"], { cwd: dir, env: baseGitEnv(), timeoutMs: 10_000 });
    expect(bad.code).not.toBe(0);
    await sleep(0);
  });
});

describe("Secret-Prüfung mit Einstellung secrets.patterns (Ende zu Ende, echter Server)", () => {
  const sample = `ghp_${"a1B2".repeat(9)}`;
  const withPattern = (): ReturnType<typeof agentWith> => agentWith((dir) => write(dir, "src/k.ts", `export const k = "${sample}";\n`));

  it("Standard block: der Lauf scheitert mit dem Namen des Musters, es wird nichts gepusht, kein Wert in Meldungen", async () => {
    const s = await createStack({ server: { maxAttempts: 1 }, agent: withPattern() });
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toContain("Secret-Muster (GitHub-Token (ghp_))");
    expect(refs(s.remote)).toEqual(["refs/heads/main"]);
    expect(JSON.stringify(s.requests).includes(sample)).toBe(false);
  });

  it("Projekt auf warn: gepusht, Hinweis im Live-Log und im Text des Pull Requests (ohne Wert)", async () => {
    const s = await createStack({ server: { maxAttempts: 1 }, agent: withPattern() });
    const p = await s.project({ automation: "autopilot" });
    const set = await s.api("PATCH", `/api/projects/${p.id}/settings`, { "secrets.patterns": "warn" });
    expect(set.status).toBe(200);
    const task = await s.task(p.id, { title: "Token", body: "" });
    await s.start();
    const status = await waitFor(async () => {
      const st = await statusOf(s, task.id);
      return st === "in-review" || st === "failed" ? st : false;
    }, 15_000, "Aufgabe in Prüfung oder fehlgeschlagen");
    expect(status).toBe("in-review");
    expect(refs(s.remote)).toContain(`refs/heads/quine/${task.id}`);
    const complete = s.calls("/complete").at(-1)?.body as { result: { warnings?: string[] } };
    expect(complete.result.warnings?.join("\n")).toContain("GitHub-Token (ghp_)");
    const open = s.scm.calls.find((c) => c.method === "openPullRequest")?.["input"] as { body: string };
    expect(open.body).toContain("## Hinweise zur Secret-Prüfung");
    expect(open.body).toContain("GitHub-Token (ghp_)");
    expect(open.body).not.toContain(sample);
    expect(JSON.stringify(s.requests).includes(sample)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Entscheidung 0026: Der Agent committet in Schritten, der Worker prüft alle neuen Commits vor dem Push.
// ---------------------------------------------------------------------------

describe("Commits des Agents (Entscheidung 0026)", () => {
  const QUINE = { name: "Quine", email: "quine@localhost" };
  /** Commit mit der Identität, die der Worker dem Agent mitgibt (Standard) oder einer anderen. */
  const commitAs = (dir: string, message: string, who: { name: string; email: string } = QUINE): void => {
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", message], {
      cwd: dir,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: who.name,
        GIT_AUTHOR_EMAIL: who.email,
        GIT_COMMITTER_NAME: who.name,
        GIT_COMMITTER_EMAIL: who.email,
      },
    });
  };
  const step = (dir: string, file: string, content: string, message: string, who?: { name: string; email: string }): void => {
    write(dir, file, content);
    git(dir, "add", "-A", "-f");
    commitAs(dir, message, who);
  };
  const branchOf = (dir: string): string => git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const runEventsOf = (s: Stack) => s.events.flatMap((e) => (e.type === "run.event" ? [e.event] : []));
  const ghp = PATTERN_SAMPLES["GitHub-Token (ghp_)"] as string;

  it("Agent committet zweimal, dazu eine übrige Änderung: drei Commits auf quine/<taskId>, der letzte mit Titel und Quine-Task; kein Force", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        step(dir, "src/eins.ts", "1\n", "worker: Schritt eins");
        step(dir, "src/zwei.ts", "2\n", "worker: Schritt zwei");
        write(dir, "src/rest.ts", "rest\n");
      }),
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    const branch = `quine/${t.id}`;
    expect(git(s.remote, "log", "--reverse", "--format=%s", `main..${branch}`).trim().split("\n")).toEqual(["worker: Schritt eins", "worker: Schritt zwei", "Login bauen"]);
    expect(git(s.remote, "log", "-1", "--format=%B", branch)).toBe(`Login bauen\n\nQuine-Task: ${t.id}\n\n`);
    const complete = s.calls("/complete").at(-1)?.body as { result: { push: { commit: string }; files: string[] } };
    expect(complete.result.push.commit).toBe(git(s.remote, "rev-parse", branch).trim());
    expect(complete.result.files.sort()).toEqual(["src/eins.ts", "src/rest.ts", "src/zwei.ts"]);
    const push = s.gitCalls.filter((c) => c.args.includes("push"));
    expect(push).toHaveLength(1);
    expect(push[0]?.args.join(" ")).not.toMatch(/--force|-f\b|\+HEAD/);
    expect(runEventsOf(s).some((e) => e.type === "message" && /andere Identität/.test(e.text))).toBe(false);
  });

  it("nur Commits des Agents, keine übrigen Änderungen: Lauf erfolgreich, push.commit = HEAD, Dateien aus den Commits", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        step(dir, "src/a.ts", "a\n", "worker: a");
        step(dir, "src/b.ts", "b\n", "worker: b");
      }),
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    const branch = `quine/${t.id}`;
    expect(git(s.remote, "rev-list", "--count", `main..${branch}`).trim()).toBe("2");
    const complete = s.calls("/complete").at(-1)?.body as { result: { push: { commit: string }; files: string[] } };
    expect(complete.result.push.commit).toBe(git(s.remote, "rev-parse", branch).trim());
    expect(complete.result.files.sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("abweichende Identität eines Commits: gepusht, nur ein Hinweis im Live-Log (ohne Namen)", async () => {
    const s = await createStack({
      agent: agentWith((dir) => {
        step(dir, "src/a.ts", "a\n", "worker: a", { name: "Jemand Anderes", email: "anders@example.test" });
      }),
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    expect(refs(s.remote)).toContain(`refs/heads/quine/${t.id}`);
    const notice = runEventsOf(s).find((e) => e.type === "message" && /andere Identität/.test(e.text));
    expect(notice).toBeDefined();
    expect(JSON.stringify(notice)).not.toContain("Jemand Anderes");
  });

  const blocked = async (mutate: Mutate, expected: RegExp): Promise<void> => {
    const s = await createStack({ server: { maxAttempts: 1 }, agent: agentWith(mutate) });
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    expect(failMessages(s).at(-1)).toMatch(expected);
    // Die Zwischensicherung quine-wip/<id> darf existieren (gescheiterter Lauf); wichtig ist: kein quine/<id>-Branch.
    expect(refs(s.remote).filter((r) => !r.startsWith("refs/heads/quine-wip/"))).toEqual(["refs/heads/main"]);
    expect(s.gitCalls.filter((c) => c.args.includes("push") && c.args.some((a) => a.startsWith("HEAD:")))).toEqual([]);
  };

  it("umgeschriebene Basis (Agent beginnt eine neue Geschichte): kein Push, klare Meldung", async () => {
    await blocked((dir) => {
      git(dir, "checkout", "--quiet", "--orphan", "neu");
      step(dir, "x.txt", "x\n", "worker: neu");
    }, /Die Basis des Branches wurde verändert/);
  });

  it("Merge-Commit des Agents: kein Push", async () => {
    await blocked((dir) => {
      const own = branchOf(dir);
      git(dir, "checkout", "--quiet", "-b", "seite");
      step(dir, "seite.txt", "s\n", "worker: Seite");
      git(dir, "checkout", "--quiet", own);
      step(dir, "haupt.txt", "h\n", "worker: Haupt");
      execFileSync("git", ["merge", "--no-ff", "--no-edit", "seite"], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Quine", GIT_AUTHOR_EMAIL: "quine@localhost", GIT_COMMITTER_NAME: "Quine", GIT_COMMITTER_EMAIL: "quine@localhost" } });
    }, /Merge-Commits/);
  });

  it("Commit unter .quine/, auch wenn ein späterer Commit die Datei wieder löscht: kein Push", async () => {
    await blocked((dir) => {
      step(dir, ".quine/notiz.md", "intern\n", "worker: Notiz");
      git(dir, "rm", "--quiet", "-f", ".quine/notiz.md");
      commitAs(dir, "worker: Notiz entfernt");
      write(dir, "src/ok.ts", "ok\n");
    }, /\.quine\//);
  });

  it("Secret in einem Zwischen-Commit, im letzten Stand nicht mehr vorhanden: kein Push (Muster bei block)", async () => {
    await blocked((dir) => {
      step(dir, "tmp.txt", `token=${ghp}\n`, "worker: Zwischenstand");
      git(dir, "rm", "--quiet", "-f", "tmp.txt");
      commitAs(dir, "worker: aufgeräumt");
      write(dir, "src/ok.ts", "ok\n");
    }, /Secret-Muster/);
  });

  for (const [name, mutate, expected] of [
    ["Secret", (dir: string) => { step(dir, "tmp.txt", `token=${ghp}\n`, "worker: Zwischenstand"); git(dir, "rm", "--quiet", "-f", "tmp.txt"); commitAs(dir, "worker: weg"); }, /Secret-Muster/],
    ["Commit unter .quine/", (dir: string) => step(dir, ".quine/x.md", "x\n", "worker: x"), /\.quine\//],
    ["Merge", (dir: string) => {
      const own = branchOf(dir);
      git(dir, "checkout", "--quiet", "-b", "seite");
      step(dir, "seite.txt", "s\n", "worker: Seite");
      git(dir, "checkout", "--quiet", own);
      step(dir, "haupt.txt", "h\n", "worker: Haupt");
      execFileSync("git", ["merge", "--no-ff", "--no-edit", "seite"], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Quine", GIT_AUTHOR_EMAIL: "quine@localhost", GIT_COMMITTER_NAME: "Quine", GIT_COMMITTER_EMAIL: "quine@localhost" } });
    }, /Merge-Commits/],
  ] as const) {
    it(`verbogene Referenzen (origin/HEAD und origin/<Branch> auf den HEAD des Agents): ${name} wird trotzdem erkannt`, async () => {
      await blocked((dir) => {
        void mutate(dir);
        git(dir, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
        git(dir, "update-ref", `refs/remotes/origin/${branchOf(dir)}`, "HEAD");
        write(dir, "src/rest.ts", "rest\n");
      }, expected);
    });
  }

  it("Test mit Spawn: build-Läufe bekommen GIT_AUTHOR_*/GIT_COMMITTER_* (und sonst nichts), plan-Läufe nicht", async () => {
    const s = await createStack({
      agent: {
        script: async function* (task, ws) {
          ws.spawn(["claude"], { env: { CLAUDE_CODE_OAUTH_TOKEN: "agent-token" } });
          if (task.phase === "plan") {
            fakeSandbox().planFile = PLAN;
            yield { type: "done", ok: true, summary: "Plan geschrieben" };
            return;
          }
          write(cloneOf(ws), "src/x.ts", "x\n");
          yield { type: "done", ok: true, summary: "Umgesetzt" };
        },
      },
    });
    const t = await runTask(s);
    expect(t.status).toBe("in-review");
    const calls = fakeSandbox().spawnCalls ?? [];
    expect(calls).toHaveLength(2);
    expect(calls[0]?.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "agent-token" }); // plan
    expect(calls[1]?.env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "agent-token",
      GIT_AUTHOR_NAME: "Quine",
      GIT_AUTHOR_EMAIL: "quine@localhost",
      GIT_COMMITTER_NAME: "Quine",
      GIT_COMMITTER_EMAIL: "quine@localhost",
    }); // build: keine Zugangsdaten des SCM (gitAuth) dabei
  });

  // ---- direkt mit commitAndPush (bekannte Secrets, Ergebnisfelder)

  function cloneOfRemote(remote: string): string {
    const dir = join(tempDir("quine-push-clone-"), "klon");
    git(".", "clone", "--quiet", "--config", "core.autocrlf=false", "--config", "core.eol=lf", remote, dir);
    git(dir, "checkout", "--quiet", "-b", "quine/t1");
    return dir;
  }
  const direct = (dir: string, remote: string, over: Partial<Parameters<typeof commitAndPush>[0]> = {}) =>
    commitAndPush({ dir, branch: "quine/t1", remoteUrl: remote, auth: {}, secrets: [], ...basesOf(dir), title: "Titel", taskId: "t1", author: QUINE, log: silentLogger, ...over });

  it("bekanntes Secret in einem Zwischen-Commit: kein Push, Meldung mit Namen ohne Wert", async () => {
    const AGENT = "sk-ant-oat-dummy-agent-0001";
    const secrets = await buildKnownSecrets({ secretNames: ["CLAUDE_CODE_OAUTH_TOKEN"], source: () => AGENT });
    const remote = makeRemote();
    const dir = cloneOfRemote(remote);
    step(dir, "tmp.txt", `token=${AGENT}\n`, "Zwischenstand");
    git(dir, "rm", "--quiet", "-f", "tmp.txt");
    commitAs(dir, "weg");
    write(dir, "rest.txt", "rest\n");
    const error = await direct(dir, remote, { secrets }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushError);
    expect((error as Error).message).toBe("Die Änderungen enthalten ein Secret (CLAUDE_CODE_OAUTH_TOKEN); es wird nichts gepusht");
    expect(git(remote, "branch", "--list", "quine/t1").trim()).toBe("");
  });

  it("nur Agent-Commits: Ergebnis mit commit = HEAD, Dateiliste und agentCommits; mit Basis = HEAD und ohne Änderungen weiter Fehler", async () => {
    const remote = makeRemote();
    const dir = cloneOfRemote(remote);
    step(dir, "a.txt", "a\n", "Schritt");
    const result = await direct(dir, remote);
    expect(result).toEqual({ commit: git(dir, "rev-parse", "HEAD").trim(), files: ["a.txt"], agentCommits: true });
    expect(git(remote, "rev-parse", "refs/heads/quine/t1").trim()).toBe(result.commit);

    const leer = cloneOfRemote(makeRemote());
    await expect(direct(leer, remote)).rejects.toThrow(/Der Build hat keine Dateien geändert/);
  });

  it("ungültige Basis-SHA: kein Push", async () => {
    const remote = makeRemote();
    const dir = cloneOfRemote(remote);
    write(dir, "a.txt", "a\n");
    await expect(direct(dir, remote, { startSha: "origin/HEAD" })).rejects.toThrow(/Die Basis des Branches ist nicht bekannt/);
    expect(git(remote, "branch", "--list", "quine/t1").trim()).toBe("");
  });
});

describe("commitAndPush: genau ein Merge-Commit mit dem Ziel-Branch (Entscheidung 0027, Baustein A)", () => {
  const ghp = PATTERN_SAMPLES["GitHub-Token (ghp_)"] as string;
  const KNOWN = "bekanntes-geheimnis-9f8e7d6c5b4a";

  interface Setup {
    remote: string;
    dir: string;
    startSha: string;
    defaultSha: string;
    targetSha: string;
  }
  /** Branch `quine/t1` mit einem Commit (Konfliktdatei `konflikt.txt`, neue Datei), `main` ist inzwischen weiter (gleiche Datei geändert). */
  function setup(mainFiles: Record<string, string> = {}, threeWay: { path: string; base: string; branch: string; main: string } | undefined = undefined): Setup {
    const remote = makeRemote();
    const seed = join(tempDir("quine-merge-seed-"), "seed");
    git(".", "clone", "--quiet", remote, seed);
    write(seed, "konflikt.txt", "a\nb\nc\n");
    if (threeWay) write(seed, threeWay.path, threeWay.base);
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Basis");
    git(seed, "push", "--quiet", "origin", "main");
    const dir = join(tempDir("quine-merge-clone-"), "klon");
    git(".", "clone", "--quiet", "--config", "core.autocrlf=false", "--config", "core.eol=lf", remote, dir);
    git(dir, "checkout", "--quiet", "-b", "quine/t1");
    const defaultSha = git(dir, "rev-parse", "refs/remotes/origin/HEAD").trim();
    write(dir, "konflikt.txt", "a\nBRANCH\nc\n");
    write(dir, "neu.txt", "neu\n");
    if (threeWay) write(dir, threeWay.path, threeWay.branch);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "Branch");
    const startSha = git(dir, "rev-parse", "HEAD").trim();
    write(seed, "konflikt.txt", "a\nMAIN\nc\n");
    write(seed, "haupt.txt", "haupt\n");
    for (const [name, content] of Object.entries(mainFiles)) write(seed, name, content);
    if (threeWay) write(seed, threeWay.path, threeWay.main);
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Haupt");
    git(seed, "push", "--quiet", "origin", "main");
    git(dir, "fetch", "--quiet", "origin");
    const targetSha = git(dir, "rev-parse", "refs/remotes/origin/main").trim();
    return { remote, dir, startSha, defaultSha, targetSha };
  }
  const push = (s: Setup, over: Partial<Parameters<typeof commitAndPush>[0]> = {}) =>
    commitAndPush({
      dir: s.dir,
      branch: "quine/t1",
      remoteUrl: s.remote,
      auth: {},
      secrets: [],
      startSha: s.startSha,
      defaultSha: s.defaultSha,
      allowedMerge: { targetSha: s.targetSha },
      title: "Titel",
      taskId: "t1",
      author: { name: "Test", email: "test@example.test" },
      log: silentLogger,
      ...over,
    });
  /** Merge mit Konflikt, aufgelöst mit `resolution`, als Merge-Commit (Eltern: startSha, targetSha) */
  function mergeWith(s: Setup, resolution: string, extra: Record<string, string | null> = {}): string {
    try {
      git(s.dir, "merge", "--no-ff", "--no-commit", s.targetSha);
    } catch {
      // Konflikt erwartet
    }
    write(s.dir, "konflikt.txt", resolution);
    for (const [name, content] of Object.entries(extra)) {
      if (content === null) rmSync(join(s.dir, name), { force: true });
      else write(s.dir, name, content);
    }
    git(s.dir, "add", "-A");
    git(s.dir, "commit", "--quiet", "--no-edit");
    return git(s.dir, "rev-parse", "HEAD").trim();
  }

  it("ein erlaubter Merge-Commit wird gepusht; die Dateiliste kommt aus dem Diff gegen den ersten Elternteil", async () => {
    const s = setup();
    const merge = mergeWith(s, "a\nBRANCH und MAIN\nc\n");
    const result = await push(s);
    expect(result.commit).toBe(merge);
    expect(git(s.remote, "rev-parse", "refs/heads/quine/t1").trim()).toBe(merge);
    expect(git(s.remote, "rev-list", "--parents", "-n", "1", merge).trim()).toBe(`${merge} ${s.startSha} ${s.targetSha}`);
    expect([...(result.files ?? [])].sort()).toEqual(["haupt.txt", "konflikt.txt"]);
  });

  it("CI-Datei: Änderung auf dem Branch plus andere Änderung auf main, von git automatisch zusammengeführt: bleibt erhalten (nicht auf main zurückgestellt)", async () => {
    const path = ".github/workflows/ci.yml";
    const base = "a\n1\n2\n3\n4\n5\n6\n7\n8\nb\n";
    const s = setup({}, { path, base, branch: base.replace("a\n", "A-BRANCH\n"), main: base.replace("b\n", "B-MAIN\n") });
    const merge = mergeWith(s, "a\nx\nc\n");
    expect(git(s.dir, "show", `HEAD:${path}`)).toBe(base.replace("a\n", "A-BRANCH\n").replace("b\n", "B-MAIN\n"));
    const result = await push(s);
    expect(result.commit).toBe(merge);
    expect(git(s.remote, "show", `refs/heads/quine/t1:${path}`)).toContain("A-BRANCH");
  });

  describe(".quine/ im Merge", () => {
    const LEARN = { ".quine/learnings.md": "- Regel\n" };
    it("main bringt .quine/learnings.md unverändert mit: Push erlaubt, Datei nicht in der Dateiliste", async () => {
      const s = setup(LEARN);
      const merge = mergeWith(s, "a\nx\nc\n");
      const result = await push(s);
      expect(result.commit).toBe(merge);
      expect(git(s.remote, "rev-parse", "refs/heads/quine/t1").trim()).toBe(merge);
      expect([...(result.files ?? [])].some((f) => f.startsWith(".quine"))).toBe(false);
    });

    it.each([
      ["Agent ändert die mitgebrachte Datei", { ".quine/learnings.md": "- eigene Regel\n" }],
      ["Agent legt eine neue Datei unter .quine/ an", { ".quine/neu.md": "neu\n" }],
      ["Agent legt eine Datei mit abweichender Schreibweise an", { ".QUINE/neu.md": "neu\n" }],
      ["Agent löscht die mitgebrachte Datei", { ".quine/learnings.md": null }],
    ] as [string, Record<string, string | null>][])("%s: kein Push", async (_name, extra) => {
      const s = setup(LEARN);
      mergeWith(s, "a\nx\nc\n", extra);
      await expect(push(s)).rejects.toThrow(/\.quine\//);
      expect(git(s.remote, "branch", "--list", "quine/t1").trim()).toBe("");
    });

    it("mitgebrachte .quine/-Datei mit Secret: weiter kein Push", async () => {
      const s = setup({ ".quine/learnings.md": `key=${KNOWN}\n` });
      mergeWith(s, "a\nx\nc\n");
      await expect(push(s, { secrets: [{ name: "TEST_SECRET", values: [KNOWN] }] })).rejects.toThrow(/Secret \(TEST_SECRET\)/);
    });
  });

  it("derselbe Merge ohne allowedMerge: weiter abgelehnt", async () => {
    const s = setup();
    mergeWith(s, "a\nx\nc\n");
    await expect(push(s, { allowedMerge: undefined })).rejects.toThrow(/Merge-Commits/);
    expect(git(s.remote, "branch", "--list", "quine/t1").trim()).toBe("");
  });

  it("falscher zweiter Elternteil: abgelehnt", async () => {
    const s = setup();
    mergeWith(s, "a\nx\nc\n");
    await expect(push(s, { allowedMerge: { targetSha: s.defaultSha } })).rejects.toThrow(/Merge-Commits/);
    expect(git(s.remote, "branch", "--list", "quine/t1").trim()).toBe("");
  });

  it("zweiter Merge-Commit des Agents (zusätzlich zum erlaubten): abgelehnt", async () => {
    const s = setup();
    mergeWith(s, "a\nx\nc\n");
    const own = git(s.dir, "rev-parse", "--abbrev-ref", "HEAD").trim();
    git(s.dir, "checkout", "--quiet", "-b", "seite", s.startSha);
    write(s.dir, "seite.txt", "s\n");
    git(s.dir, "add", ".");
    git(s.dir, "commit", "--quiet", "-m", "Seite");
    git(s.dir, "checkout", "--quiet", own);
    git(s.dir, "merge", "--no-ff", "--no-edit", "seite");
    await expect(push(s)).rejects.toThrow(/Merge-Commits/);
    expect(git(s.remote, "branch", "--list", "quine/t1").trim()).toBe("");
  });

  it("Merge, der nicht direkt auf dem Startstand liegt (erster Elternteil ein Zwischen-Commit): abgelehnt", async () => {
    const s = setup();
    write(s.dir, "zwischen.txt", "z\n");
    git(s.dir, "add", ".");
    git(s.dir, "commit", "--quiet", "-m", "Zwischen");
    mergeWith(s, "a\nx\nc\n");
    await expect(push(s)).rejects.toThrow(/Merge-Commits/);
  });

  it("bekanntes Secret nur in der Auflösung der Konfliktstelle: kein Push (der Merge fehlt in format-patch)", async () => {
    const s = setup();
    mergeWith(s, `a\nkey=${KNOWN}\nc\n`);
    const error = await push(s, { secrets: [{ name: "TEST_SECRET", values: [KNOWN] }] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushError);
    expect((error as Error).message).toMatch(/Secret \(TEST_SECRET\)/);
    expect((error as Error).message).not.toContain(KNOWN);
    expect(git(s.remote, "branch", "--list", "quine/t1").trim()).toBe("");
  });

  it("Secret-Muster nur in der Auflösung: bei block kein Push, bei warn ein Hinweis", async () => {
    const s = setup();
    mergeWith(s, `a\ntoken=${ghp}\nc\n`);
    await expect(push(s, { patternMode: "block" })).rejects.toThrow(/Secret-Muster/);
    expect(git(s.remote, "branch", "--list", "quine/t1").trim()).toBe("");
    const warned = await push(s, { patternMode: "warn" });
    expect(warned.warnings?.join(" ")).toMatch(/Secret-Muster/);
  });

  it("Secret in einer Datei, die der Merge von main mitbringt: ebenfalls kein Push (alle Änderungen gegenüber dem ersten Elternteil)", async () => {
    const s = setup();
    const seed = join(tempDir("quine-merge-seed2-"), "seed");
    git(".", "clone", "--quiet", s.remote, seed);
    write(seed, "haupt2.txt", `key=${KNOWN}\n`);
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Haupt 2");
    git(seed, "push", "--quiet", "origin", "main");
    git(s.dir, "fetch", "--quiet", "origin");
    const target = git(s.dir, "rev-parse", "refs/remotes/origin/main").trim();
    const moved = { ...s, targetSha: target };
    mergeWith(moved, "a\nx\nc\n");
    await expect(push(moved, { secrets: [{ name: "TEST_SECRET", values: [KNOWN] }] })).rejects.toThrow(/Secret \(TEST_SECRET\)/);
  });
});

describe("Einzelwerte aus JSON-Secrets im Lauf (Ende zu Ende, echter Server)", () => {
  // Beispielwerte nur zur Laufzeit zusammengesetzt (kein Token-Literal)
  const refresh = ["rt", "Zufall".repeat(4), "7x"].join("-");
  const json = JSON.stringify({ tokens: { refresh_token: refresh, access_token: ["at", "Anderer".repeat(3), "9y"].join("/") } });

  it("message- und tool_call-Ereignisse mit nur dem Einzelwert werden zu ***, Push mit dem Wert scheitert", async () => {
    const leak = async function* (task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
      if (task.phase === "plan") {
        fakeSandbox().planFile = PLAN;
        yield { type: "message", text: `Token ${refresh} Ende` };
        yield { type: "tool_call", name: "bash", input: { cmd: refresh } };
        yield { type: "done", ok: true, summary: "Plan geschrieben" };
        return;
      }
      write(cloneOf(ws), "notiz.txt", `${refresh}\n`);
      yield { type: "done", ok: true, summary: "Umgesetzt" };
    };
    const s = await createStack({ server: { maxAttempts: 1 }, agent: { script: leak }, workerEnv: { FAKE_AGENT_TOKEN: json } });
    const t = await runTask(s);
    expect(t.status).toBe("failed");
    const everything = JSON.stringify(s.events) + JSON.stringify(s.requests);
    expect(everything).not.toContain(refresh);
    expect(everything).toContain("Token *** Ende");
    expect(everything).toContain('"cmd":"***"');
    expect(failMessages(s).at(-1)).toContain("FAKE_AGENT_TOKEN");
    expect(refs(s.remote)).toEqual(["refs/heads/main"]);
  });
});
