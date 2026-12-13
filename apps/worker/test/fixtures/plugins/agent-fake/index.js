// Fake-Agent: Der Test legt in globalThis.__fakeAgent fest, was `run` tut.
export default function factory(ctx) {
  const state = (globalThis.__fakeAgent ??= {});
  state.loadedConfig = ctx.config;
  state.secrets = ctx.secrets;
  return {
    id: "claude-code",
    detect: async () => (state.detect ? state.detect() : { installed: true, version: ctx.config.imageVersion, auth: "subscription" }),
    run: (task, ws) => {
      (state.runs ??= []).push({ task, ws });
      return state.script ? state.script(task, ws, state) : (async function* () { yield { type: "done", ok: true, summary: "fertig" }; })();
    },
    cancel: async (runId) => {
      (state.cancelled ??= []).push(runId);
      state.onCancel?.(runId);
    },
  };
}
