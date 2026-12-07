# Verifizierung: plugins/auth-github

Stand: 2026-12-07. **Der echte Login gegen GitHub wurde noch nicht ausgeführt.** Diese Datei ist eine offene Vorlage für den Betreiber.

## Was der Betreiber tun muss (ca. 10 Minuten)

1. OAuth App anlegen und Secrets setzen (siehe [README.md](README.md)); Callback `<QUINE_WEB_PUBLIC_URL>/auth/callback/github`.
2. `QUINE_BOOTSTRAP_ADMIN=<eigener GitHub-Login>` setzen, Plugin aktivieren, `pnpm quine` starten.
3. Auf `/login` „Mit GitHub anmelden“ wählen und anmelden. Prüfen: Man landet angemeldet in der Web-UI, Name und Avatar stimmen, die Rolle ist `admin`.
4. Mit `allowedGroups: ["<eigene Organisation>"]` wiederholen: Mitglied kommt herein, Nichtmitglied nicht; der Zustimmungsdialog nennt `read:org`.
5. Abbrechen auf der GitHub-Seite („Cancel“) prüfen: verständliche Meldung, kein Login.
6. Auffälligkeiten festhalten, besonders:
   - Prüft GitHub den `code_verifier` tatsächlich (PKCE bei OAuth Apps)? Wird er bei falschem Wert abgelehnt?
   - Verhalten bei Organisationen mit OAuth-App-Einschränkung; genaue Fehlerantworten von GitHub.
   - Braucht der Ablauf weitere Hosts als `github.com` und `api.github.com`?

## Ergebnis des echten Logins

Noch nicht ausgeführt.

| Schritt | Ergebnis | Datum |
| --- | --- | --- |
| Anmeldung als Bootstrap-Admin | – | – |
| Anmeldung mit `allowedGroups` (Mitglied) | – | – |
| Anmeldung mit `allowedGroups` (Nichtmitglied) | – | – |
| Abbruch bei GitHub | – | – |
| PKCE: falscher Verifier wird abgelehnt | – | – |

## Ohne echten Login belegt (Tests mit msw)

- URL von `start`: `client_id`, `redirect_uri`, Scope (`read:user`, mit `allowedGroups` zusätzlich `read:org`), `state`, S256-Challenge; `start` ohne Netzaufruf und ohne Speicher.
- PKCE-Ableitung deterministisch, 43 Zeichen, Testvektor RFC 7636 für die Challenge.
- Code-Austausch mit `code_verifier`, Identität mit numerischer ID (umbenannter Login → gleiches `subject`), Organisationen mit Paginierung.
- Fehler: falscher/fehlender `state`, `access_denied`, Fehler im 200-Body, 401/403/429/5xx, Netzfehler, kaputtes JSON, Weiterleitungen; keine Secrets, Codes oder Tokens in Meldungen.
- Manifest-Rechte, Konfiguration, Laden über den Plugin-Host, Proxy-Schutz der Tests.

Nicht belegt: das reale Verhalten von GitHub (siehe oben).
