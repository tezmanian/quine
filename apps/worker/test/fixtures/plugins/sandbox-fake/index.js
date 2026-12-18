// Fake-Sandbox: hält fest, was der Worker anlegt, ausführt und entfernt. Der Test steuert sie über globalThis.__fakeSandbox.
// Ist `repoUrl` ein lokaler Pfad (Test-Remote oder Prüf-Repo) und `workDir` gesetzt, legt sie wie das Docker-Plugin einen
// echten Klon unter `<workDir>/<id>` an; `exec` läuft dann direkt in diesem Klon auf dem Host (statt im Container).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const git = (cwd, args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  });

export default function factory(ctx) {
  const state = (globalThis.__fakeSandbox ??= {});
  state.config = ctx.config;
  state.created ??= [];
  state.destroyed ??= [];
  state.execCalls ??= [];
  state.clones ??= {};
  let counter = 0;
  const defaultExec = (cmd, id) => {
    const dir = state.clones[id];
    if (cmd[0] === "node" && cmd[1] === "-e" && state.portDown) return { code: 1, stdout: "", stderr: "" }; // Port-Probe der Vorschau
    if (cmd.includes("--version")) return { code: 0, stdout: `${state.claudeVersion ?? "2.1.330"} (Claude Code)\n`, stderr: "" };
    if (cmd.includes("status") && state.gitStatusFails) return { code: 128, stdout: "", stderr: "fatal: kein Repo" };
    if (cmd.includes("status") && (state.gitStatus !== undefined || dir === undefined)) return { code: 0, stdout: state.gitStatus ?? " M src/a.ts\u0000", stderr: "" };
    if (cmd[0] === "cat") {
      if (state.planFile !== undefined) return { code: 0, stdout: state.planFile, stderr: "" };
      const path = dir === undefined ? undefined : cmd[1].replace(/^\/workspace/, dir);
      return path !== undefined && existsSync(path) ? { code: 0, stdout: readFileSync(path, "utf8"), stderr: "" } : { code: 1, stdout: "", stderr: "cat: Datei nicht gefunden" };
    }
    if (cmd[0] === "test" && cmd[1] === "-f") {
      // wie ein Container, in den der Klon eingehängt ist; hideHostFiles: falscher Mount, der Ordner ist leer
      const path = dir === undefined ? undefined : cmd[2].replace(/^\/workspace/, dir);
      return path !== undefined && !state.hideHostFiles && existsSync(path) ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" };
    }
    if (cmd[0] === "git" && dir !== undefined) {
      try {
        return { code: 0, stdout: git(dir, cmd.slice(1)), stderr: "" };
      } catch (error) {
        return { code: typeof error.status === "number" ? error.status : 1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? error.message) };
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return {
    id: "fake-sandbox",
    get capabilities() {
      return state.noMultiRepoMounts ? undefined : { multiRepoMounts: true };
    },
    create: async (input) => {
      if (state.createError) throw new Error(state.createError);
      // wie ein privates Repo: ohne Zugangsdaten (gitEnv) lässt es sich nicht klonen
      if (state.requireGitEnv && !input.gitEnv?.GIT_CONFIG_VALUE_0) throw new Error("Klonen fehlgeschlagen: Authentication failed");
      const id = `fake-sbx-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
      let hostDir;
      if (ctx.config.workDir && existsSync(input.repoUrl)) {
        mkdirSync(ctx.config.workDir, { recursive: true });
        hostDir = join(ctx.config.workDir, id);
        // wie das Docker-Plugin: Klon, dann Branch (vorhanden: auschecken, sonst neu); Zeilenenden in Ruhe lassen
        git(ctx.config.workDir, ["clone", "--quiet", "--config", "core.autocrlf=false", "--config", "core.eol=lf", input.repoUrl, hostDir]);
        let exists = true;
        try {
          git(hostDir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${input.branch}`]);
        } catch {
          exists = false;
        }
        git(hostDir, exists ? ["checkout", "--quiet", "-B", input.branch, `origin/${input.branch}`] : ["checkout", "--quiet", "-b", input.branch]);
        state.clones[id] = hostDir;
      }
      state.created.push({ id, input });
      return {
        id,
        path: "/workspace",
        branch: input.branch,
        hostPath: state.noHostPath ? undefined : hostDir,
        exec: async (cmd, opts) => {
          state.execCalls.push({ id, cmd, opts });
          // execOverride: Test fängt einzelne Befehle ab (`undefined` = weiter wie sonst)
          const own = state.execOverride?.(cmd, id);
          if (own !== undefined) return own;
          return state.exec ? state.exec(cmd, id) : defaultExec(cmd, id);
        },
        // Der Worker startet selbst nichts; der Fake-Agent kann `ws.spawn` aufrufen, um die Umgebung zu prüfen, die der Wrapper mitgibt.
        spawn: (cmd, opts) => {
          (state.spawnCalls ??= []).push({ id, cmd, env: opts?.env });
          // Der Test kann `spawn` selbst übernehmen (Vorschau: Server und Browser); `undefined` heißt: weiter wie sonst
          if (state.spawn) {
            const own = state.spawn(cmd, opts, id, state.clones[id]);
            if (own) return own;
          }
          // Prüfbefehl des Workers (bash -c): Der Test legt mit `state.checks` fest, was er ausgibt und wie er endet.
          if (cmd[0] === "bash" && state.checks) {
            const r = state.checks(opts?.timeoutMs);
            let killed = false;
            return {
              lines: (async function* () {
                for (const l of r.lines ?? []) yield l;
                while (r.hang && !killed) await new Promise((res) => setTimeout(res, 5));
              })(),
              stderr: () => r.stderr ?? "",
              wait: async () => ({ code: killed ? 143 : (r.code ?? 0) }),
              kill: async () => {
                killed = true;
                state.checksKilled = (state.checksKilled ?? 0) + 1;
              },
            };
          }
          // e2e-Erkennung des Workers (`find`): Der Test legt mit `state.findLines` fest, was gefunden wird (Standard: nichts).
          if (cmd[0] === "find") {
            return { lines: (async function* () { for (const l of state.findLines ?? []) yield l; })(), stderr: () => "", wait: async () => ({ code: state.findCode ?? 0 }), kill: async () => undefined };
          }
          return { lines: (async function* () {})(), stderr: () => "", wait: async () => ({ code: 0 }), kill: async () => undefined };
        },
      };
    },
    // Der Klon bleibt liegen (der Test prüft ihn danach); der Ordner des Tests wird am Ende gelöscht.
    destroy: async (id) => {
      if (state.destroyFails?.includes(id)) throw new Error(`destroy ${id} fehlgeschlagen`);
      state.destroyed.push(id);
    },
    list: async () => [...(state.orphans ?? [])],
  };
}
