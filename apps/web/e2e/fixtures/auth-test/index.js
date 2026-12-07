// Test-Anbieter für die Playwright-Tests der Web-UI. Liegt nur unter apps/web/e2e/fixtures und wird nur von
// e2e/global-setup.ts in den Plugin-Ordner des Test-Servers kopiert; in Produktionsordnern gibt es ihn nie.
//
// - redirect: `start` liefert eine Adresse, die gleich wieder auf den Rückruf der Web-UI zeigt (`code` = Konto, `state`).
//   Wer sich anmeldet, steht in der Datei, auf die QUINE_E2E_LOGIN_FILE zeigt (Standard: ada); der Test schreibt sie.
// - form: Felder `user` und `password` (Passwort ist "pw-<user>").
const ACCOUNTS = {
  ada: { subject: "1", login: "ada", name: "Ada Admin" },
  bob: { subject: "2", login: "bob", name: "Bob Mitglied" },
  carol: { subject: "3", login: "carol", name: "Carol Betrachterin" },
  dave: { subject: "4", login: "dave", name: "Dave Gast" },
};

class TestAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "TestAuthError";
  }
}

export default async function factory(ctx) {
  const { readFileSync } = await import("node:fs");
  const { randomBytes } = await import("node:crypto");
  const variant = ctx.config.variant ?? "redirect";
  const who = () => {
    try {
      return readFileSync(process.env.QUINE_E2E_LOGIN_FILE ?? "", "utf8").trim() || "ada";
    } catch {
      return "ada";
    }
  };
  return {
    id: variant === "form" ? "testform" : "test",
    displayName: variant === "form" ? "Test-Formular" : "Test-Anbieter",
    kind: variant === "form" ? "form" : "redirect",
    start: async ({ callbackUrl }) => {
      if (variant === "form") {
        return {
          kind: "form",
          fields: [
            { name: "user", label: "Benutzer", type: "text" },
            { name: "password", label: "Passwort", type: "password" },
          ],
        };
      }
      const state = randomBytes(12).toString("hex");
      return { kind: "redirect", url: `${callbackUrl}?code=${encodeURIComponent(who())}&state=${state}`, state };
    },
    complete: async (input, opts) => {
      if (variant === "form") {
        const account = ACCOUNTS[input.user];
        if (!account || input.password !== `pw-${input.user}`) throw new TestAuthError("Benutzer oder Passwort falsch");
        return { provider: "testform", ...account };
      }
      if (opts.expectedState === undefined || input.state !== opts.expectedState) throw new TestAuthError("state passt nicht");
      const account = ACCOUNTS[input.code];
      if (!account) throw new TestAuthError("Der Code ist ungültig");
      return { provider: "test", ...account };
    },
  };
}
