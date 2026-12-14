// Zweiter Fake-Agent: wird nur geladen, wenn SECOND_AGENT_TOKEN gesetzt ist. Der Test liest globalThis.__secondLoaded.
export default function factory(ctx) {
  globalThis.__secondLoaded = (globalThis.__secondLoaded ?? 0) + 1;
  return {
    id: "second-agent",
    detect: async () => ((await ctx.secrets("SECOND_AGENT_TOKEN")) ? { installed: true, version: ctx.config.imageVersion, auth: "subscription" } : { installed: false, auth: "none" }),
    run: async function* () { yield { type: "done", ok: true, summary: "zweiter" }; },
    cancel: async () => {},
  };
}
