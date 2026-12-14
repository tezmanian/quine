export default function factory(ctx) {
  return { id: "needs-secret", ctx, notify: async () => {} };
}
