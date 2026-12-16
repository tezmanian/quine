// Fake-Chat: hält fest, was der Server sendet (`sent`) und wer sich für eingehende Ereignisse angemeldet hat (`handler`).
// `buttons = true` meldet die Fähigkeit Buttons; `replyError` lässt `reply` scheitern.
export default function factory() {
  const state = (globalThis.__fakeChat ??= { sent: [], registrations: 0 });
  return {
    id: "chat-fake-matrix",
    service: "matrix",
    start: async () => undefined,
    stop: async () => undefined,
    capabilities: () => ({ threads: true, buttons: state.buttons === true, edit: false, files: false }),
    reply: async (ref, text, options) => {
      if (state.replyError) throw new Error(state.replyError);
      state.sent.push({ ref, text, buttons: options?.buttons });
      return { ref: `bot-${state.sent.length}` };
    },
    listReplies: async () => [],
    onMessage: (handler) => {
      state.handler = handler;
      state.registrations += 1;
    },
  };
}
