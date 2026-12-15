/**
 * Dünner Client für den Bot Connector (nur `fetch`, keine Abhängigkeit). Zugangsdaten stehen nur im Aufruf und werden nie in einer
 * Meldung oder einem Log genannt (`scrub`). Die Adresse des Connectors (`serviceUrl`) stammt aus der Aktivität, also von außen: Das
 * App-Token geht nur an erlaubte Hosts (`isAllowedServiceUrl`).
 */

export const APP_ID_SECRET = "TEAMS_APP_ID";
export const APP_PASSWORD_SECRET = "TEAMS_APP_PASSWORD";
export const TOKEN_URL = "https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token";
export const SCOPE = "https://api.botframework.com/.default";
/** Hosts, an die das App-Token gehen darf (gleich dem Manifest) */
export const ALLOWED_SERVICE_HOSTS: readonly string[] = ["smba.trafficmanager.net"];
export const MAX_TEXT = 4000;

export class TeamsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "TeamsError";
  }
}

export function scrub(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s !== undefined && s !== "") out = out.split(s).join("***").split(encodeURIComponent(s)).join("***");
  return out;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 200);

/** Nur https, kein Benutzerteil, Host aus der Liste, kein Port */
export function isAllowedServiceUrl(serviceUrl: string): boolean {
  try {
    const u = new URL(serviceUrl);
    return u.protocol === "https:" && u.username === "" && u.password === "" && u.port === "" && ALLOWED_SERVICE_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface Button {
  id: string;
  label: string;
}

export interface TeamsClientOptions {
  secrets: (name: string) => Promise<string | undefined>;
  fetch?: typeof fetch;
  /** Millisekunden */
  now?: () => number;
}

export interface SendInput {
  serviceUrl: string;
  conversation: string;
  text: string;
  /** Aktivität, auf die geantwortet wird */
  replyTo?: string;
  buttons?: readonly Button[];
}

export function buildActivity(text: string, buttons: readonly Button[], buttonKey: string): Record<string, unknown> {
  const clipped = text.slice(0, MAX_TEXT);
  if (buttons.length === 0) return { type: "message", text: clipped, textFormat: "plain" };
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          type: "AdaptiveCard",
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          version: "1.4",
          body: [{ type: "TextBlock", text: clipped, wrap: true }],
          actions: buttons.map((b) => ({ type: "Action.Submit", title: b.label.slice(0, 40), data: { [buttonKey]: b.id } })),
        },
      },
    ],
  };
}

export class TeamsClient {
  private token: { value: string; expires: number } | undefined;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: TeamsClientOptions) {
    this.doFetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private async credentials(): Promise<{ id: string; password: string }> {
    const id = await this.options.secrets(APP_ID_SECRET);
    const password = await this.options.secrets(APP_PASSWORD_SECRET);
    if (!id || !password) throw new TeamsError(`Secret ${APP_ID_SECRET} oder ${APP_PASSWORD_SECRET} fehlt`);
    return { id, password };
  }

  private async accessToken(): Promise<string> {
    if (this.token !== undefined && this.token.expires > this.now()) return this.token.value;
    const { id, password } = await this.credentials();
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: password, scope: SCOPE });
    let res: Response;
    try {
      res = await this.doFetch(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString(), redirect: "error" });
    } catch (error) {
      throw new TeamsError(`Token-Abruf: ${firstLine(scrub(error instanceof Error ? error.message : String(error), [id, password]))}`);
    }
    if (!res.ok) throw new TeamsError(`Token-Abruf: HTTP ${res.status}`, res.status);
    const body = (await res.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || body.access_token === "") throw new TeamsError("Token-Abruf: Antwort ohne Token");
    const seconds = typeof body.expires_in === "number" ? body.expires_in : 300;
    this.token = { value: body.access_token, expires: this.now() + Math.max(0, seconds - 60) * 1000 };
    return body.access_token;
  }

  /** Sendet eine Nachricht (oder Antwort); liefert die Kennung der gesendeten Aktivität. Wirft `TeamsError` ohne Zugangsdaten im Text. */
  async send(input: SendInput, buttonKey: string): Promise<{ id: string }> {
    if (!isAllowedServiceUrl(input.serviceUrl)) throw new TeamsError("serviceUrl nicht erlaubt");
    const base = input.serviceUrl.replace(/\/+$/, "");
    const path = `${base}/v3/conversations/${encodeURIComponent(input.conversation)}/activities${input.replyTo === undefined ? "" : `/${encodeURIComponent(input.replyTo)}`}`;
    const token = await this.accessToken();
    let res: Response;
    try {
      res = await this.doFetch(path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(buildActivity(input.text, input.buttons ?? [], buttonKey)),
        redirect: "error",
      });
    } catch (error) {
      throw new TeamsError(`Senden: ${firstLine(scrub(error instanceof Error ? error.message : String(error), [token]))}`);
    }
    if (res.status === 401) this.token = undefined;
    if (!res.ok) throw new TeamsError(`Senden: HTTP ${res.status}`, res.status);
    const body = (await res.json().catch(() => ({}))) as { id?: unknown };
    if (typeof body.id !== "string" || body.id === "") throw new TeamsError("Senden: Antwort ohne Kennung");
    return { id: body.id };
  }
}
