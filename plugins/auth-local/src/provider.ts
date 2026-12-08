import type { AuthProvider, AuthStartResult, CredentialCheck, ExternalIdentity } from "@quine/plugin-sdk";

export const PROVIDER_ID = "local";
/** Eine Meldung für unbekannten Login und falsches Passwort. */
export const WRONG_CREDENTIALS = "Benutzer oder Passwort falsch";
const MAX_FIELD = 1000;

/**
 * Formular-Anmeldung (Entscheidung 0023). Das Plugin kennt weder Hashes noch Speicher: Es reicht Login und Passwort an
 * `ctx.credentials` des Servers weiter und gibt dessen Antwort als Identität zurück.
 */
export class LocalAuthProvider implements AuthProvider {
  readonly id = PROVIDER_ID;
  readonly displayName = "Benutzer und Passwort";
  readonly kind = "form" as const;

  constructor(private readonly credentials: CredentialCheck) {}

  async start(): Promise<AuthStartResult> {
    return {
      kind: "form",
      fields: [
        { name: "login", label: "Benutzer", type: "text" },
        { name: "password", label: "Passwort", type: "password" },
      ],
    };
  }

  async complete(input: Record<string, string>): Promise<ExternalIdentity> {
    const login = input["login"];
    const password = input["password"];
    if (typeof login !== "string" || typeof password !== "string" || login.trim() === "" || password === "") {
      throw new Error(WRONG_CREDENTIALS);
    }
    if (login.length > MAX_FIELD || password.length > MAX_FIELD) throw new Error(WRONG_CREDENTIALS);
    const found = await this.credentials.verify(login, password);
    if (!found) throw new Error(WRONG_CREDENTIALS);
    return {
      provider: PROVIDER_ID,
      subject: found.subject,
      login: found.login,
      ...(found.name === undefined ? {} : { name: found.name }),
    };
  }
}
