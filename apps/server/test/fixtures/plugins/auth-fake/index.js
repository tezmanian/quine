// Fake-Anmeldung für Tests. Zwei Varianten über die Konfiguration (`variant`):
//  - redirect: start liefert url + state; complete prüft `code` und `state` (expectedState) und liefert die Identität zum Code.
//  - form: start liefert Felder; complete prüft Benutzer und Passwort ("pw-<benutzer>").
// Konten stehen in globalThis.__fakeAuth.accounts (Schlüssel: Code bzw. Benutzername); `calls` hält die Aufrufe fest.
// Eigener Fehlertyp wie bei TrackerError: Das SDK kennt keinen AuthError.
class FakeAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "FakeAuthError";
  }
}

export default async function factory(ctx) {
  const secret = await ctx.secrets("AUTH_FAKE_SECRET");
  const state = (globalThis.__fakeAuth ??= {});
  state.accounts ??= {};
  state.calls ??= [];
  state.counter ??= 0;
  const variant = ctx.config.variant ?? "redirect";
  return {
    id: "fake",
    displayName: "Fake-Anmeldung",
    kind: variant === "form" ? "form" : "redirect",
    start: async ({ callbackUrl }) => {
      state.calls.push({ method: "start", callbackUrl });
      if (state.startError) throw new FakeAuthError(state.startError);
      if (variant === "form") {
        return {
          kind: "form",
          fields: [
            { name: "user", label: "Benutzer", type: "text" },
            { name: "password", label: "Passwort", type: "password" },
          ],
        };
      }
      state.counter += 1;
      const stateValue = state.fixedState ?? `state-${state.counter}-abcdefghij`;
      return { kind: "redirect", url: `https://login.example.test/authorize?state=${stateValue}`, state: stateValue };
    },
    complete: async (input, opts) => {
      state.calls.push({ method: "complete", input: { ...input }, expectedState: opts.expectedState });
      if (state.completeError) throw new FakeAuthError(state.completeError);
      if (variant === "form") {
        const account = state.accounts[input.user];
        if (!account || input.password !== `pw-${input.user}`) {
          // mehrzeilig und mit Secret, damit der Server kürzt und schwärzt
          throw new FakeAuthError(`Benutzer oder Passwort falsch (intern: ${secret})\n    at stack/trace.js:1:1\nweitere Zeile`);
        }
        return { provider: "fake", ...account };
      }
      if (opts.expectedState === undefined || input.state !== opts.expectedState) throw new FakeAuthError("state passt nicht");
      const account = state.accounts[input.code];
      if (!account) throw new FakeAuthError("Der Code ist ungültig");
      return { provider: "fake", ...account };
    },
  };
}
