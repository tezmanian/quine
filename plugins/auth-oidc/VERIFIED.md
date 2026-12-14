# Verifizierung: plugins/auth-oidc

Stand: 2026-12-14. **Der echte Login gegen Authentik oder Keycloak wurde noch nicht ausgeführt.** Diese Datei ist eine offene Vorlage für den Betreiber.

## Was der Betreiber tun muss (ca. 20 Minuten)

1. Client im Anbieter anlegen (siehe `docs/betrieb.md`, Abschnitt „Anmeldung über OIDC“): vertraulicher Client, Redirect-URI `<QUINE_WEB_PUBLIC_URL>/auth/callback/oidc`, Gruppen-Claim.
2. `OIDC_CLIENT_ID` und `OIDC_CLIENT_SECRET` setzen, in den Einstellungen `auth.oidc.issuer` (und ggf. `groupsScope`) eintragen, `allowedUsers`/`allowedGroups` in `plugins.json`, Server neu starten.
3. Prüfliste je Anbieter (Authentik, Keycloak):
   - [ ] Discovery wird geladen; der `issuer` stimmt exakt überein (auch abschließender `/`; Authentik mit, Keycloak ohne).
   - [ ] Anmeldung als erlaubter Benutzer klappt; Name, E-Mail, Rolle stimmen.
   - [ ] Nicht freigegebener Benutzer wird abgewiesen.
   - [ ] Gruppen kommen im ID-Token an (Authentik: Scope-Mapping `groups`; Keycloak: Mapper „Group Membership“ mit „Full group path: aus“, „Add to ID token: an“) und `allowedGroups` greift.
   - [ ] Keycloak mit Gruppenpfad `/gruppe`: `allowedGroups` muss `/gruppe` enthalten (das Präfix wird nicht entfernt).
   - [ ] Signaturalgorithmus des Anbieters ist RS256 (oder ES256); sonst Fehlermeldung „Algorithmus nicht erlaubt“.
   - [ ] Token-Endpunkt nimmt `client_secret_basic` an (oder `client_secret_post` laut Discovery).
   - [ ] PKCE: Der Anbieter lehnt einen falschen `code_verifier` ab.
   - [ ] Schlüsselwechsel am Anbieter (neue `kid`) ohne Neustart: nächste Anmeldung klappt.
   - [ ] Eigene CA über `caFile`, falls nötig.
   - [ ] Alle Endpunkte liegen auf dem Host des Issuer (sonst lehnt das Plugin die Discovery ab; Befund festhalten, falls ein Anbieter das verlangt).

## Ergebnis des echten Logins

Noch nicht ausgeführt.

| Anbieter / Version | Schritt | Ergebnis | Datum |
| --- | --- | --- | --- |
| Authentik | Anmeldung freigegebener Benutzer | – | – |
| Authentik | Gruppen und `allowedGroups` | – | – |
| Keycloak | Anmeldung freigegebener Benutzer | – | – |
| Keycloak | Gruppen (Pfad aus) und `allowedGroups` | – | – |

## Ohne echten Login belegt (Tests gegen einen nachgebildeten Anbieter)

`pnpm --filter @quine/plugin-auth-oidc test`: Erfolg mit RS256 und ES256; falsche Signatur, `alg: none`, HS256 (auch mit öffentlichem Schlüssel als Secret), PS256, ES256-Signatur im DER-Format; falscher `iss`/`aud`/`azp`; abgelaufen, `iat`/`nbf` in der Zukunft; falsche oder fehlende `nonce`; falscher `state`; fehlendes `id_token`; Schlüsselwechsel mit einmaligem Nachladen und Mindestabstand; Gruppen als Array/String/fehlend; Rückfall auf `sub`; Discovery mit abweichendem Issuer, Endpunkten auf anderem Host oder ohne https; Weiterleitungen werden nicht verfolgt; Größen- und Zeitlimit; `client_secret_basic` und `client_secret_post`; keine Secrets in Fehlertexten; `caFile` gegen einen lokalen https-Server; Laden über den Plugin-Host.

**Nicht belegt:** das Verhalten echter Anbieter (Felder der Discovery, Antwortzeiten, Fehlerformate, Gruppen-Claims, Zertifikate).
