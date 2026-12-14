# @quine/plugin-auth-oidc

Anmeldung über einen selbst betriebenen OIDC-Anbieter (Authentik, Keycloak …), Erweiterungspunkt `auth`, Kennung `oidc`. Entscheidung: `docs/decisions/0044-auth-oidc.md`, davor `0017`. Einrichtung Schritt für Schritt: `docs/betrieb.md`, Abschnitt „Anmeldung über OIDC“.

## Ablauf

1. `start`: lädt die Discovery (`{issuer}/.well-known/openid-configuration`, kurz im Speicher gehalten) und baut die Anmelde-URL: `response_type=code`, Scopes `openid profile email` (plus `groupsScope`, wenn gesetzt), `state` (zufällig), `nonce` und PKCE `S256`.
2. `complete`: prüft `state` zeitkonstant, tauscht den Code am Token-Endpunkt (`client_secret_basic`, Rückfall `client_secret_post`, wenn der Anbieter nur das anbietet), verlangt ein `id_token` und prüft es. Access- und Refresh-Token werden verworfen.

**Ohne Speicher:** `code_verifier = base64url(HMAC-SHA256(OIDC_CLIENT_SECRET, "quine-pkce:" + state))`, `nonce = base64url(HMAC-SHA256(OIDC_CLIENT_SECRET, "quine-nonce:" + state))`. Beim Rückruf werden beide neu berechnet. Ein Wechsel des Client-Secrets macht laufende Anmeldungen ungültig. Dass ein Code nur einmal einlösbar ist, stellt der Anbieter sicher.

## ID-Token

- Erlaubt sind nur `RS256` und `ES256` (fest). `none` und `HS*` werden immer abgelehnt.
- Der Schlüssel kommt ausschließlich aus dem JWKS des Anbieters (`kid`, `kty`, `use=sig`); `jwk`, `jku` und `x5u` im Header werden ignoriert. Bei unbekannter `kid` wird das JWKS einmal nachgeladen, frühestens 30 Sekunden nach dem letzten Abruf.
- Geprüft werden Signatur, `iss` (exakt), `aud` (enthält die Client-ID; bei mehreren Zielgruppen muss `azp` die Client-ID sein), `exp`, `iat`/`nbf` (60 s Toleranz), `nonce` und `sub`.

## Claims

- `subject` ist immer `sub`. Benutzername (`login`) aus dem Claim `usernameClaim` (Standard `preferred_username`), Rückfall `sub`, **nie die E-Mail**.
- Gruppen aus `groupsClaim` (Standard `groups`): Array von Strings; ein einzelner String wird zu einem Eintrag; fehlt der Claim, gibt es keine Gruppen. Pfadpräfixe wie `/` bei Keycloak werden nicht entfernt.
- Kein UserInfo-Abruf. `email_verified` wird nicht geprüft; E-Mail ist kein Freigabekriterium.

## Konfiguration

`issuer`, `usernameClaim`, `groupsClaim`, `groupsScope` setzt der Server aus den Einstellungen `auth.oidc.*` (Web-UI) ein; sie gelten nach einem Neustart und gehen einem gleichen Schlüssel in `plugins.json` vor. `caFile`, `allowedUsers` und `allowedGroups` stehen in `plugins.json`. `allowedUsers`/`allowedGroups` wertet der Server aus (`apps/server/src/auth.ts`), beide leer heißt: niemand. Ohne `issuer` ist das Plugin nicht eingerichtet (kein Startfehler, nicht aktiv).

Secrets: `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` (Umgebung, `.env` oder Tresor; nie in `plugins.json`, Logs oder Fehlertexten).

## Sicherheit des Netzzugriffs

Nur der Host des `issuer` wird angesprochen (Discovery-Endpunkte auf einem anderen Host werden abgelehnt), https (http nur für `localhost`, `127.0.0.1`, `[::1]`), keine Weiterleitungen, Zeitlimit 15 s, Antworten höchstens 1 MiB. `permissions.network` bleibt leer; der Host des Issuer ist die Freigabe (wie bei `scm-gitea`). Optional `caFile` für eine eigene Zertifizierungsstelle; die TLS-Prüfung ist nie abgeschaltet.

## Tests

`pnpm --filter @quine/plugin-auth-oidc test`: gegen einen nachgebildeten Anbieter auf Loopback (`test/fake-provider.ts`); Schlüssel und Tokens entstehen erst zur Laufzeit. Die Tests des Plugin-Hosts laden das gebaute Plugin (`pnpm --filter @quine/plugin-auth-oidc build`).
