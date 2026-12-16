// Fake-Agent, der beide deklarierten Secrets braucht: fehlt eines, meldet detect() installed: false.
export default function factory(ctx) {
  return {
    id: "both-agent",
    detect: async () => ((await ctx.secrets("BOTH_AGENT_A")) && (await ctx.secrets("BOTH_AGENT_B")) ? { installed: true, version: "1.0.0", auth: "apikey" } : { installed: false, auth: "none" }),
    run: async function* () { yield { type: "done", ok: true, summary: "beide" }; },
    cancel: async () => {},
  };
}
