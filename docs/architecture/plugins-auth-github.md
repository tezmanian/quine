# plugins/auth-github

`GithubAuthProvider` (`AuthProvider`, Kennung `github`, Anzeige „Mit GitHub anmelden“): Anmeldung über eine GitHub **OAuth App** (Web-Flow mit `state` und PKCE), Entscheidung 0017, Abschnitt 3. Rechte laut Manifest: `network: ["github.com", "api.github.com"]`, `secrets: ["GITHUB_OAUTH_CLIENT_ID", "GITHUB_OAUTH_CLIENT_SECRET"]`; Konfiguration `allowedUsers` und `allowedGroups` (beide Listen, Standard `[]`; der Server wertet sie aus, das Plugin liest `allowedGroups` nur, um `read:org` anzufordern). Die Secrets werden erst bei `start`/`complete` gelesen.

- **`start`** baut nur die URL (`client_id`, `redirect_uri`, Scope `read:user`, mit `allowedGroups` zusätzlich `read:org`, `state`, `code_challenge`, S256): kein Netzaufruf, nichts gespeichert, keine Logs. Die Art der Anmeldung steht als Feld `kind: "redirect"` am Provider; der Server ruft `start` dafür nicht auf.
- **PKCE ohne Speicher:** `code_verifier = base64url(HMAC-SHA256(GITHUB_OAUTH_CLIENT_SECRET, "quine-pkce:" + state))`; `complete` berechnet ihn aus `expectedState` neu. Ein Secret-Wechsel macht laufende Anmeldungen ungültig.
- **`complete`** prüft `state` zeitkonstant, tauscht den Code (`POST github.com/login/oauth/access_token`, auch Fehler im 200-Body), liest `GET /user` (`subject` = numerische ID) und mit `allowedGroups` `GET /user/orgs` (paginiert) als `groups`. Das GitHub-Token wird nach der Prüfung verworfen, nie gespeichert oder geloggt. Weiterleitungen werden nicht verfolgt.
- **Fehler** sind `AuthError` (im Plugin definiert, das SDK hat keine) mit deutscher Meldung ohne Secrets, Code, Token und Verifier.
- **Tests:** msw wie bei `scm-github` (inklusive Proxy-Schutz); der echte Login steht offen in `plugins/auth-github/VERIFIED.md`.
