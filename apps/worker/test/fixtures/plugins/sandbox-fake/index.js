// Fake-Sandbox: hält fest, was der Worker anlegt, ausführt und entfernt. Der Test steuert sie über globalThis.__fakeSandbox.
export default function factory(ctx) {
  const state = (globalThis.__fakeSandbox ??= {});
  state.config = ctx.config;
  state.created ??= [];
  state.destroyed ??= [];
  state.execCalls ??= [];
  let counter = 0;
  const defaultExec = (cmd) => {
    if (cmd.includes("--version")) return { code: 0, stdout: `${state.claudeVersion ?? "2.1.330"} (Claude Code)\n`, stderr: "" };
    if (cmd.includes("status")) return state.gitStatusFails ? { code: 128, stdout: "", stderr: "fatal: kein Repo" } : { code: 0, stdout: state.gitStatus ?? " M src/a.ts\u0000", stderr: "" };
    if (cmd[0] === "cat") return state.planFile === undefined ? { code: 1, stdout: "", stderr: "cat: Datei nicht gefunden" } : { code: 0, stdout: state.planFile, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return {
    id: "fake-sandbox",
    create: async (input) => {
      if (state.createError) throw new Error(state.createError);
      const id = `fake-sbx-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
      state.created.push({ id, input });
      return {
        id,
        path: "/workspace",
        branch: input.branch,
        exec: async (cmd, opts) => {
          state.execCalls.push({ id, cmd, opts });
          return state.exec ? state.exec(cmd, id) : defaultExec(cmd);
        },
        spawn: () => {
          throw new Error("spawn wird vom Worker nicht benutzt");
        },
      };
    },
    destroy: async (id) => {
      if (state.destroyFails?.includes(id)) throw new Error(`destroy ${id} fehlgeschlagen`);
      state.destroyed.push(id);
    },
    list: async () => [...(state.orphans ?? [])],
  };
}
