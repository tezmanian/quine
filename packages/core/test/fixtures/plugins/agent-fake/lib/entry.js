export default async function factory(ctx) {
  return {
    id: "fake-agent",
    loggedConfig: ctx.config,
    detect: async () => ({ installed: true, version: "0.0.0", auth: "none" }),
    run: async function* () {
      yield { type: "done", ok: true, summary: "nichts zu tun" };
    },
    cancel: async () => {},
  };
}
