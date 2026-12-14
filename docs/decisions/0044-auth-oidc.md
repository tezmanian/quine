# Entscheidung 0044: Anmeldung über OIDC (auth-oidc)

Stand: 2026-12-13 · **freigegeben durch den Betreiber (14.12.2026, 10:57).** Anlass: Ticket „Neues Plugin plugins/auth-oidc“ und Entscheidung 0017 (Schritt 5 und Abschnitt „Später“). Benutzer sollen sich über einen selbst betriebenen OIDC-Anbieter (Authentik, Keycloak …) anmelden. Das Plugin wird erst nach Freigabe gebaut (Folge-Ticket, Label `quine` erst dann).

Mit „**Vorschlag**“ gekennzeichnete Alternativen sind meine Empfehlung; der Betreiber muss nur ankreuzen.

## Ausgangslage

- `AuthProvider` und `ExternalIdentity` aus 0017 tragen OIDC ohne SDK-Änderung (`kind: "redirect"`, optionales `groups`). `packages/plugin-sdk/src/index.ts` bleibt unverändert.
- Der Server verwaltet Benutzer und Sitzungen; das Plugin liefert nur die geprüfte Identität.
- `auth-github` ist das Muster: `state` zufällig, PKCE ohne Speicher (Verifier per HMAC aus Client-Secret und `state`).
- Freigabe über `allowedUsers` / `allowedGroups`; beide leer = niemand (0017).

## Entscheidung

### 1. Issuer und Discovery

- Eine Einstellung `issuer` (https-URL). Discovery über `{issuer}/.well-known/openid-configuration`.
- Das Feld `issuer` im Dokument muss **exakt** dem konfigurierten Wert entsprechen, sonst Abbruch.
- `authorization_endpoint`, `token_endpoint`, `jwks_uri` müssen https sein. Offen: derselbe Host verlangt oder andere Hosts ausdrücklich zulässig (siehe Offene Punkte).
- Discovery und JWKS werden kurz im Speicher zwischengespeichert. Bei unbekannter `kid` einmaliges Nachladen mit Mindestabstand.
- Genau ein Anbieter je Plugin-Instanz.

### 2. Secrets

- `OIDC_CLIENT_ID` und `OIDC_CLIENT_SECRET` aus Umgebung bzw. Tresor (0037), nie in `plugins.json`, Logs oder Fehlertexten.
- Client-Authentifizierung am Token-Endpunkt per `client_secret_basic`; Rückfall `client_secret_post`, wenn die Discovery nur das anbietet.
- Scopes: `openid profile email`, plus ein Gruppen-Scope nur, wenn eingestellt.

### 3. Claims

- Benutzername aus einstellbarem Claim (Standard `preferred_username`, Rückfall direkt `sub`; kein Rückfall auf `email`, da ungeprüft und sonst Umgehung von `allowedUsers`/Bootstrap).
- Die stabile Kennung (subject) ist immer `sub`, nie der Name.
- Gruppen aus einstellbarem Claim (Standard `groups`): Array von Strings; ein einzelner String wird zu einem Eintrag; fehlt der Claim, gibt es keine Gruppen.
- Claims kommen aus dem ID-Token. UserInfo nur als offener Punkt.

### 4. Erlaubte Algorithmen und Prüfung

- Nur `RS256` und `ES256`; die Liste ist fest, nicht konfigurierbar.
- `alg: none` und `HS*` werden immer abgelehnt, unabhängig vom Header.
- Der Schlüssel kommt ausschließlich aus dem JWKS des Anbieters (`kid`, `kty`, `use=sig`), nie aus dem Token (`jwk`, `jku`, `x5u` werden ignoriert).
- Geprüft werden Signatur, `iss`, `aud` (enthält `client_id`; bei mehreren `aud` zusätzlich `azp`), `exp`, `iat`/`nbf` mit kleiner Toleranz (60 s) und `nonce`.

### 5. nonce und PKCE ohne Speicher

- `state` zufällig wie bei `auth-github`.
- `code_verifier = base64url(HMAC-SHA256(secret, "quine-pkce:" + state))`, `nonce = base64url(HMAC-SHA256(secret, "quine-nonce:" + state))` (andere Domänenbezeichnung als beim Verifier). Challenge-Methode `S256`.
- Beim Rückruf werden Verifier und nonce neu berechnet; die nonce wird gegen das ID-Token geprüft.
- Wiederverwendung des `state` schließt der Server über `expectedState` (Sitzungs-Cookie) aus.
- Grenze: Ohne Speicher gibt es keine Einmal-Bindung des Codes im Plugin; das übernimmt der Anbieter (Code ist dort einmalig).

