/** Fehler der Anmeldung. Meldungen sind deutsch und enthalten nie Secrets, Codes oder Tokens. */
export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}
