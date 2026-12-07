# @quine/plugin-auth-github

Anmeldung mit GitHub (Erweiterungspunkt `auth`, Kennung `github`). GitHub **OAuth App** (nicht GitHub App), Web-Flow mit `state` und PKCE. Entscheidung: `docs/decisions/0017-anmeldung-und-server-betrieb.md`, Abschnitt 3.

## OAuth App anlegen

1. GitHub → *Settings* → *Developer settings* → *OAuth Apps* → *New OAuth App* (für eine Organisation unter deren *Settings* → *Developer settings*).
2. *Homepage URL*: die Adresse der Web-UI, z. B. `http://quine.lan:3000`.
3. *Authorization callback URL*: `<QUINE_WEB_PUBLIC_URL>/auth/callback/github`, z. B. `http://quine.lan:3000/auth/callback/github`. Das funktioniert auch im internen Netz: Der Rückruf ist eine Weiterleitung im Browser, GitHub muss die Adresse nicht erreichen. Der Server braucht nur ausgehenden Zugang zu `github.com` und `api.github.com`.
4. *Client ID* und ein *Client secret* erzeugen und als Secrets ablegen (nicht ins Repo, nicht in den Chat): Umgebungsvariablen oder Zeilen in `<QUINE_DATA_DIR>/.env`:

   ```
   GITHUB_OAUTH_CLIENT_ID=<Client ID>
   GITHUB_OAUTH_CLIENT_SECRET=<Client secret>
   ```

   Das sind die Zugangsdaten einer eigenen OAuth App, **nicht** das `GITHUB_TOKEN` der Repos.
5. Plugin aktivieren (Plugins in der Web-UI oder Plugin-Konfiguration des Servers). Den ersten Admin legt `QUINE_BOOTSTRAP_ADMIN` fest (GitHub-Login); sobald ein `auth`-Plugin aktiv ist, ist `QUINE_WEB_PASSWORD` abgeschaltet.

## Konfiguration

| Feld | Standard | Bedeutung |
| --- | --- | --- |
| `allowedUsers` | `[]` | GitHub-Logins, die sich anmelden dürfen. Wertet der Server aus. |
| `allowedGroups` | `[]` | GitHub-Organisationen, deren Mitglieder sich anmelden dürfen. Nicht leer: das Plugin fordert zusätzlich den Scope `read:org` an und liefert die Organisationen als `groups`. Wertet der Server aus. |

Ohne `allowedGroups` ist der Scope nur `read:user`. **Organisationen mit Zugriffsbeschränkung für OAuth Apps** (*OAuth App access restrictions*) zeigen die Mitgliedschaft erst, wenn ein Owner die App dort freigegeben hat; sonst fehlt die Organisation in `groups`. Ohne `read:org` wären nur öffentliche Mitgliedschaften sichtbar.

## Verhalten

- `subject` ist die **numerische GitHub-ID** (ein umbenannter Login bleibt derselbe Benutzer); `login`, `name`, `email`, `avatarUrl` kommen aus `GET /user`. `groups` sind die Logins der Organisationen (nur mit `read:org`; GitHub-Teams sind bewusst nicht enthalten).
- **PKCE ohne eigenen Speicher:** `code_verifier = base64url(HMAC-SHA256(GITHUB_OAUTH_CLIENT_SECRET, "quine-pkce:" + state))`. `start` bildet daraus die `code_challenge` (S256), `complete` berechnet den Verifier aus dem erwarteten `state` neu. Ein Wechsel des Client-Secrets macht laufende Anmeldungen ungültig (gewollt; der State läuft nach 10 Minuten ab).
- **`start` ohne Nebenwirkung:** nur die URL wird berechnet, kein Netzaufruf, nichts gespeichert (der Server ruft `start` auch beim Auflisten der Anbieter auf).
- **Datenschutz:** Das Access-Token von GitHub liegt nur in lokalen Variablen von `complete`, wird nach der Prüfung verworfen und nie gespeichert, geloggt oder zurückgegeben. Fehler sind `AuthError` mit deutscher Meldung ohne Secrets, Code, Token oder Verifier.
- Weiterleitungen werden nicht verfolgt; es werden nur `github.com` und `api.github.com` angesprochen.

## Tests

`pnpm --filter @quine/plugin-auth-github test`: msw wie bei `scm-github` (inklusive Schutz vor Proxy-Variablen der Sandbox). Der echte Login steht offen in [VERIFIED.md](VERIFIED.md).