### 6. Netzrechte bei konfigurierbarem Host

- Das Plugin braucht ausgehenden Zugriff auf den Host aus `issuer` und dessen Endpunkte/JWKS. Server-Plugins sprechen den Anbieter direkt; die Sandbox der Agenten bekommt nichts davon.
- SSRF-Schutz: nur https, keine Weiterleitungen auf andere Hosts, Timeouts, Größenbegrenzung der Antworten.
- Optional eigenes CA-Zertifikat (`caFile`) wie in 0041, nie „TLS-Prüfung aus“.

### 7. http nur für localhost

Alternativen:

- [ ] (a) Nur https.
- [x] (b) **Vorschlag:** http nur für Loopback (`localhost`, `127.0.0.1`, `[::1]`) für Tests und Entwicklung (Mock-Anbieter, lokales Keycloak).
- [ ] (c) Frei konfigurierbar mit Warnung.

### 8. Zuordnung zu allowedUsers / allowedGroups

- `allowedUsers` vergleicht gegen den gewählten Benutzernamen-Claim, `allowedGroups` gegen die Werte des Gruppen-Claims; der Vergleich folgt der bestehenden Server-Logik in `auth.ts`: Werte werden getrimmt und kleingeschrieben, die Groß-/Kleinschreibung wird also nicht beachtet.
- Beides leer = niemand. Die bestehende Server-Logik in `auth.ts` bleibt unverändert.
- E-Mail-Adressen dienen nicht als Freigabekriterium, solange `email_verified` nicht geprüft wird (offener Punkt).

### 9. Tests

Nachgebildeter Anbieter (lokaler HTTP-Server oder msw) mit Discovery, JWKS und Token-Endpunkt. Fälle: Erfolg mit RS256 und ES256, falsche Signatur, `alg: none` / HS256, falscher `iss` / `aud`, abgelaufen, falsche nonce, falscher state, fehlendes `id_token`, Schlüsselwechsel (`kid`), Gruppen-Claim als Array / String / fehlend, Discovery-Issuer-Abweichung, nicht-https-Endpunkte.

## Bausteine

- **A** `plugins/auth-oidc`: Discovery, PKCE/nonce, JWKS-Prüfung, Claims, Tests.
- **B** Einstellungen im Server: `settings.ts`, Formatprüfung für https-URL über `FORMAT_VALIDATORS`, Texte de/en in `settings.json`, Fixture unter `apps/server/test/fixtures/settings`.
- **C** Doku `docs/betrieb.md` mit Beispielen Authentik und Keycloak (Redirect-URI, Client-Typ vertraulich, Gruppen-Claim/Mapper).
- **D** Web nur falls nötig: Prüfung, ob die Login-Seite (Knopftext aus `displayName`, Fehlermeldungen) ohne Änderung reicht; sonst Texte in de/en.
- **E** `SPEC.md`, `ARCHITECTURE.md`, `VERIFIED.md` (manuell gegen echtes Authentik/Keycloak).

## Offene Punkte für den Betreiber

1. Anbieter und Version (Authentik, Keycloak, andere)? Vorschlag: beide in `docs/betrieb.md`, zuerst Authentik.
2. http für localhost: siehe 7, Vorschlag (b).
3. Gruppen-Claim-Name und Pfadpräfixe (Keycloak liefert ggf. `/gruppe`). Vorschlag: Standard `groups`, Präfix `/` nicht entfernen, der Betreiber nutzt den Mapper „Full group path: aus“.
4. Weitere Algorithmen (PS256, EdDSA)? Vorschlag: nein, erst bei Bedarf.
5. UserInfo-Abruf als Rückfall für fehlende Claims? Vorschlag: nein.
6. `email_verified` prüfen und E-Mail als Freigabekriterium zulassen? Vorschlag: nein.
7. Abmelden beim Anbieter (RP-initiated logout)? Vorschlag: nein, nur Quine-Sitzung beenden.
8. Mehrere Anbieter gleichzeitig? Vorschlag: nein.
9. Endpunkte auf anderem Host als `issuer` zulassen? Vorschlag: nein, derselbe Host.
10. Erste Anmeldung/Bootstrap nach 0017 unverändert übernehmen? Vorschlag: ja.

## Nicht Teil dieser Entscheidung

- SAML.
- Mehrere OIDC-Anbieter gleichzeitig.
- Refresh-Tokens und Sitzungsverlängerung über den Anbieter.
- Provisionierung (SCIM).
- Änderung von `packages/plugin-sdk/src/index.ts`.
