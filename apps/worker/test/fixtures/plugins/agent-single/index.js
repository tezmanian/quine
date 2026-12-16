// Fake-Agent mit genau einem deklarierten Secret (wie codex): geladen, sobald SINGLE_AGENT_TOKEN gesetzt ist.
export default function factory(ctx) {
  return {
    id: "single-agent",
    detect: async () => ((await ctx.secrets("SINGLE_AGENT_TOKEN")) ? { installed: true, version: "1.0.0", auth: "apikey" } : { installed: false, auth: "none" }),
    run: async function* () { yield { type: "done", ok: true, summary: "einzeln" }; },
    cancel: async () => {},
  };
}
